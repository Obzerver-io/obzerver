import { startSpan, isThenable, type Span } from '../context';

const kPatched = Symbol.for('tracebeam.db.patched');

type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };
type Emitterish = { once(ev: string, fn: (...a: any[]) => void): unknown };
const isEmitter = (v: unknown): v is Emitterish => !!v && typeof (v as Emitterish).once === 'function';

/** Strip literal values from a statement so nothing sensitive leaves the process. */
export function normalizeSql(sql: string): string {
  return String(sql)
    .replace(/'(?:[^'\\]|\\.|'')*'/g, '?')
    .replace(/"(?:[^"\\]|\\.)*"(?=\s*(?:=|,|\)|$))/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, '(?)')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** "SELECT orders", "INSERT order_items", "UPDATE users" */
export function summarizeSql(sql: string): string {
  const s = String(sql).trim();
  const verb = (/^\s*(\w+)/.exec(s)?.[1] ?? 'QUERY').toUpperCase();
  const table = /\b(?:from|into|update|join|table)\s+[`"[]?([\w.]+)/i.exec(s)?.[1];
  return table ? `${verb} ${table.replace(/^public\./, '')}` : verb;
}

function dbSpan(system: 'postgres' | 'mysql' | 'redis', statement: string, extra: Record<string, unknown>): Span | null {
  if (system === 'redis') return startSpan(`redis ${statement}`, 'db', { system, statement, ...extra });
  const norm = normalizeSql(statement);
  return startSpan(summarizeSql(norm), 'db', { system, statement: norm, ...extra });
}

/** Wrap the trailing callback of a driver call so it finishes the span. */
function wrapCallback(args: unknown[], span: Span, rowsOf: (res: unknown) => number | undefined): boolean {
  const i = args.findIndex((a) => typeof a === 'function');
  if (i < 0) return false;
  const ucb = args[i] as AnyFn;
  args[i] = function (this: unknown, err: unknown, res: unknown, ...rest: unknown[]) {
    if (err) span.fail(err);
    else { const n = rowsOf(res); if (n !== undefined) span.attrs.rows = n; }
    span.finish();
    return ucb.call(this, err, res, ...rest);
  };
  return true;
}

const pgRows = (r: unknown): number | undefined => (r && typeof (r as { rowCount?: unknown }).rowCount === 'number' ? (r as { rowCount: number }).rowCount : undefined);

export function patchPg(pg: unknown): boolean {
  const mod = pg as { Client?: { prototype: { query: AnyFn } }; default?: { Client?: { prototype: { query: AnyFn } } } };
  const Client = mod.Client || mod.default?.Client;
  if (!Client || Client.prototype.query[kPatched]) return false;
  const orig = Client.prototype.query;
  const query: AnyFn = function (this: { database?: string; host?: string }, ...args: unknown[]) {
    const config = args[0] as string | { text?: string } | undefined;
    const text = typeof config === 'string' ? config : config?.text;
    if (!text) return orig.apply(this, args);
    const span = dbSpan('postgres', text, { db: this.database, host: this.host });
    if (!span) return orig.apply(this, args);
    if (wrapCallback(args, span, pgRows)) return orig.apply(this, args);
    let out: unknown;
    try { out = orig.apply(this, args); } catch (e) { span.fail(e).finish(); throw e; }
    if (isThenable(out)) {
      out.then((r) => { const n = pgRows(r); if (n !== undefined) span.attrs.rows = n; span.finish(); }, (e: unknown) => span.fail(e).finish());
    } else if (isEmitter(out)) { // Submittable (cursor, stream)
      out.once('end', () => span.finish());
      out.once('error', (e: unknown) => span.fail(e).finish());
    } else span.finish();
    return out;
  };
  query[kPatched] = true;
  Client.prototype.query = query;
  return true;
}

export function patchMysql2(mysql: unknown): boolean {
  const Conn = (mysql as { Connection?: { prototype: object } }).Connection;
  if (!Conn) return false;
  let patched = false;
  for (const method of ['query', 'execute'] as const) {
    let proto: Record<string, AnyFn> | null = Conn.prototype as Record<string, AnyFn>;
    while (proto && !Object.prototype.hasOwnProperty.call(proto, method)) proto = Object.getPrototypeOf(proto) as Record<string, AnyFn> | null;
    if (!proto || proto[method][kPatched]) continue;
    const orig = proto[method];
    const fn: AnyFn = function (this: { config?: { database?: string; host?: string } }, ...args: unknown[]) {
      const sql = args[0] as string | { sql?: string } | undefined;
      const text = typeof sql === 'string' ? sql : sql?.sql;
      if (!text) return orig.apply(this, args);
      const span = dbSpan('mysql', text, { db: this.config?.database, host: this.config?.host });
      if (!span) return orig.apply(this, args);
      if (wrapCallback(args, span, (rows) => (Array.isArray(rows) ? rows.length : undefined))) return orig.apply(this, args);
      const out: unknown = orig.apply(this, args);
      if (isEmitter(out)) {
        out.once('end', () => span.finish());
        out.once('error', (e: unknown) => span.fail(e).finish());
      } else span.finish();
      return out;
    };
    fn[kPatched] = true;
    proto[method] = fn;
    patched = true;
  }
  return patched;
}

export function patchIoredis(Redis: unknown): boolean {
  const mod = Redis as { default?: unknown } & { prototype?: { sendCommand?: AnyFn } };
  const R = (mod.default || mod) as { prototype?: { sendCommand?: AnyFn } };
  const proto = R.prototype;
  if (!proto || !proto.sendCommand || proto.sendCommand[kPatched]) return false;
  const orig = proto.sendCommand;
  const send: AnyFn = function (this: { options?: { host?: string } }, command?: { name?: string; promise?: unknown }, ...rest: unknown[]) {
    const span = command?.name ? dbSpan('redis', String(command.name).toUpperCase(), { host: this.options?.host }) : null;
    const out = orig.call(this, command, ...rest);
    if (span) {
      if (isThenable(command?.promise)) command!.promise.then(() => span.finish(), (e: unknown) => span.fail(e).finish());
      else span.finish();
    }
    return out;
  };
  send[kPatched] = true;
  proto.sendCommand = send;
  return true;
}
