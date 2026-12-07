import { noteServer } from './dbservers';
import { als, startSpan, isThenable, type Span } from '../context';

const kPatched = Symbol.for('obzerver.db.patched');

type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };
type Emitterish = { once(ev: string, fn: (...a: any[]) => void): unknown };
const isEmitter = (v: unknown): v is Emitterish => !!v && typeof (v as Emitterish).once === 'function';

/**
 * Strip literal values from a statement so nothing sensitive leaves the process. Double quotes hold a value only in
 * MySQL; elsewhere ("User"."email" in Postgres, SQLite, SQL Server) they quote names, which stay. T-SQL: N'…' strings,
 * 0x… binary values and @parameters (@p1, @id) become ?, the shape the server gives SQL Server statements from
 * OpenTelemetry, so both group alike.
 */
export function normalizeSql(sql: string, system?: string): string {
  let s = String(sql).replace(/\bN'(?:[^']|'')*'/g, '?').replace(/'(?:[^'\\]|\\.|'')*'/g, '?');
  if (system === 'mysql') s = s.replace(/"(?:[^"\\]|\\.)*"(?=\s*(?:=|,|\)|$))/g, '?');
  if (system === 'mssql') s = s.replace(/(?<![\w\]@])@[A-Za-z_]\w*/g, '?').replace(/\b0x[0-9a-f]+/gi, '?');
  return s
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
  // A stored procedure call: "EXEC GetOrders" (schema and brackets left out).
  if (verb === 'EXEC' || verb === 'EXECUTE' || verb === 'CALL') {
    const proc = /^\s*\w+\s+((?:[[`"]?[\w$-]+[\]`"]?\s*\.\s*)*[[`"]?[\w$-]+[\]`"]?)/.exec(s)?.[1]?.split('.').pop()?.replace(/[`"[\]\s]/g, '');
    return proc ? `${verb === 'CALL' ? 'CALL' : 'EXEC'} ${proc}` : verb;
  }
  // The table's own name: quoted or not, without its schema (`main`.`User`, "public"."orders", [dbo].[Orders]).
  const ref = /\b(?:from|into|update|join|table|merge(?:\s+into)?)\s+((?:[`"[]?[\w$-]+[`"\]]?\s*\.\s*)*[`"[]?[\w$-]+[`"\]]?)/i.exec(s)?.[1];
  const table = ref?.split('.').pop()?.replace(/[`"[\]\s]/g, '');
  return table ? `${verb} ${table}` : verb;
}

/** True while a span that already stands for this database call is open (Prisma's db_query), so a driver patch adds none. */
export function insideDbSpan(): boolean {
  const s = als.getStore()?.span;
  return !!s && s.kind === 'db' && s.end === null;
}

/** ORMs and query builders told apart by where a driver call comes from (their package in the call stack). */
const ORMS: Array<[string, RegExp]> = [
  ['drizzle', /[\\/]node_modules[\\/]drizzle-orm[\\/]/], ['typeorm', /[\\/]node_modules[\\/]typeorm[\\/]/], ['sequelize', /[\\/]node_modules[\\/]sequelize[\\/]/],
  ['mikro-orm', /[\\/]node_modules[\\/]@mikro-orm[\\/]/], ['kysely', /[\\/]node_modules[\\/]kysely[\\/]/], ['knex', /[\\/]node_modules[\\/]knex[\\/]/],
];
/** One stack per statement shape, not per call: the same statement always comes from the same place. */
const ormByStatement = new Map<string, string | null>();

function ormFromStack(statement: string): string | null {
  const hit = ormByStatement.get(statement);
  if (hit !== undefined) return hit;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  const orm = ORMS.find(([, re]) => re.test(stack))?.[0] ?? null;
  if (ormByStatement.size > 2000) ormByStatement.clear();
  ormByStatement.set(statement, orm);
  return orm;
}

/**
 * Which ORM a driver's query came from. Inside a Prisma operation it belongs to that call (BEGIN and COMMIT run outside
 * Prisma's db_query); otherwise the call stack says whether Drizzle, TypeORM, Sequelize… sent it.
 */
export function ormOf(statement?: string): Record<string, unknown> {
  const s = als.getStore()?.span;
  if (s && s.kind === 'orm' && s.end === null) return { orm: s.attrs.orm, via: s.name };
  const orm = statement ? ormFromStack(statement) : null;
  return orm ? { orm } : {};
}

function dbSpan(system: 'postgres' | 'mysql' | 'redis', statement: string, extra: Record<string, unknown>): Span | null {
  if (insideDbSpan()) return null;
  if (system === 'redis') return startSpan(`redis ${statement}`, 'db', { system, statement, ...extra });
  const norm = normalizeSql(statement, system);
  return startSpan(summarizeSql(norm), 'db', { system, statement: norm, ...extra, ...ormOf(norm) });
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
  // The server's version arrives with its connection parameters (server_version), free, while connecting.
  const proto = Client.prototype as unknown as Record<string, AnyFn>;
  if (typeof proto.connect === 'function' && !proto.connect[kPatched]) {
    const connect = proto.connect;
    const fn: AnyFn = function (this: { host?: string; database?: string; connection?: { on?(ev: string, fn: (m: { parameterName?: string; parameterValue?: string }) => void): unknown } }, ...args: unknown[]) {
      this.connection?.on?.('parameterStatus', (m) => { if (m?.parameterName === 'server_version') noteServer('postgres', m.parameterValue, { host: this.host, db: this.database }); });
      return connect.apply(this, args);
    };
    fn[kPatched] = true;
    proto.connect = fn;
  }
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
    const fn: AnyFn = function (this: { config?: { database?: string; host?: string }; _handshakePacket?: { serverVersion?: string } | null }, ...args: unknown[]) {
      // The server's version is in the handshake ("8.0.36", "10.11.6-MariaDB-…").
      const v = this._handshakePacket?.serverVersion;
      if (v) noteServer('mysql', v, { host: this.config?.host, db: this.config?.database, product: /mariadb/i.test(v) ? 'MariaDB' : undefined });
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

/** Redis commands that read one key: a nil reply means the key wasn't there (0.25.3). */
const CACHE_READS = new Set(['GET', 'GETEX', 'GETDEL', 'HGET', 'JSON.GET']);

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
      // 0.25.3: a single-key read says whether it found the key (nil reply = miss), for the hit ratio on Queries.
      const read = CACHE_READS.has(String(command!.name).toUpperCase());
      if (isThenable(command?.promise)) command!.promise.then((reply: unknown) => { if (read) span.attrs.hit = reply != null; span.finish(); }, (e: unknown) => span.fail(e).finish());
      else span.finish();
    }
    return out;
  };
  send[kPatched] = true;
  proto.sendCommand = send;
  return true;
}
