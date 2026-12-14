// Connection-pool waits: how long a call waited for a free database connection before its query could start.
// A healthy pool hands out an idle connection at once, and nothing is recorded; a wait of a millisecond or more
// becomes a "pool" span with why it waited (all connections busy, or a new one being opened) and the pool's
// state when it started waiting. The time is otherwise invisible: it sits inside the request, before the query.
import { nowMs, recordSpan, spanPlace, type SpanPlace } from '../context';

const kPatched = Symbol.for('obzerver.pool.patched');
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** Shorter waits are an idle connection handed over: not worth a span. */
export const MIN_WAIT_MS = 1;

export interface PoolState { waiting?: number | null; size?: number | null; inUse?: number | null; reason?: 'queued' | 'connecting' | null }

/** The span's name, per database: one series per kind of pool. */
export const poolSpanName = (system: string) => `connection wait (${system})`;

export function recordWait(place: SpanPlace | null, system: string, start: number, state: PoolState, err?: unknown): void {
  if (!place) return;
  const end = nowMs();
  if (end - start < MIN_WAIT_MS && !err) return;
  const attrs: Record<string, unknown> = { system };
  if (state.waiting != null) attrs.waiting = state.waiting;
  if (state.size != null) attrs.size = state.size;
  if (state.inUse != null) attrs.inUse = state.inUse;
  if (state.reason) attrs.reason = state.reason;
  const span = recordSpan(place, poolSpanName(system), 'pool', start, end, attrs);
  if (span && err) span.fail(err);
}

/** The prototype in the chain that defines `method` (pg's Pool subclasses pg-pool's). */
function owner(proto: object | null, method: string): Record<string, AnyFn> | null {
  while (proto && !Object.prototype.hasOwnProperty.call(proto, method)) proto = Object.getPrototypeOf(proto);
  return proto as Record<string, AnyFn> | null;
}

/**
 * pg's Pool (and the pg-compatible pools Drizzle, Kysely, Prisma's pg adapter and Neon run on). `pool.query()`
 * goes through `connect()` too, so both paths are covered.
 */
export function patchPgPool(pg: unknown): boolean {
  const mod = pg as { Pool?: { prototype: object }; default?: { Pool?: { prototype: object } } };
  const Pool = mod.Pool || mod.default?.Pool;
  const proto = Pool && owner(Pool.prototype, 'connect');
  if (!proto || proto.connect[kPatched]) return false;
  const orig = proto.connect;
  const connect: AnyFn = function (this: any, ...args: unknown[]) {
    const place = spanPlace();
    if (!place) return orig.apply(this, args);
    // pg-pool hands idle connections to waiters a tick later, so at this moment earlier callers may still count
    // as waiting and the connection they will get as idle: callers ahead are those the idle ones won't serve.
    const max = this.options?.max ?? null;
    const total = Number(this.totalCount ?? 0);
    const idle = Number(this.idleCount ?? 0);
    const queued = Number(this.waitingCount ?? 0);
    // More idle connections than callers ahead: this one gets an idle connection, so there's no wait to record.
    if (idle > queued) return orig.apply(this, args);
    const state: PoolState = {
      waiting: Math.max(0, queued - idle), size: max, inUse: total - Math.max(0, idle - queued),
      reason: max != null && total < max ? 'connecting' : 'queued',
    };
    const start = nowMs();
    const i = args.findIndex((a) => typeof a === 'function');
    if (i >= 0) {
      const cb = args[i] as AnyFn;
      args[i] = function (this: unknown, err: unknown, ...rest: unknown[]) {
        recordWait(place, 'postgres', start, state, err || undefined);
        return cb.call(this, err, ...rest);
      };
      return orig.apply(this, args);
    }
    const out = orig.apply(this, args);
    if (out && typeof out.then === 'function') out.then(() => recordWait(place, 'postgres', start, state), (e: unknown) => recordWait(place, 'postgres', start, state, e));
    return out;
  };
  connect[kPatched] = true;
  proto.connect = connect;
  return true;
}

/** mysql2's Pool: `query()` and `execute()` take a connection through `getConnection()`, as does mysql2/promise. */
export function patchMysql2Pool(mysql: unknown): boolean {
  const Pool = (mysql as { Pool?: { prototype: object } }).Pool;
  const proto = Pool && owner(Pool.prototype, 'getConnection');
  if (!proto || proto.getConnection[kPatched]) return false;
  const orig = proto.getConnection;
  const getConnection: AnyFn = function (this: any, ...args: unknown[]) {
    const place = spanPlace();
    const i = args.findIndex((a) => typeof a === 'function');
    if (!place || i < 0) return orig.apply(this, args);
    const max = this.config?.connectionLimit ?? null;
    const all = Number(this._allConnections?.length ?? 0);
    const free = Number(this._freeConnections?.length ?? 0);
    // A free connection is handed over without waiting: nothing to record (timing it would only measure the
    // machine, and a slow moment would show up as a wait that never happened).
    if (free > 0) return orig.apply(this, args);
    const state: PoolState = {
      waiting: Number(this._connectionQueue?.length ?? 0), size: max, inUse: all - free,
      reason: max != null && all >= max ? 'queued' : 'connecting',
    };
    const start = nowMs();
    const cb = args[i] as AnyFn;
    args[i] = function (this: unknown, err: unknown, ...rest: unknown[]) {
      recordWait(place, 'mysql', start, state, err || undefined);
      return cb.call(this, err, ...rest);
    };
    return orig.apply(this, args);
  };
  getConnection[kPatched] = true;
  proto.getConnection = getConnection;
  return true;
}

/**
 * MongoDB's pool reports check-outs as events. A check-out starts in the caller's context and is served in the
 * order it was asked, so starts are queued per server and matched to the check-out that follows.
 */
export function watchMongoPool(client: any): void {
  if (!client || client[kPatched]) return;
  client[kPatched] = true;
  const queues = new Map<string, Array<{ place: SpanPlace | null; start: number }>>();
  const size = (): number | null => client.options?.maxPoolSize ?? null;
  client.on('connectionCheckOutStarted', (e: any) => {
    const q = queues.get(String(e.address)) ?? [];
    if (q.length > 10000) q.length = 0;
    q.push({ place: spanPlace(), start: nowMs() });
    queues.set(String(e.address), q);
  });
  const done = (e: any, err?: unknown) => {
    const q = queues.get(String(e.address));
    const first = q?.shift();
    if (!first?.place) return;
    recordWait(first.place, 'mongodb', first.start, { size: size(), waiting: q?.length ?? null }, err);
  };
  client.on('connectionCheckedOut', (e: any) => done(e));
  client.on('connectionCheckOutFailed', (e: any) => done(e, new Error(`connection check-out failed: ${e.reason ?? 'unknown'}`)));
}
