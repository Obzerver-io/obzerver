// The database drivers Drizzle (and Prisma 7's adapters) run on, besides pg and mysql2:
// postgres.js, better-sqlite3, @libsql/client (Turso), @neondatabase/serverless and @planetscale/database.
// Each query becomes a "db" span with its values taken out, like pg's.
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as dc from 'node:diagnostics_channel';
import { startSpan, isThenable, type Span } from '../context';
import { normalizeSql, summarizeSql, insideDbSpan, ormOf } from './db';

const kPatched = Symbol.for('obzerver.driver.patched');
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** Queries a driver runs for itself, not for the app: postgres.js looks up array types on its first connection. */
const OWN_QUERIES = /^\s*select\s+b\.oid,\s*b\.typarray\s+from\s+pg_catalog\.pg_type\s+a\s+left\s+join\s+pg_catalog\.pg_type\s+b/i;

/** A db span for one statement, or null outside a request or inside a span that already covers it (Prisma). */
export function querySpan(system: string, sql: string, extra: Record<string, unknown> = {}): Span | null {
  if (insideDbSpan() || !sql || OWN_QUERIES.test(sql)) return null;
  const norm = normalizeSql(sql, system);
  return startSpan(summarizeSql(norm), 'db', { system, statement: norm, ...extra, ...ormOf(norm) });
}

/** Finish a span when a call's result settles; `rows` reads the row count from the result. */
function settle<T>(span: Span | null, out: T, rows?: (r: any) => number | undefined): T {
  if (!span) return out;
  if (isThenable(out)) {
    (out as unknown as Promise<unknown>).then(
      (r) => { const n = rows?.(r); if (n !== undefined) span.attrs.rows = n; span.finish(); },
      (e: unknown) => span.fail(e).finish(),
    );
  } else { const n = rows?.(out); if (n !== undefined) span.attrs.rows = n; span.finish(); }
  return out;
}

function wrapMethod(proto: Record<string, unknown> | null | undefined, method: string, make: (orig: AnyFn) => AnyFn): boolean {
  if (!proto) return false;
  let owner: Record<string, unknown> | null = proto;
  while (owner && !Object.prototype.hasOwnProperty.call(owner, method)) owner = Object.getPrototypeOf(owner) as Record<string, unknown> | null;
  const orig = owner?.[method] as AnyFn | undefined;
  if (!owner || typeof orig !== 'function' || orig[kPatched]) return false;
  const fn = make(orig);
  fn[kPatched] = true;
  try { owner[method] = fn; } catch { return false; }
  return true;
}

/** Loads a file next to a module that was just required (its internals, e.g. postgres/cjs/src/query.js). */
function sibling(file: string | undefined, rel: string): any {
  if (!file) return null;
  try { return createRequire(file)(path.join(path.dirname(file), rel)); } catch { return null; }
}

// ---------------------------------------------------------------- postgres.js

const SPAN = Symbol('obzerver.span');
let pgjsChannel = false;

/** postgres.js 4+: its own diagnostics channel says when each query starts and ends, ESM included. */
export function subscribePostgresJs(): boolean {
  if (pgjsChannel || typeof (dc as { tracingChannel?: unknown }).tracingChannel !== 'function') return false;
  type Ctx = { query?: string | null; database?: string; count?: number | null; error?: unknown; [SPAN]?: Span | null };
  dc.tracingChannel('postgres:query').subscribe({
    start(ctx: unknown) { const c = ctx as Ctx; c[SPAN] = c.query ? querySpan('postgres', c.query, { db: c.database, driver: 'postgres' }) : null; },
    end() {},
    asyncStart() {},
    asyncEnd(ctx: unknown) {
      const c = ctx as Ctx; const s = c[SPAN]; if (!s) return;
      if (typeof c.count === 'number') s.attrs.rows = c.count;
      s.finish();
    },
    error(ctx: unknown) { const c = ctx as Ctx; c[SPAN]?.fail(c.error); },
  });
  pgjsChannel = true;
  return true;
}

/** postgres.js 3: a query runs when it's awaited (Query.handle); its SQL is known once it's built. */
export function patchPostgresJs(file: string | undefined): boolean {
  const mod = sibling(file, 'query.js') as { Query?: { prototype: Record<string, unknown> } } | null;
  if (!mod?.Query) return false;
  return wrapMethod(mod.Query.prototype, 'handle', (orig) => function (this: any, ...args: unknown[]) {
    if (!this.executed && !this[SPAN] && this.strings) {
      const strings = this.strings as string[] | string;
      const text = typeof strings === 'string' ? strings : Array.isArray(strings) ? strings.reduce((a, s, i) => `${a}$${i}${s}`) : '';
      const span = querySpan('postgres', text, { db: this.handler?.options?.database, driver: 'postgres' });
      if (span) {
        this[SPAN] = span;
        const res = this.resolve, rej = this.reject;
        const built = () => { const sql = this.statement?.string; if (typeof sql === 'string' && sql) { const n = normalizeSql(sql, 'postgres'); span.attrs.statement = n; span.name = summarizeSql(n); } };
        this.resolve = (x: any) => { built(); if (x && typeof x.count === 'number') span.attrs.rows = x.count; span.finish(); return res(x); };
        this.reject = (e: unknown) => { built(); span.fail(e).finish(); return rej(e); };
      }
    }
    return orig.apply(this, args);
  });
}

// ---------------------------------------------------------------- better-sqlite3

/** Statements are native; their prototype is wrapped the first time the app prepares one. */
export function patchBetterSqlite3(Database: unknown): boolean {
  const D = Database as { prototype?: Record<string, unknown> } | null;
  if (!D?.prototype) return false;
  const statementMethods = (stmt: object) => {
    const proto = Object.getPrototypeOf(stmt) as Record<string, unknown>;
    for (const m of ['run', 'get', 'all', 'iterate']) {
      wrapMethod(proto, m, (orig) => function (this: { source?: string }, ...args: unknown[]) {
        const span = querySpan('sqlite', String(this.source ?? ''), { driver: 'better-sqlite3' });
        if (!span) return orig.apply(this, args);
        try {
          return settle(span, orig.apply(this, args), (r) => (m === 'all' && Array.isArray(r) ? r.length : m === 'get' ? (r === undefined ? 0 : 1) : m === 'run' && r && typeof r.changes === 'number' ? r.changes : undefined));
        } catch (e) { span.fail(e).finish(); throw e; }
      });
    }
  };
  const a = wrapMethod(D.prototype, 'prepare', (orig) => function (this: unknown, ...args: unknown[]) {
    const stmt = orig.apply(this, args);
    if (stmt && typeof stmt === 'object') statementMethods(stmt);
    return stmt;
  });
  const b = wrapMethod(D.prototype, 'exec', (orig) => function (this: unknown, sql: unknown, ...rest: unknown[]) {
    const span = querySpan('sqlite', String(sql ?? ''), { driver: 'better-sqlite3' });
    if (!span) return orig.call(this, sql, ...rest);
    try { return settle(span, orig.call(this, sql, ...rest)); } catch (e) { span.fail(e).finish(); throw e; }
  });
  return a || b;
}

// ---------------------------------------------------------------- @libsql/client

const libsqlRows = (r: any): number | undefined => (r && Array.isArray(r.rows) && r.rows.length ? r.rows.length : r && typeof r.rowsAffected === 'number' ? r.rowsAffected : r && Array.isArray(r.rows) ? 0 : undefined);
const sqlOf = (s: unknown): string => (typeof s === 'string' ? s : s && typeof (s as { sql?: unknown }).sql === 'string' ? (s as { sql: string }).sql : '');

/** createClient picks Sqlite3Client (file:), HttpClient or WsClient; each one's execute and batch are wrapped. */
export function patchLibsql(file: string | undefined): boolean {
  let any = false;
  for (const [rel, cls, system] of [['sqlite3.js', 'Sqlite3Client', 'sqlite'], ['http.js', 'HttpClient', 'libsql'], ['ws.js', 'WsClient', 'libsql']] as const) {
    const C = sibling(file, rel)?.[cls] as { prototype?: Record<string, unknown> } | undefined;
    if (!C?.prototype) continue;
    any = wrapMethod(C.prototype, 'execute', (orig) => function (this: unknown, stmt: unknown, ...rest: unknown[]) {
      return settle(querySpan(system, sqlOf(stmt), { driver: 'libsql' }), orig.call(this, stmt, ...rest), libsqlRows);
    }) || any;
    any = wrapMethod(C.prototype, 'batch', (orig) => function (this: unknown, stmts: unknown, ...rest: unknown[]) {
      const list = Array.isArray(stmts) ? stmts.map(sqlOf).filter(Boolean) : [];
      const span = list.length ? querySpan(system, list[0], { driver: 'libsql', batch: list.length }) : null;
      if (span && list.length > 1) { span.name = `BATCH ${list.length} · ${span.name}`; span.attrs.statement = list.map((q) => normalizeSql(q, system)).join(';\n').slice(0, 2000); }
      return settle(span, orig.call(this, stmts, ...rest));
    }) || any;
  }
  return any;
}

// ---------------------------------------------------------------- @planetscale/database

export function patchPlanetscale(mod: unknown): boolean {
  const m = mod as { Connection?: { prototype?: Record<string, unknown> } };
  return wrapMethod(m.Connection?.prototype, 'execute', (orig) => function (this: { config?: { host?: string } }, query: unknown, ...rest: unknown[]) {
    return settle(querySpan('mysql', String(query ?? ''), { host: this.config?.host, driver: 'planetscale' }), orig.call(this, query, ...rest),
      (r) => (r && Array.isArray(r.rows) && r.rows.length ? r.rows.length : r && typeof r.rowsAffected === 'number' ? r.rowsAffected : undefined));
  });
}

// ---------------------------------------------------------------- Neon over HTTP

/**
 * Neon's serverless driver (`neon()`) sends SQL over fetch, with a Neon-Connection-String header. Seen in the fetch
 * instrumentation, such a call is recorded as the query it carries instead of an outbound HTTP call.
 */
export function neonQueryOf(headers: unknown, body: unknown): { sql: string; batch: number } | null {
  const h = headers as Record<string, unknown> | Headers | Array<[string, string]> | undefined;
  let has = false;
  if (h instanceof Headers) has = h.has('neon-connection-string');
  else if (Array.isArray(h)) has = h.some(([k]) => String(k).toLowerCase() === 'neon-connection-string');
  else if (h && typeof h === 'object') has = Object.keys(h).some((k) => k.toLowerCase() === 'neon-connection-string');
  if (!has || typeof body !== 'string') return null;
  try {
    const j = JSON.parse(body) as { query?: unknown; queries?: Array<{ query?: unknown }> };
    if (typeof j.query === 'string') return { sql: j.query, batch: 1 };
    if (Array.isArray(j.queries) && j.queries.length) {
      const list = j.queries.map((q) => (typeof q?.query === 'string' ? q.query : '')).filter(Boolean);
      return list.length ? { sql: list.join(';\n'), batch: list.length } : null;
    }
  } catch { /* not JSON */ }
  return null;
}
