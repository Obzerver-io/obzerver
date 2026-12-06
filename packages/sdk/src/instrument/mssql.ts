// SQL Server: tedious, the driver under `mssql` (its default), TypeORM, Sequelize, Knex and MikroORM. Each statement,
// batch, stored procedure call and prepared-statement run becomes a "db" span (system "mssql") with its values taken
// out. `mssql`'s ConnectionPool (tarn) is watched for waits: a call that waits for a free connection gets a "pool" span.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { nowMs, spanPlace, type Span } from '../context';
import { noteServer } from './dbservers';
import { querySpan } from './drivers';
import { recordWait, type PoolState } from './pools';

const kPatched = Symbol.for('obzerver.mssql.patched');
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** The prototype in the chain that defines `method`. */
function owner(proto: object | null, method: string): Record<string, AnyFn> | null {
  while (proto && !Object.prototype.hasOwnProperty.call(proto, method)) proto = Object.getPrototypeOf(proto);
  return proto as Record<string, AnyFn> | null;
}

interface TdsRequest {
  sqlTextOrProcedure?: unknown; callback?: AnyFn; preparing?: boolean;
  parameters?: Array<{ name?: string; value?: unknown }>; on?(ev: string, fn: (...a: any[]) => void): unknown;
}

/** Queries the libraries run for themselves (mssql's `SELECT 1;` when it checks a pooled connection): no span. */
let internal = 0;

/** mssql prepares statements with sp_prepare and runs them with sp_execute by handle: each connection's handles. */
const prepared = new WeakMap<object, Map<unknown, string>>();
const param = (r: TdsRequest, name: string) => r.parameters?.find((p) => String(p.name ?? '').replace(/^@/, '') === name)?.value;

/** The SQL a procedure call stands for: sp_execute runs a prepared statement; sp_prepare and sp_unprepare manage one. */
function procedureSql(conn: object, request: TdsRequest, proc: string): string | null {
  const name = proc.replace(/^.*\./, '').replace(/[[\]]/g, '').toLowerCase();
  if (name === 'sp_prepare') {
    const stmt = param(request, 'stmt');
    if (typeof stmt === 'string') request.on?.('returnValue', (n: string, value: unknown) => {
      if (String(n).replace(/^@/, '') !== 'handle') return;
      const map = prepared.get(conn) ?? new Map<unknown, string>();
      if (map.size > 1000) map.clear();
      map.set(value, stmt);
      prepared.set(conn, map);
    });
    return null;
  }
  if (name === 'sp_unprepare') { prepared.get(conn)?.delete(param(request, 'handle')); return null; }
  if (name === 'sp_execute') return prepared.get(conn)?.get(param(request, 'handle')) ?? null;
  return `EXEC ${proc}`;
}
interface TdsConnection { config?: { server?: string; options?: { database?: string } } }

/**
 * Finish the span when this execution of the request completes. tedious calls `request.callback` once per execution
 * (a prepared statement's request runs many times), so it is wrapped for this one and put back after.
 */
function track(request: TdsRequest, span: Span | null): void {
  if (!span || typeof request.callback !== 'function') return;
  const cb = request.callback;
  const own = Object.prototype.hasOwnProperty.call(request, 'callback');
  request.callback = function (this: TdsRequest, err: unknown, rowCount?: unknown, ...rest: unknown[]) {
    if (own) request.callback = cb; else delete request.callback;
    if (err) span.fail(err);
    else if (typeof rowCount === 'number') span.attrs.rows = rowCount;
    span.finish();
    return cb.call(this, err, rowCount, ...rest);
  };
}

/**
 * The server's version, from its login acknowledgement (16.0.4135 is SQL Server 2022). tedious doesn't keep it, so
 * the token handler, next to its main file, is wrapped.
 */
function patchLoginAck(file: string | undefined): void {
  if (!file) return;
  let mod: Record<string, { prototype: Record<string, AnyFn> } | undefined> | null = null;
  try { mod = createRequire(file)(path.join(path.dirname(file), 'token', 'handler.js')); } catch { return; }
  const H = mod?.Login7TokenHandler;
  const proto = H?.prototype;
  if (!proto || typeof proto.onLoginAck !== 'function' || proto.onLoginAck[kPatched]) return;
  const orig = proto.onLoginAck;
  const fn: AnyFn = function (this: { connection?: TdsConnection }, token: { progName?: string; progVersion?: { major?: number; minor?: number; buildNumHi?: number; buildNumLow?: number } }, ...rest: unknown[]) {
    const v = token?.progVersion;
    if (v && typeof v.major === 'number') {
      const build = ((v.buildNumHi ?? 0) << 8) | (v.buildNumLow ?? 0);
      const c = this.connection;
      noteServer('mssql', `${v.major}.${v.minor ?? 0}.${build}${token.progName ? ` (${token.progName.trim()})` : ''}`, { host: c?.config?.server, db: c?.config?.options?.database });
    }
    return orig.call(this, token, ...rest);
  };
  fn[kPatched] = true;
  proto.onLoginAck = fn;
}

/** Where a connection's session ID is kept: on its incoming message stream, read off the TDS packet headers. */
const kSpid = Symbol.for('obzerver.mssql.spid');
interface SpidHolder { [kSpid]?: number }

/**
 * The session ID (SPID) SQL Server gave the connection: every packet the server sends carries it in its header
 * (bytes 4–5). tedious reads the headers but doesn't keep it, so its packet reader, next to its main file, is wrapped
 * to note it. The SQL Server collector (0.22.0) finds the request behind a blocked or blocking session with it.
 */
function patchSpid(file: string | undefined): void {
  if (!file) return;
  type Cls = { prototype: Record<string, AnyFn>; default?: Cls };
  let mod: Cls | null = null;
  try { mod = createRequire(file)(path.join(path.dirname(file), 'incoming-message-stream.js')); } catch { return; }
  // The module exports the class itself (and, from its TypeScript build, as `default` too).
  const proto = (typeof mod === 'function' ? mod : mod?.default)?.prototype;
  if (!proto || typeof proto.processBufferedData !== 'function' || proto.processBufferedData[kPatched]) return;
  const orig = proto.processBufferedData;
  const fn: AnyFn = function (this: SpidHolder & { bl?: { length: number; readUInt16BE(o: number): number } }, ...rest: unknown[]) {
    try {
      if (this.bl && this.bl.length >= 8) { const spid = this.bl.readUInt16BE(4); if (spid > 0) this[kSpid] = spid; }
    } catch { /* not a packet header */ }
    return orig.apply(this, rest);
  };
  fn[kPatched] = true;
  proto.processBufferedData = fn;
}

/** The connection's session ID, once the server has answered on it. */
export function spidOf(c: { messageIo?: { incomingMessageStream?: SpidHolder } } | null | undefined): number | undefined {
  return c?.messageIo?.incomingMessageStream?.[kSpid];
}

/** tedious's Connection: execSql (parameters), execSqlBatch (none), callProcedure, and execute (prepared). */
export function patchTedious(tedious: unknown, file?: string): boolean {
  patchLoginAck(file);
  patchSpid(file);
  const mod = tedious as { Connection?: { prototype: object }; default?: { Connection?: { prototype: object } } };
  const Connection = mod.Connection || mod.default?.Connection;
  if (!Connection) return false;
  let any = false;
  const where = (c: TdsConnection) => {
    const spid = spidOf(c as Parameters<typeof spidOf>[0]);
    return { db: c.config?.options?.database, host: c.config?.server, driver: 'tedious', ...(spid ? { spid } : {}) };
  };
  for (const method of ['execSql', 'execSqlBatch', 'callProcedure', 'execute'] as const) {
    const proto = owner(Connection.prototype, method);
    if (!proto || typeof proto[method] !== 'function' || proto[method][kPatched]) continue;
    const orig = proto[method];
    const fn: AnyFn = function (this: TdsConnection, request: TdsRequest, ...rest: unknown[]) {
      const text = typeof request?.sqlTextOrProcedure === 'string' ? request.sqlTextOrProcedure : '';
      // A stored procedure is called by name, and recorded as EXEC with it (a prepared statement's run as its SQL).
      const sql = !text || internal ? null : method === 'callProcedure' ? procedureSql(this, request, text) : text;
      if (sql) track(request, querySpan('mssql', sql, where(this)));
      return orig.call(this, request, ...rest);
    };
    fn[kPatched] = true;
    proto[method] = fn;
    any = true;
  }
  // Transactions are TDS requests of their own (or, on old servers, a batch run for them, which isn't recorded twice).
  for (const [method, sql] of [['beginTransaction', 'BEGIN TRANSACTION'], ['commitTransaction', 'COMMIT TRANSACTION'], ['rollbackTransaction', 'ROLLBACK TRANSACTION']] as const) {
    const proto = owner(Connection.prototype, method);
    if (!proto || typeof proto[method] !== 'function' || proto[method][kPatched]) continue;
    const orig = proto[method];
    const fn: AnyFn = function (this: TdsConnection, callback: unknown, ...rest: unknown[]) {
      const span = !internal && typeof callback === 'function' ? querySpan('mssql', sql, where(this)) : null;
      const cb = !span ? callback : function (this: unknown, err: unknown, ...more: unknown[]) {
        if (err) span.fail(err);
        span.finish();
        return (callback as AnyFn).call(this, err, ...more);
      };
      internal++;
      try { return orig.call(this, cb, ...rest); } finally { internal--; }
    };
    fn[kPatched] = true;
    proto[method] = fn;
  }
  return any;
}

/** tarn's pool, inside mssql's ConnectionPool (`this.pool`). */
interface Tarn { max?: number; numUsed?(): number; numFree?(): number; numPendingAcquires?(): number; numPendingCreates?(): number }

export function mssqlPoolState(p: Tarn | null | undefined): PoolState | null {
  if (!p || typeof p.numUsed !== 'function') return null;
  const used = p.numUsed();
  const free = p.numFree?.() ?? 0;
  const creating = p.numPendingCreates?.() ?? 0;
  const max = typeof p.max === 'number' ? p.max : null;
  return {
    waiting: p.numPendingAcquires?.() ?? null, size: max, inUse: used,
    reason: free > 0 ? null : max != null && used + creating >= max ? 'queued' : 'connecting',
  };
}

/**
 * mssql's ConnectionPool.acquire: every query, prepared statement and transaction takes its connection here, by
 * callback or as a promise.
 */
export function patchMssqlPool(mssql: unknown): boolean {
  const mod = mssql as { ConnectionPool?: { prototype: object }; default?: { ConnectionPool?: { prototype: object } } };
  const Pool = mod.ConnectionPool || mod.default?.ConnectionPool;
  const proto = Pool && owner(Pool.prototype, 'acquire');
  if (!proto || typeof proto.acquire !== 'function' || proto.acquire[kPatched]) return false;
  const orig = proto.acquire;
  const acquire: AnyFn = function (this: { pool?: Tarn | null }, ...args: unknown[]) {
    const place = spanPlace();
    const state = place ? mssqlPoolState(this.pool) : null;
    // With a free connection there is nothing to wait for: the time until it's handed over is mssql checking it
    // (SELECT 1, by default), not a wait for a connection.
    if (!place || !state || !state.reason) return orig.apply(this, args);
    const start = nowMs();
    const i = args.findIndex((a) => typeof a === 'function');
    if (i >= 0) {
      const cb = args[i] as AnyFn;
      args[i] = function (this: unknown, err: unknown, ...rest: unknown[]) {
        recordWait(place, 'mssql', start, state, err || undefined);
        return cb.call(this, err, ...rest);
      };
      return orig.apply(this, args);
    }
    const out = orig.apply(this, args);
    if (out && typeof out.then === 'function') out.then(() => recordWait(place, 'mssql', start, state), (e: unknown) => recordWait(place, 'mssql', start, state, e));
    return out;
  };
  acquire[kPatched] = true;
  proto.acquire = acquire;
  // Its check of a pooled connection (SELECT 1, sent synchronously) isn't the app's query.
  const vproto = owner(Pool!.prototype, '_poolValidate');
  if (vproto && typeof vproto._poolValidate === 'function' && !vproto._poolValidate[kPatched]) {
    const validate = vproto._poolValidate;
    const fn: AnyFn = function (this: unknown, ...args: unknown[]) { internal++; try { return validate.apply(this, args); } finally { internal--; } };
    fn[kPatched] = true;
    vproto._poolValidate = fn;
  }
  return true;
}
