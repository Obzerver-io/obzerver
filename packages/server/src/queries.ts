// Read-side queries shared by the dashboard API and the MCP server.
import type { Db, Row } from './db.js';
import type { StackFrame } from '@obzerver/node/protocol';
import { VERSION } from './version.js';
import { usesOf } from './features/catalog.js';
import { maxOf, minOf } from './mathutil.js';
import { SLOT_MS } from './db.js';
import { openSecretCount, secretGroups } from './secrets.js';
import { openAttackCount } from './attacks.js';
import { openVulnerabilityCount } from './vulnerabilities.js';
import { band, baseline, typical, historySplit, hybridOperations, hybridSeries, hybridTotals, historyErrorCount, usualWindow, rawOldest } from './history.js';

// ------------------------------------------------------------------ types

/** service and env narrow every view to one app and/or one environment (production, staging…). */
export interface Window {
  from: number; to: number; service: string | null; env?: string | null;
  /** Only one tenant's traffic (an email domain when `tenantGuessed`), and/or only one user's. */
  tenant?: string | null; tenantGuessed?: boolean; user?: string | null;
}
export interface WindowQuery { from?: string | number; to?: string | number; range?: string | number; service?: string; env?: string; tenant?: string; tenantGuessed?: string; guessed?: string; user?: string }

/** Minimal shape of a traces row used by stats/series. */
interface TimedRow { ts: number; duration: number; failed: number | boolean; status?: number | null; queue_wait?: number | null }

export interface Stats {
  calls: number; failed: number; failureRate: number; avg: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null; totalTime: number;
}

export interface SeriesPoint {
  t: number; count: number; rpm: number | null; failed: number; s2xx: number; s4xx: number; s5xx: number;
  avg: number | null; p95: number | null; p50: number | null; failureRate: number; queueWaitAvg?: number | null; queueWaitP95?: number | null;
}

export interface OperationRow extends Stats {
  service: string; name: string; method: string | null; route: string | null; rpm: number | null; lastSeen: number; spark: number[]; s4xx: number;
  /** 429 (rate-limited) responses. */
  s429?: number;
  queue?: string | null; queueWaitAvg?: number | null; queueWaitP95?: number | null;
}

export interface OperationQuery { kind?: string; name: string; service?: string; sort?: string; filter?: string; limit?: number | string; offset?: number | string; /** 0.32.6: how many paths to list (20 by default, "show all" asks for up to 500) */ pathsLimit?: number | string }
/** `tokens` (0.25.4): an email, phone or IP typed into search, as the pseudonyms it is stored as; searched instead of q. */
export interface TracesQuery { q?: string; tokens?: string[] | null; failed?: string | boolean; minDuration?: string | number; kind?: string; limit?: number | string }
export interface LogsQuery { level?: string; q?: string; tokens?: string[] | null; traceId?: string; before?: string | number; limit?: number | string }

export interface ExecSpan {
  id: string; parentId: string | null; name: string; kind: string; start: number; duration: number; self: number; count?: number;
  attrs?: Record<string, any>; error?: string;
}
export interface MergedSpan extends ExecSpan { service: string; executionId: number; root: boolean }

export interface ExecutionRecord {
  id: number; traceId: string; spanId: string; parentSpanId: string | null; service: string; version: string | null; instance: string | null;
  kind: string; name: string; method: string | null; route: string | null; path: string | null; status: number | null; duration: number; ts: number;
  userId: string | null; tenantId: string | null; failed: boolean; errorClass: string | null; fingerprint: string | null; errorMessage: string | null; queue: string | null;
  queueWait: number | null; attempt: number | null; sampled: boolean; tags: Record<string, unknown> | null; capture: Record<string, any> | null; request: Record<string, any> | null; spansSkipped: boolean; keptBy: string | null; spans: ExecSpan[];
  /** Set for GraphQL requests: the operation, its query text and the errors in its result. */
  graphql: { type: string; operation: string | null; fields: string[]; document?: string; errors: number; clientErrors: number; batch?: number } | null;
  rpc: { system: string; service: string; method: string; type: string; code: number; messagesIn?: number; messagesOut?: number } | null;
}

export interface ErrorEvent {
  id: number; ts: number; service: string; version: string | null; instance: string | null; traceId: string | null; fingerprint: string; class: string;
  message: string; stack: string; frames: StackFrame[]; handled: boolean; httpStatus: number | null; operation: string | null; kind: string | null; userId: string | null; code: string | null;
}

export interface LogEntry {
  id: number; ts: number; service: string; instance: string | null; level: string; message: string; logger: string | null; traceId: string | null; spanId: string | null;
  attrs: Record<string, unknown> | null; executionId?: number | null;
}

export interface ReleaseChange { type: string; label: string; change: 'new' | 'gone' | 'more_frequent' | 'less_frequent' | 'slower'; perRequest?: number | null; multiplier?: number | null; selfMs?: number | null }
export type Verdict = 'regression' | 'changed' | 'clean' | 'not_enough_data' | 'baseline';

export interface VersionStats {
  requests: number; s5xx: number; errorRate: number | null; p95: number | null; avg: number | null; first: number | null; last: number | null; rpm: number | null;
}

/** Runtime while a version was serving, per instance: memory level and growth, CPU and event loop. */
export interface RuntimeStats {
  samples: number; hours: number; heapUsed: number | null; rss: number | null;
  /** Least-squares slope of heap used over time, MB per hour, averaged across instances. */
  heapGrowth: number | null; rssGrowth: number | null;
  cpuUtil: number | null; cpu: number | null; elP99: number | null;
}

export interface ReleaseVerdict {
  service: string; version: string; previous: string | null; verdict: Verdict; summary: string; stats: VersionStats; previousStats?: VersionStats;
  runtime?: RuntimeStats | null; previousRuntime?: RuntimeStats | null;
  newErrors: Row[]; evidence: { type: string; text: string }[]; changes: ReleaseChange[]; z?: number | null;
}

// ------------------------------------------------------------------ helpers

const BUCKETS = [10e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3];

export function bucketFor(from: number, to: number, target = 60): number {
  const span = Math.max(1, to - from);
  return BUCKETS.find((b) => span / b <= target) ?? BUCKETS[BUCKETS.length - 1];
}

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Exported for Obzerver Plus's read modules (0.28.1), as are scope, scopeBase and buckets. */
export const round = (v: number | null | undefined, d = 2): number | null => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const round0 = (v: number | null | undefined, d = 2): number => round(v, d) ?? 0;
const avg = (arr: number[]): number | null => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const sum = (arr: number[]): number => arr.reduce((a, b) => a + b, 0);

const asc = (a: number, b: number): number => a - b;
/** Code-point order, as SQLite sorts text. */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
function parse<T>(s: string | null | undefined, fb: T): T {
  try { return s ? (JSON.parse(s) as T) : fb; } catch { return fb; }
}
const group = <T, K>(items: T[], key: (t: T) => K): Map<K, T[]> => {
  const m = new Map<K, T[]>();
  for (const it of items) { const k = key(it); const l = m.get(k); if (l) l.push(it); else m.set(k, [it]); }
  return m;
};

/** Normalise the common window params. */
export function windowOf(q: WindowQuery = {}): Window {
  const to = Number(q.to) || Date.now();
  const from = Number(q.from) || to - (Number(q.range) || 3600e3);
  return { from, to, service: q.service || null, env: q.env || null, tenant: q.tenant || null, tenantGuessed: q.tenant ? [q.tenantGuessed, q.guessed].some((v) => v === '1' || v === 'true') : false, user: q.user || null };
}

/** True when the window is narrowed to one tenant or one user. */
export const isScoped = (w: Window): boolean => !!(w.tenant || w.user);

/** The tables `scope` can narrow to a tenant or user, and how each one reaches it. */
export type ScopeTable = 'traces' | 'errors' | 'spans' | 'logs' | 'host';

/**
 * The tenant/user condition for one table. Requests and errors carry tenant_id and user_id; a span reaches them
 * through its request (trace_row), a log line through its trace id; runtime samples and metrics belong to a host,
 * not to a tenant, so they aren't narrowed.
 */
function whoScope(w: Window, table: ScopeTable, alias = ''): { sql: string; args: Array<string | number> } | null {
  if (!isScoped(w) || table === 'host') return null;
  const cond: string[] = [];
  const args: Array<string | number> = [];
  if (w.tenant) { const t = tenantWhere(w.tenant, !!w.tenantGuessed); cond.push(t.sql); args.push(...t.args); }
  if (w.user) { cond.push('user_id = ?'); args.push(w.user); }
  const a = alias ? `${alias}.` : '';
  const own = cond.join(' AND ');
  if (table === 'traces' || table === 'errors') return { sql: own.replace(/\b(tenant_id|user_id)\b/g, `${a}$1`), args };
  // A request's spans and logs start at or after it; an hour of slack covers requests that began before the window.
  const span = [w.from - 3600e3, w.to];
  if (table === 'spans') return { sql: `${a}trace_row IN (SELECT id FROM traces WHERE ${own} AND ts >= ? AND ts <= ?)`, args: [...args, ...span] };
  return { sql: `${a}trace_id IN (SELECT trace_id FROM traces WHERE ${own} AND ts >= ? AND ts <= ?)`, args: [...args, ...span] };
}

export function scope(w: Window, alias = '', table: ScopeTable = 'traces'): { sql: string; args: Array<string | number> } {
  const a = alias ? `${alias}.` : '';
  const cond = [`${a}ts >= ?`, `${a}ts <= ?`];
  const args: Array<string | number> = [w.from, w.to];
  if (w.service) { cond.push(`${a}service = ?`); args.push(w.service); }
  if (w.env) { cond.push(`${a}env = ?`); args.push(w.env); }
  const who = whoScope(w, table, alias);
  if (who) { cond.push(who.sql); args.push(...who.args); }
  return { sql: cond.join(' AND '), args };
}

function stats(rows: TimedRow[]): Stats {
  const d = rows.map((r) => r.duration).sort(asc);
  const failed = rows.filter((r) => r.failed).length;
  return {
    calls: rows.length,
    failed,
    failureRate: rows.length ? round0((failed / rows.length) * 100) : 0,
    avg: round(avg(d)),
    p50: round(percentile(d, 50)),
    p95: round(percentile(d, 95)),
    p99: round(percentile(d, 99)),
    max: round(d[d.length - 1]),
    totalTime: round0(sum(d), 0),
  };
}

// ------------------------------------------------------------------ exact aggregates over compact columns

/**
 * A window's rows as columns. SQLite reads them in one pass over the `traces_window` index (which holds every
 * column used here, so no table row is touched) and hands each column over as one JSON array; JavaScript
 * keeps them in typed arrays: ~25 bytes a row instead of an object per row.
 */
export interface Columns {
  n: number; ts: Float64Array; d: Float64Array; failed: Uint8Array;
  /** 0.32.9: whether the execution's spans were kept (1) or not (0). */
  sampled: Uint8Array;
  /** HTTP status, -1 where there is none. */
  status: Int32Array;
  /** Queue wait (jobs), NaN where there is none. */
  qw: Float64Array | null;
  /** Which operation (service and name) each row is, as an index into `ops`. */
  op: Int32Array | null; ops: Array<{ service: string; name: string }>;
}

export function readColumns(db: Db, where: string, args: Array<string | number>, { ops = false, queueWait = false, index = true } = {}): Columns {
  const r = db.get<{ n: number; ts: string; d: string; f: string | null; sm: string | null; st: string; qw?: string; sv?: string; nm?: string }>(
    `SELECT COUNT(*) n, json_group_array(ts) ts, json_group_array(duration) d, group_concat(failed, '') f, group_concat(COALESCE(sampled, 0) != 0, '') sm, json_group_array(status) st
      ${queueWait ? ', json_group_array(queue_wait) qw' : ''}${ops ? ', json_group_array(service) sv, json_group_array(name) nm' : ''}
    FROM traces${index ? ' INDEXED BY traces_window' : ''} WHERE ${where}`, ...args)!;
  const n = r.n;
  const f = r.f || '';
  const failed = new Uint8Array(n);
  for (let i = 0; i < n; i++) failed[i] = f.charCodeAt(i) === 49 ? 1 : 0;
  const sm = r.sm || '';
  const sampled = new Uint8Array(n);
  for (let i = 0; i < n; i++) sampled[i] = sm.charCodeAt(i) === 49 ? 1 : 0;
  const st = JSON.parse(r.st) as Array<number | null>;
  const status = new Int32Array(n);
  for (let i = 0; i < n; i++) status[i] = st[i] ?? -1;
  let qw: Float64Array | null = null;
  if (queueWait) { const q = JSON.parse(r.qw!) as Array<number | null>; qw = new Float64Array(n); for (let i = 0; i < n; i++) qw[i] = q[i] ?? NaN; }
  let op: Int32Array | null = null;
  const list: Columns['ops'] = [];
  if (ops) {
    const sv = JSON.parse(r.sv!) as string[];
    const nm = JSON.parse(r.nm!) as string[];
    const ids = new Map<string, Map<string, number>>();
    op = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      let byName = ids.get(sv[i]);
      if (!byName) ids.set(sv[i], (byName = new Map()));
      let id = byName.get(nm[i]);
      if (id === undefined) { id = list.length; byName.set(nm[i], id); list.push({ service: sv[i], name: nm[i] }); }
      op[i] = id;
    }
  }
  return { n, ts: Float64Array.from(JSON.parse(r.ts) as number[]), d: Float64Array.from(JSON.parse(r.d) as number[]), failed, sampled, status, qw, op, ops: list };
}

// ------------------------------------------------------------------ the window cache

/**
 * A window is read as 5-minute slots. A slot that lies wholly inside the window is kept in memory after it is
 * read, together with the slot's write mark (`slot_marks`, bumped by ingest and retention whenever a row in
 * that slot is written or deleted); the next read reuses it while the mark is unchanged. Only the window's
 * partial first slot, its open last slot and slots that changed are read from SQLite again. The numbers are
 * computed from the same rows as before, so they stay exact; the cache only saves reading them.
 */
export const SLOT = SLOT_MS;
const cacheLimit = (() => { const mb = Number(process.env.OBZERVER_READ_CACHE_MB ?? 256); return Number.isFinite(mb) && mb >= 0 ? mb * 1024 * 1024 : 256 * 1024 * 1024; })();
interface Cached { mark: number; cols: Columns; bytes: number }
const slotCaches = new WeakMap<object, Map<string, Cached>>();
let cachedBytes = 0;
export const cacheStats = { hits: 0, misses: 0, evicted: 0, get bytes() { return cachedBytes; } };

const colBytes = (c: Columns) => c.n * (8 + 8 + 1 + 1 + 4 + (c.qw ? 8 : 0) + (c.op ? 4 : 0)) + c.ops.length * 64;

/**
 * The window's rows as columns: `base` filters (no time condition) and the time range is [from, to], both ends
 * included. Same rows, same numbers as `readColumns` over the whole window.
 */
export function readWindow(db: Db, base: string, args: Array<string | number>, from: number, to: number, opts: { ops?: boolean; queueWait?: boolean } = {}): Columns {
  const range = (lo: number, hi: number, inclusive: boolean) =>
    readColumns(db, `${base} AND ts >= ? AND ts ${inclusive ? '<=' : '<'} ?`, [...args, lo, hi], opts);
  const first = Math.ceil(from / SLOT) * SLOT;
  const last = Math.floor((to + 1) / SLOT) * SLOT; // whole slots [first, last) lie inside [from, to]
  if (!cacheLimit || last - first < SLOT) return range(from, to, true);
  let cache = slotCaches.get(db.raw);
  if (!cache) slotCaches.set(db.raw, (cache = new Map()));
  // Marks first, rows second: a write in between leaves a newer mark than the cached rows' and is read again.
  const marks = new Map(db.all<{ slot: number; v: number }>('SELECT slot, v FROM slot_marks WHERE slot >= ? AND slot < ?', first, last).map((r) => [r.slot, r.v]));
  const key = `${base}\u0001${JSON.stringify(args)}\u0001${opts.ops ? 1 : 0}${opts.queueWait ? 1 : 0}\u0001`;
  const parts: Columns[] = [];
  if (from < first) parts.push(range(from, first, false));
  for (let t = first; t < last; t += SLOT) {
    const mark = marks.get(t) ?? 0;
    const k = key + t;
    const hit = cache.get(k);
    if (hit && hit.mark === mark) {
      cacheStats.hits++;
      cache.delete(k); cache.set(k, hit); // most recently used last
      parts.push(hit.cols);
      continue;
    }
    cacheStats.misses++;
    const cols = range(t, t + SLOT, false);
    if (hit) { cachedBytes -= hit.bytes; cache.delete(k); }
    const bytes = colBytes(cols);
    cache.set(k, { mark, cols, bytes });
    cachedBytes += bytes;
    parts.push(cols);
  }
  if (last <= to) parts.push(range(last, to, true));
  // Least recently used first out.
  for (const [k, v] of cache) {
    if (cachedBytes <= cacheLimit) break;
    cache.delete(k); cachedBytes -= v.bytes; cacheStats.evicted++;
  }
  return concatColumns(parts, opts);
}

/** Columns end to end, with each part's operations mapped onto one list. */
function concatColumns(parts: Columns[], { ops = false, queueWait = false }: { ops?: boolean; queueWait?: boolean }): Columns {
  const n = parts.reduce((a, c) => a + c.n, 0);
  const out: Columns = {
    n, ts: new Float64Array(n), d: new Float64Array(n), failed: new Uint8Array(n), sampled: new Uint8Array(n), status: new Int32Array(n),
    qw: queueWait ? new Float64Array(n) : null, op: ops ? new Int32Array(n) : null, ops: [],
  };
  const ids = new Map<string, number>();
  let at = 0;
  for (const c of parts) {
    out.ts.set(c.ts, at); out.d.set(c.d, at); out.failed.set(c.failed, at); out.sampled.set(c.sampled, at); out.status.set(c.status, at);
    if (out.qw && c.qw) out.qw.set(c.qw, at);
    if (out.op && c.op) {
      const map = c.ops.map(({ service, name }) => {
        const k = `${service}\u0000${name}`;
        let id = ids.get(k);
        if (id === undefined) { id = out.ops.length; ids.set(k, id); out.ops.push({ service, name }); }
        return id;
      });
      for (let i = 0; i < c.n; i++) out.op[at + i] = map[c.op[i]];
    }
    at += c.n;
  }
  return out;
}

/** The scope's conditions without the time range (readWindow adds it). */
export function scopeBase(w: Window): { sql: string; args: Array<string | number> } {
  const cond: string[] = [];
  const args: Array<string | number> = [];
  if (w.service) { cond.push('service = ?'); args.push(w.service); }
  if (w.env) { cond.push('env = ?'); args.push(w.env); }
  const who = whoScope(w, 'traces');
  if (who) { cond.push(who.sql); args.push(...who.args); }
  return { sql: cond.length ? ` AND ${cond.join(' AND ')}` : '', args };
}

/** One group's numbers: exact counts, sums and percentiles of the measured value. */
export interface Agg {
  calls: number; failed: number; s4xx: number; s5xx: number; s429: number;
  /** Microseconds, summed as integers: exact, with no floating-point drift. */
  total: number;
  max: number | null; last: number | null; p50: number | null; p95: number | null; p99: number | null;
}

/**
 * Exact statistics per group: each group's values are laid out next to each other (a counting sort, O(n))
 * and each group's run is sorted on its own, natively, as a Float64Array. Percentiles are nearest-rank, the
 * definition `percentile` uses: the ceil(p·n/100)-th smallest value.
 * `groupOf(i)` is the group of row i, or -1 to leave the row out. Rows without a value (NaN) are left out.
 */
export function groupAgg(c: Columns, groups: number, groupOf: (i: number) => number, value: Float64Array = c.d): Agg[] {
  const count = new Int32Array(groups);
  const g = new Int32Array(c.n);
  for (let i = 0; i < c.n; i++) {
    const k = Number.isNaN(value[i]) ? -1 : groupOf(i);
    g[i] = k;
    if (k >= 0) count[k]++;
  }
  const start = new Int32Array(groups + 1);
  for (let k = 0; k < groups; k++) start[k + 1] = start[k] + count[k];
  const pos = start.slice(0, groups);
  const vals = new Float64Array(start[groups]);
  const out: Agg[] = Array.from({ length: groups }, () => ({ calls: 0, failed: 0, s4xx: 0, s5xx: 0, s429: 0, total: 0, max: null, last: null, p50: null, p95: null, p99: null }));
  for (let i = 0; i < c.n; i++) {
    const k = g[i];
    if (k < 0) continue;
    const v = value[i];
    vals[pos[k]++] = v;
    const a = out[k];
    a.calls++;
    a.failed += c.failed[i];
    const s = c.status[i];
    if (s >= 500) a.s5xx++; else if (s >= 400) { a.s4xx++; if (s === 429) a.s429++; }
    a.total += Math.round(v * 1000);
    if (a.last == null || c.ts[i] > a.last) a.last = c.ts[i];
  }
  for (let k = 0; k < groups; k++) {
    const n = count[k];
    if (!n) continue;
    const run = vals.subarray(start[k], start[k + 1]).sort();
    const a = out[k];
    const at = (p: number) => run[Math.ceil((p * n) / 100) - 1];
    a.max = run[n - 1]; a.p50 = at(50); a.p95 = at(95); a.p99 = at(99);
  }
  return out;
}

/** The mean in ms to two decimals, rounded half up from the exact microsecond total. */
const meanOf = (a: Agg | undefined): number | null => (a && a.calls ? Math.round(a.total / (a.calls * 10)) / 100 : null);

/** `Stats` from an aggregate (an empty window when there is none). */
function statsOf(a: Agg | undefined): Stats {
  if (!a || !a.calls) return { calls: 0, failed: 0, failureRate: 0, avg: null, p50: null, p95: null, p99: null, max: null, totalTime: 0 };
  return {
    calls: a.calls, failed: a.failed, failureRate: round0((a.failed / a.calls) * 100), avg: meanOf(a),
    p50: round(a.p50), p95: round(a.p95), p99: round(a.p99), max: round(a.max), totalTime: Math.round(a.total / 1000),
  };
}
const allRows = () => 0;

/** Time series per bucket: the same points 0.15 built from row objects. */
function seriesOf(c: Columns, w: Window, extra?: string): { bucketMs: number; points: SeriesPoint[] } {
  const b = buckets(w);
  const at = (i: number) => b.index(c.ts[i]);
  const by = groupAgg(c, b.n, at);
  const qw = extra === 'job' && c.qw ? groupAgg(c, b.n, at, c.qw) : null;
  return {
    bucketMs: b.size,
    points: by.map((a, i) => {
      const n = a.calls;
      const o: SeriesPoint = {
        t: b.start + i * b.size, count: n, rpm: round(n / (b.size / 60000)), failed: a.failed, s2xx: n - a.s4xx - a.s5xx, s4xx: a.s4xx, s5xx: a.s5xx,
        avg: meanOf(a), p95: round(a.p95), p50: round(a.p50), failureRate: n ? round0((a.failed / n) * 100) : 0,
      };
      if (qw) { o.queueWaitAvg = meanOf(qw[i]); o.queueWaitP95 = round(qw[i].p95); }
      return o;
    }),
  };
}

export interface Buckets { size: number; start: number; n: number; index(ts: number): number }
export function buckets(w: Window, target?: number): Buckets {
  const size = bucketFor(w.from, w.to, target);
  const start = Math.floor(w.from / size) * size;
  const n = Math.ceil((w.to - start) / size);
  return { size, start, n, index: (ts) => { const i = Math.floor((ts - start) / size); return i >= 0 && i < n ? i : -1; } };
}

/** Time series of count / failures / avg / p95 per bucket. */
function series(rows: TimedRow[], w: Window, extra?: string): { bucketMs: number; points: SeriesPoint[] } {
  const b = buckets(w);
  const acc = Array.from({ length: b.n }, (_, i) => ({ t: b.start + i * b.size, d: [] as number[], failed: 0, s2: 0, s4: 0, s5: 0, qw: [] as number[] }));
  for (const r of rows) {
    const i = b.index(r.ts);
    if (i < 0) continue;
    const x = acc[i];
    x.d.push(r.duration);
    if (r.failed) x.failed++;
    const st = r.status ?? 0;
    if (st >= 500) x.s5++; else if (st >= 400) x.s4++; else x.s2++;
    if (r.queue_wait != null) x.qw.push(r.queue_wait);
  }
  return {
    bucketMs: b.size,
    points: acc.map((x) => {
      x.d.sort(asc);
      const o: SeriesPoint = {
        t: x.t, count: x.d.length, rpm: round(x.d.length / (b.size / 60000)), failed: x.failed, s2xx: x.s2, s4xx: x.s4, s5xx: x.s5,
        avg: round(avg(x.d)), p95: round(percentile(x.d, 95)), p50: round(percentile(x.d, 50)), failureRate: x.d.length ? round0((x.failed / x.d.length) * 100) : 0,
      };
      if (extra === 'job') { x.qw.sort(asc); o.queueWaitAvg = round(avg(x.qw)); o.queueWaitP95 = round(percentile(x.qw, 95)); }
      return o;
    }),
  };
}

// ------------------------------------------------------------------ meta / overview

export function meta(db: Db) {
  const services = db.all('SELECT * FROM services ORDER BY last_seen DESC').map((s) => ({
    id: s.id as string, firstSeen: s.first_seen as number, lastSeen: s.last_seen as number, environment: s.environment as string | null, sdk: s.sdk as string | null,
    node: s.node as string | null, frameworks: parse<string[]>(s.frameworks, []), instances: Object.keys(parse<Record<string, number>>(s.instances, {})),
  }));
  const versions = db.all<{ service: string; version: string; first: number; last: number }>('SELECT service, version, first, last FROM trace_versions ORDER BY first, service, version');
  const counts = db.get<{ traces: number; errors: number; logs: number }>('SELECT (SELECT COUNT(*) FROM traces) traces, (SELECT COUNT(*) FROM errors) errors, (SELECT COUNT(*) FROM logs) logs')!;
  const unreadAlerts = db.get<{ n: number }>('SELECT COUNT(*) n FROM alert_events WHERE read = 0 AND state = ?', 'firing')!.n;
  const openIssues = db.get<{ n: number }>("SELECT COUNT(*) n FROM issues WHERE status NOT IN ('closed','resolved')")!.n;
  // Environments seen, most recent first, with the apps that report from each.
  const envRows = db.all<{ service: string; env: string; last_seen: number }>('SELECT service, env, last_seen FROM service_envs ORDER BY last_seen DESC');
  const environments = [...new Set(envRows.map((r) => r.env))].map((env) => ({
    id: env, services: envRows.filter((r) => r.env === env).map((r) => r.service), lastSeen: maxOf(envRows.filter((r) => r.env === env).map((r) => r.last_seen)),
  }));
  const openAnomalies = db.get<{ n: number }>("SELECT COUNT(*) n FROM anomalies WHERE state = 'open'")!.n;
  return { version: VERSION, services, environments, versions, counts, unreadAlerts, openIssues, openSecrets: openSecretCount(db), openAttacks: openAttackCount(db), openVulnerabilities: openVulnerabilityCount(db), openAnomalies, uses: usesOf(db), now: Date.now() };
}

/**
 * Long-term roll-ups and baselines are kept per app, not per environment, so with an environment picked
 * views use raw data only and show no "usual" comparison (it would mix environments).
 */
const histSplit = (db: Db, w: Window) => (w.env || isScoped(w) ? null : historySplit(db, w.from));

export function overview(db: Db, w: Window) {
  const split = histSplit(db, w);
  if (split != null) return overviewFromHistory(db, w, split);
  const s = scope(w);
  const ps = scope({ ...w, from: w.from - (w.to - w.from), to: w.from });
  const minutes = (w.to - w.from) / 60000;
  // One read of the window's requests answers the totals, the chart and the route tables.
  const b = scopeBase(w);
  const http = readWindow(db, `kind = 'http'${b.sql}`, b.args, w.from, w.to, { ops: true });
  const curAgg = groupAgg(http, 1, allRows)[0];
  const cur = statsOf(curAgg);
  const pre = statsOf(groupAgg(readWindow(db, `kind = 'http'${b.sql}`, b.args, w.from - (w.to - w.from), w.from), 1, allRows)[0]);
  const jobCols = readWindow(db, `kind = 'job'${b.sql}`, b.args, w.from, w.to, { queueWait: true });
  const jobs = statsOf(groupAgg(jobCols, 1, allRows)[0]);
  const ops = operationsOf(db, http, w, 'http');
  const errorCount = db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors WHERE handled = 0 AND ${s.sql}`, ...s.args)!.n;
  const users = db.get<{ n: number }>(`SELECT COUNT(DISTINCT user_id) n FROM traces INDEXED BY traces_window WHERE kind IN ('http', 'job') AND user_id IS NOT NULL AND ${s.sql}`, ...s.args)!.n;
  const logCounts = db.all<{ level: string; n: number }>(`SELECT level, COUNT(*) n FROM logs WHERE ${scope(w, '', 'logs').sql} GROUP BY level`, ...scope(w, '', 'logs').args);
  const runtimeRows = db.all(`SELECT r.* FROM runtime r JOIN (SELECT service, instance, MAX(ts) mts FROM runtime WHERE ${scope(w, '', 'host').sql} GROUP BY service, instance) m
    ON r.service = m.service AND r.instance = m.instance AND r.ts = m.mts`, ...scope(w, '', 'host').args);
  const firing = db.all("SELECT id, name, type, last_value, last_change FROM alert_rules WHERE state = 'firing' AND enabled = 1");
  const s4 = curAgg.s4xx;
  const httpSeries = seriesOf(http, w);
  const jobSeries = seriesOf(jobCols, w, 'job');
  // The previous window only counts when raw data really covers it; otherwise there is nothing to compare.
  const oldest = rawOldest(db);
  const prevCovered = oldest != null && oldest <= w.from - (w.to - w.from) + 60000;
  return {
    kpis: {
      requests: cur.calls, rpm: round(cur.calls / minutes), failureRate: cur.failureRate, failed: cur.failed, clientErrors: s4,
      avg: cur.avg, p95: cur.p95, p99: cur.p99, errors: errorCount, users,
      prev: prevCovered ? { requests: pre.calls, failureRate: pre.failureRate, avg: pre.avg, p95: pre.p95 } : null,
      /** The same window on earlier weeks (or days): what is usual, from long-term history. */
      usual: w.env || isScoped(w) ? null : usualWindow(db, { series: 'op', kind: 'http', service: w.service }, w.from, w.to),
      jobs: jobs.calls, jobsFailed: jobs.failed,
    },
    series: httpSeries,
    /** Normal range per bucket (same hour on earlier weeks/days), or null without enough history. */
    band: w.env || isScoped(w) ? [] : band(db, { series: 'op', kind: 'http', service: w.service }, httpSeries.points.map((p) => p.t), httpSeries.bucketMs),
    jobSeries: jobSeries,
    jobBand: w.env || isScoped(w) ? [] : band(db, { series: 'op', kind: 'job', service: w.service }, jobSeries.points.map((p) => p.t), jobSeries.bucketMs),
    topByTime: [...ops].sort((a, b) => b.totalTime - a.totalTime).slice(0, 6),
    slowest: ops.filter((o) => o.calls >= 3).sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0)).slice(0, 6),
    mostFailing: ops.filter((o) => o.failed > 0).sort((a, b) => b.failureRate - a.failureRate).slice(0, 6),
    errorGroups: errorGroups(db, w, { handled: '0' }).slice(0, 6),
    logCounts: Object.fromEntries(logCounts.map((l) => [l.level, l.n])),
    runtime: runtimeRows.map((r) => ({ service: r.service as string, instance: r.instance as string, cpu: round(r.cpu), rss: r.rss as number, elP99: round(r.el_p99), elu: round(r.elu), ts: r.ts as number })),
    firing,
    /** Secrets that reached logs in this window, and places still to fix. */
    secrets: secretSummary(db, w),
  };
}

/** The overview for a window that reaches past raw retention: roll-ups up to `split`, raw data after it. */
function overviewFromHistory(db: Db, w: Window, split: number) {
  const minutes = (w.to - w.from) / 60000;
  const cur = hybridTotals(db, w, 'http', split);
  const jobs = hybridTotals(db, w, 'job', split);
  const ops = operations(db, w, 'http');
  const s = scope({ ...w, from: Math.max(w.from, split) });
  const rawErrors = w.to > split ? db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors WHERE handled = 0 AND ${s.sql}`, ...s.args)!.n : 0;
  const httpSeries = hybridSeries(db, w, 'http', split);
  const jobHist = hybridSeries(db, w, 'job', split);
  const firing = db.all("SELECT id, name, type, last_value, last_change FROM alert_rules WHERE state = 'firing' AND enabled = 1");
  return {
    fromHistory: { until: split, note: 'Older than raw data: numbers come from hourly summaries (latency within ~5%). Users, logs and error details are only kept for the raw-data period.' },
    kpis: {
      requests: cur.calls, rpm: round(cur.calls / minutes), failureRate: cur.failureRate, failed: cur.failed, clientErrors: cur.s4xx,
      avg: cur.avg, p95: cur.p95, p99: cur.p99, errors: historyErrorCount(db, w.from, Math.min(split, w.to), w.service) + rawErrors, users: null,
      prev: null, usual: usualWindow(db, { series: 'op', kind: 'http', service: w.service }, w.from, w.to),
      jobs: jobs.calls, jobsFailed: jobs.failed,
    },
    series: httpSeries,
    band: band(db, { series: 'op', kind: 'http', service: w.service }, httpSeries.points.map((p) => p.t as number), httpSeries.bucketMs),
    jobSeries: jobHist,
    jobBand: band(db, { series: 'op', kind: 'job', service: w.service }, jobHist.points.map((p) => p.t as number), jobHist.bucketMs),
    topByTime: [...ops].sort((a, b) => b.totalTime - a.totalTime).slice(0, 6),
    slowest: ops.filter((o) => o.calls >= 3).sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0)).slice(0, 6),
    mostFailing: ops.filter((o) => o.failed > 0).sort((a, b) => b.failureRate - a.failureRate).slice(0, 6),
    errorGroups: errorGroups(db, w, { handled: '0' }).slice(0, 6),
    logCounts: {},
    runtime: [],
    firing,
    /** Secrets that reached logs in this window, and places still to fix. */
    secrets: secretSummary(db, w),
  };
}

function secretSummary(db: Db, w: Window) {
  const groups = secretGroups(db, { from: w.from, to: w.to, service: w.service });
  const open = groups.filter((g) => g.status === 'open');
  return { open: open.length, inWindow: groups.reduce((a, g) => a + g.inWindow, 0), top: open.slice(0, 3) };
}

// ------------------------------------------------------------------ operations

/** GraphQL requests are stored as requests whose method is the operation type. */
export const GRAPHQL_METHODS = ['QUERY', 'MUTATION', 'SUBSCRIPTION'] as const;

/** gRPC status code names, by code. */
export const GRPC_CODE_NAMES = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED'];
/** Calls per gRPC status code name, from a table's rpc_code column. */
function rpcCodeCounts(db: Db, where: string, args: Array<string | number>, table: 'traces' | 'spans'): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of db.all<{ c: number | null; n: number }>(`SELECT rpc_code c, ${table === 'spans' ? 'SUM(count)' : 'COUNT(*)'} n FROM ${table} WHERE ${where} GROUP BY rpc_code ORDER BY n DESC`, ...args)) {
    out[r.c == null ? 'none' : GRPC_CODE_NAMES[r.c] ?? String(r.c)] = r.n;
  }
  return out;
}
export const isGraphqlMethod = (m: string | null | undefined): boolean => !!m && (GRAPHQL_METHODS as readonly string[]).includes(m);

/** Requests over one protocol: HTTP routes, or GraphQL operations. */
/**
 * The share of each route's or job's time spent in database calls: the database spans' own time (per-minute totals
 * kept at ingest) over the duration of the executions whose spans were kept, in the same minutes.
 * 0.32.9: the executions' time comes from the window's rows that the Requests page reads anyway (`sampledTime`), not
 * from a second pass over every request in the window; only executions of the page's kind count.
 */
function dbTimes(db: Db, w: Window): Map<string, number> {
  const M = 60000;
  const lo = Math.floor(w.from / M) * M;
  const extra: string[] = [];
  const args: Array<string | number> = [];
  if (w.service) { extra.push('service = ?'); args.push(w.service); }
  if (w.env) { extra.push('env = ?'); args.push(w.env); }
  const more = extra.length ? ` AND ${extra.join(' AND ')}` : '';
  const dbTime = new Map<string, number>();
  const spansWho = whoScope(w, 'spans');
  if (spansWho) {
    // The per-minute totals have no tenant or user: a narrowed window reads the spans themselves.
    for (const r of db.all<{ operation: string; service: string; d: number }>(
      `SELECT operation, service, SUM(self) d FROM spans WHERE kind = 'db' AND ts >= ? AND ts <= ?${more} AND ${spansWho.sql} GROUP BY operation, service`, w.from, w.to, ...args, ...spansWho.args)) {
      dbTime.set(`${r.service}\u0000${r.operation}`, r.d);
    }
  } else {
    for (const r of db.all<{ operation: string; service: string; d: number }>(
      `SELECT operation, service, SUM(self_us) d FROM span_minutes WHERE kind = 'db' AND t >= ? AND t <= ?${more} GROUP BY operation, service`, lo, w.to, ...args)) {
      dbTime.set(`${r.service}\u0000${r.operation}`, r.d / 1000);
    }
  }
  return dbTime;
}

/** Time of the executions whose spans were kept, per service and name, from a window's columns. The per-minute
 *  database totals start at the window's first whole minute, so (unscoped) the part of that minute before the
 *  window is added from the table: at most a minute of rows. */
function sampledTime(db: Db, w: Window, kind: string, c: Columns): Map<string, number> {
  const out = new Map<string, number>();
  const op = c.op!;
  const per = new Float64Array(c.ops.length);
  for (let i = 0; i < c.n; i++) if (c.sampled[i]) per[op[i]] += c.d[i];
  c.ops.forEach((o, i) => { if (per[i]) out.set(`${o.service}\u0000${o.name}`, per[i]); });
  const lo = Math.floor(w.from / 60000) * 60000;
  if (!isScoped(w) && lo < w.from) {
    const b = scopeBase(w);
    for (const r of db.all<{ name: string; service: string; t: number }>(
      `SELECT name, service, SUM(duration) t FROM traces INDEXED BY traces_window WHERE kind = ? AND sampled = 1 AND ts >= ? AND ts < ?${b.sql} GROUP BY service, name`, kind, lo, w.from, ...b.args)) {
      const k = `${r.service}\u0000${r.name}`;
      out.set(k, (out.get(k) ?? 0) + r.t);
    }
  }
  return out;
}

const shareOf = (dbTime: Map<string, number>, time: Map<string, number>, key: string): number | null => {
  const t = time.get(key);
  if (!dbTime.size || !t || !(t > 0)) return null;
  return Math.min(100, round((dbTime.get(key) ?? 0) / t * 100, 1)!);
};

/** Each route's or job's database share over the window (for windows older than raw retention). */
export function dbShares(db: Db, w: Window, kind = 'http'): Map<string, number> {
  const dbTime = dbTimes(db, w);
  const out = new Map<string, number>();
  if (!dbTime.size) return out;
  const tracesWho = whoScope(w, 'traces');
  const lo = Math.floor(w.from / 60000) * 60000;
  const b = scopeBase(w);
  const time = new Map<string, number>();
  for (const r of db.all<{ name: string; service: string; t: number }>(
    `SELECT name, service, SUM(duration) t FROM traces INDEXED BY traces_window WHERE kind = ? AND sampled = 1 AND ts >= ? AND ts <= ?${b.sql} GROUP BY service, name`,
    kind, tracesWho ? w.from : lo, w.to, ...b.args)) time.set(`${r.service}\u0000${r.name}`, r.t);
  for (const k of time.keys()) { const v = shareOf(dbTime, time, k); if (v != null) out.set(k, v); }
  return out;
}

export function operationsBy(db: Db, w: Window, kind: string, protocol?: string): Array<OperationRow & { dbShare: number | null }> {
  let rows: Array<OperationRow & { dbShare: number | null }>;
  if (histSplit(db, w) != null) {
    const shares = dbShares(db, w, kind);
    rows = operations(db, w, kind).map((o) => ({ ...o, dbShare: shares.get(`${o.service}\u0000${o.name}`) ?? null }));
  } else {
    // One read of the window's rows (usually from the cache) for both the routes' numbers and their database share.
    const b = scopeBase(w);
    const c = readWindow(db, `kind = ?${b.sql}`, [kind, ...b.args], w.from, w.to, { ops: true, queueWait: kind === 'job' });
    const dbTime = dbTimes(db, w);
    const time = dbTime.size ? sampledTime(db, w, kind, c) : new Map<string, number>();
    rows = operationsOf(db, c, w, kind).map((o) => ({ ...o, dbShare: shareOf(dbTime, time, `${o.service}\u0000${o.name}`) }));
  }
  if (kind !== 'http' || !PROTOCOLS.includes(protocol as Protocol)) return rows;
  return rows.filter((o) => protocolOf(o.method || o.name.split(' ')[0]) === protocol);
}

/** The protocols requests come in, each its own tab on Requests: HTTP routes, GraphQL operations, gRPC methods,
 *  (0.32.0) Next.js server actions (stored as ACTION requests) and (0.32.7) tRPC procedures (TRPC requests). */
export const PROTOCOLS = ['http', 'graphql', 'grpc', 'action', 'trpc'] as const;
export type Protocol = typeof PROTOCOLS[number];
export const protocolOf = (method: string | null | undefined): Protocol => (isGraphqlMethod(method) ? 'graphql' : method === 'GRPC' ? 'grpc' : method === 'ACTION' ? 'action' : method === 'TRPC' ? 'trpc' : 'http');

/** Throughput and latency for one protocol's requests (each Requests tab's charts). */
export function protocolSeries(db: Db, w: Window, protocol: string) {
  const b = scopeBase(w);
  const OTHER = [...GRAPHQL_METHODS, 'GRPC', 'ACTION', 'TRPC'];
  const [cond, args] = protocol === 'graphql' ? [`COALESCE(method, '') IN (${GRAPHQL_METHODS.map(() => '?').join(', ')})`, [...GRAPHQL_METHODS]]
    : protocol === 'grpc' ? ["method = 'GRPC'", []]
    : protocol === 'action' ? ["method = 'ACTION'", []]
    : protocol === 'trpc' ? ["method = 'TRPC'", []]
    : [`COALESCE(method, '') NOT IN (${OTHER.map(() => '?').join(', ')})`, OTHER];
  return seriesOf(readWindow(db, `kind = 'http'${b.sql} AND ${cond}`, [...b.args, ...args], w.from, w.to), w);
}

export function operations(db: Db, w: Window, kind = 'http'): OperationRow[] {
  // Older than raw retention: the long-term roll-ups answer (latency within ~5%), raw data for the rest.
  const split = histSplit(db, w);
  if (split != null) return hybridOperations(db, w, kind, split) as unknown as OperationRow[];
  const s = scope(w);
  const b = scopeBase(w);
  return operationsOf(db, readWindow(db, `kind = ?${b.sql}`, [kind, ...b.args], w.from, w.to, { ops: true, queueWait: kind === 'job' }), w, kind);
}

/**
 * Own and total time per span name for one route: whole minutes from the per-minute totals kept at ingest,
 * the window's partial first and last minute from the spans themselves. Exact, and the same as summing spans.
 */
function spanBreakdown(db: Db, w: Window, name: string, service?: string) {
  const M = 60000;
  const lo = Math.ceil(w.from / M) * M;
  const hi = Math.floor((w.to + 1) / M) * M; // minutes [lo, hi) lie wholly inside [from, to]
  const who = whoScope(w, 'spans');
  const filt = (alias: string, env: string) => `${w.service ? ` AND ${alias}service = ?` : ''}${service ? ` AND ${alias}service = ?` : ''}${w.env ? ` AND ${env} = ?` : ''}`;
  const fargs = [...(w.service ? [w.service] : []), ...(service ? [service] : []), ...(w.env ? [w.env] : [])];
  type B = { name: string; kind: string; calls: number; execs: number; self: number; total: number; traces: number };
  const acc = new Map<string, B>();
  const add = (r: B) => {
    const k = `${r.name}\u0000${r.kind}`;
    const x = acc.get(k);
    if (x) { x.calls += r.calls; x.execs += r.execs; x.self += r.self; x.total += r.total; x.traces += r.traces; } else acc.set(k, { ...r });
  };
  const raw = (from: number, to: number, upTo: '<' | '<=') => {
    for (const r of db.all<B>(`SELECT name, kind, COUNT(*) calls, SUM(count) execs, SUM(CAST(ROUND(self * 1000) AS INTEGER)) self, SUM(CAST(ROUND(duration * 1000) AS INTEGER)) total,
        COUNT(DISTINCT trace_row) traces FROM spans WHERE operation = ? AND ts >= ? AND ts ${upTo} ?${filt('', 'env')}${who ? ` AND ${who.sql}` : ''} GROUP BY name, kind`, name, from, to, ...fargs, ...(who?.args ?? []))) add(r);
  };
  if (lo < hi && !who) { // the per-minute totals have no tenant or user
    for (const r of db.all<B>(`SELECT name, kind, SUM(calls) calls, SUM(execs) execs, SUM(self_us) self, SUM(total_us) total, SUM(traces) traces
        FROM span_minutes WHERE operation = ? AND t >= ? AND t < ?${filt('', 'env')} GROUP BY name, kind`, name, lo, hi, ...fargs)) add(r);
    if (w.from < lo) raw(w.from, lo, '<');
    if (hi <= w.to) raw(hi, w.to, '<=');
  } else raw(w.from, w.to, '<=');
  return [...acc.values()].map((b) => ({ ...b, self: b.self / 1000, total: b.total / 1000 }))
    .sort((a, b) => b.self - a.self || cmp(a.name, b.name) || cmp(a.kind, b.kind)).slice(0, 15);
}

/** Per-route numbers from a window's columns. */
function operationsOf(db: Db, c: Columns, w: Window, kind: string): OperationRow[] {
  const minutes = (w.to - w.from) / 60000;
  const op = c.op!;
  const lat = groupAgg(c, c.ops.length, (i) => op[i]);
  const qw = kind === 'job' && c.qw ? groupAgg(c, c.ops.length, (i) => op[i], c.qw) : null;
  const b = buckets(w, 24);
  const spark = c.ops.map(() => new Array<number>(b.n).fill(0));
  for (let i = 0; i < c.n; i++) { const k = b.index(c.ts[i]); if (k >= 0) spark[op[i]][k]++; }
  // Method, route and queue: the route's first row in the window, as before.
  const env = w.env ? ' AND env = ?' : '';
  return c.ops.map(({ service, name }, k) => {
    const meta = db.get<{ method: string | null; route: string | null; queue: string | null }>(
      `SELECT method, route, queue FROM traces WHERE name = ? AND kind = ? AND service = ? AND ts >= ? AND ts <= ?${env} ORDER BY ts LIMIT 1`, name, kind, service, w.from, w.to, ...(w.env ? [w.env] : []))!;
    const a = lat[k];
    const st = statsOf(a);
    const out: OperationRow = {
      service, name, method: meta.method, route: meta.route, ...st,
      rpm: round(st.calls / minutes), lastSeen: a.last as number, spark: spark[k], s4xx: a.s4xx, s429: a.s429,
    };
    if (qw) { out.queue = meta.queue; out.queueWaitAvg = meanOf(qw[k]); out.queueWaitP95 = round(qw[k].p95); }
    return out;
  }).sort((x, y) => y.calls - x.calls || cmp(x.service, y.service) || cmp(x.name, y.name));
}

export function operation(db: Db, w: Window, { kind = 'http', name, service, sort = 'recent', filter = 'all', limit = 50, offset = 0, pathsLimit = 20 }: OperationQuery) {
  const s = scope(w);
  const svcCond = service ? ' AND service = ?' : '';
  const svcArgs = service ? [service] : [];
  const ob = scopeBase(w);
  const cols = readWindow(db, `kind = ? AND name = ?${ob.sql}${svcCond}`, [kind, name, ...ob.args, ...svcArgs], w.from, w.to, { queueWait: kind === 'job' });
  const st = statsOf(groupAgg(cols, 1, allRows)[0]);
  const statuses: Record<string, number> = {};
  for (let i = 0; i < cols.n; i++) { const k = cols.status[i] < 0 ? 'none' : String(cols.status[i]); statuses[k] = (statuses[k] || 0) + 1; }
  // latency histogram (log buckets)
  const edges = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, Infinity];
  const hist = edges.map((e, i) => ({ le: e, label: i === edges.length - 1 ? `>${edges[i - 1]}ms` : `≤${e}ms`, count: 0 }));
  for (let i = 0; i < cols.n; i++) { const d = cols.d[i]; let k = 0; while (d > edges[k]) k++; hist[k].count++; }
  while (hist.length > 1 && hist[hist.length - 1].count === 0) hist.pop();

  let where = `kind = ? AND name = ? AND ${s.sql}${svcCond}`;
  const args: Array<string | number> = [kind, name, ...s.args, ...svcArgs];
  if (filter === 'failed') where += ' AND failed = 1';
  if (filter === 'slow' && st.p95 != null) { where += ' AND duration >= ?'; args.push(st.p95); }
  const order = sort === 'slowest' ? 'duration DESC' : sort === 'fastest' ? 'duration ASC' : 'ts DESC';
  const executions = db.all(`SELECT id, ts, duration, failed, status, rpc_code, user_id, trace_id, version, instance, error_class, error_message, queue_wait, attempt, sampled
    FROM traces WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, Number(limit), Number(offset));
  const total = db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces INDEXED BY traces_window WHERE ${where}`, ...args)!.n;

  // Where the time goes for this operation (own time per span name)
  const breakdown = spanBreakdown(db, w, name, service);
  const links = breakdown.some((b) => b.kind === 'db' || b.kind === 'orm' || b.kind === 'http') ? breakdownLinks(db, w, name, service) : new Map();
  const sampled = db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces INDEXED BY traces_window WHERE kind = ? AND name = ? AND sampled = 1 AND ${s.sql}${svcCond}`, kind, name, ...s.args, ...svcArgs)!.n || 1;
  const errors = db.all(`SELECT fingerprint, class, MAX(message) message, COUNT(*) n, MIN(handled) handled FROM errors WHERE operation = ? AND ${s.sql}${svcCond} GROUP BY fingerprint ORDER BY n DESC LIMIT 10`, name, ...s.args, ...svcArgs);
  const hf = { series: 'op' as const, kind, service, name };
  // Past raw retention, the numbers and charts come from roll-ups; executions exist only for the raw period.
  const split = histSplit(db, w);
  const hw = { from: w.from, to: w.to, service: service || null, name };
  const opSeries = split != null ? hybridSeries(db, hw, kind, split) : seriesOf(cols, w, kind);
  const fullStats = split != null ? hybridTotals(db, hw, kind, split) : st;
  return {
    name, kind, service, stats: { ...fullStats, rpm: round(fullStats.calls / ((w.to - w.from) / 60000)) }, statuses, histogram: hist,
    rpcCodes: name.startsWith('GRPC ') ? rpcCodeCounts(db, `kind = ? AND name = ? AND ${s.sql}${svcCond}`, [kind, name, ...s.args, ...svcArgs], 'traces') : null,
    who: whoCalled(db.all<{ tenant_id: string | null; user_id: string | null; duration: number; failed: number }>(
      `SELECT tenant_id, user_id, duration, failed FROM traces INDEXED BY traces_window WHERE kind = ? AND name = ? AND ${s.sql}${svcCond}`, kind, name, ...s.args, ...svcArgs)),
    series: opSeries, executions, total,
    fromHistory: split != null ? { until: split, note: 'Older than raw data: numbers and charts come from hourly summaries (latency within ~5%). Executions, status codes and the breakdown cover only the raw-data period.' } : null,
    band: w.env || isScoped(w) ? [] : band(db, hf, opSeries.points.map((p) => p.t as number), opSeries.bucketMs),
    /** What is normal: for this hour (seasonal) and over the last 4 weeks, from long-term roll-ups. */
    usual: w.env || isScoped(w) ? { thisHour: null, last4Weeks: null } : { thisHour: baseline(db, hf, w.to), last4Weeks: typical(db, hf, w.to) },
    breakdown: breakdown.map((b) => ({ ...b, self: round(b.self), total: round(b.total), perExec: round(b.execs / sampled), avgSelf: round(b.self / sampled), link: links.get(`${b.name}\u0000${b.kind}`) ?? null })),
    errors,
    nextjs: kind === 'http' ? nextjsSummary(db, w, name, service, breakdown, sampled) : null,
    // 0.32.7: how the request came in (TRPC, ACTION, GRPC, a GraphQL type, or an HTTP method), for the page's subtitle.
    method: db.get<{ method: string | null }>(`SELECT method FROM traces WHERE kind = ? AND name = ?${svcCond} ORDER BY ts DESC LIMIT 1`, kind, name, ...svcArgs)?.method ?? null,
    paths: kind === 'http' && !name.startsWith('GRPC ') ? pathsOf(db, w, kind, name, service, Math.min(500, Math.max(1, Number(pathsLimit) || 20))) : null,
  };
}

/**
 * 0.32.6. How a route's template splits into segments: literal text, a param that takes one segment, or a catch-all.
 * Understands Next.js ([id], [...slug], [[...slug]]), Express and Fastify (:id, *) and OpenAPI-style ({id}).
 */
export function routeParams(route: string): { params: Array<{ name: string; index: number }>; catchAll: boolean; segments: number } {
  const segs = route.split('?')[0].split('/').filter(Boolean);
  const params: Array<{ name: string; index: number }> = [];
  let catchAll = false;
  segs.forEach((seg, index) => {
    if (/^\[\[?\.\.\./.test(seg) || seg === '*' || /^:[^/]*[*+]$/.test(seg) || /^\{[^}]*\*\}$/.test(seg)) catchAll = true;
    else if (/^\[[^\]]+\]$/.test(seg)) params.push({ name: seg.slice(1, -1), index });
    else if (/^:\w+\??$/.test(seg)) params.push({ name: seg.slice(1).replace(/\?$/, ''), index });
    else if (/^\{\w+\}$/.test(seg)) params.push({ name: seg.slice(1, -1), index });
  });
  return { params, catchAll, segments: segs.length };
}

/**
 * 0.32.6. The real requests behind an HTTP route, so one record or one page that hurts the route can be found. On a
 * route with params (/products/[id], /orgs/:org/projects/:id) they are grouped by the value of each param: a whole path
 * is the wrong unit there, since a slow org is spread over all its projects' paths. On a catch-all, or a route with no
 * params, the path is the operation, so they are grouped by path. Null when there's nothing to split.
 */
function pathsOf(db: Db, w: Window, kind: string, name: string, service: string | undefined, limit: number) {
  const s = scope(w), st = scope(w, 't');
  const svc = service ? ' AND service = ?' : '', tsvc = service ? ' AND t.service = ?' : '';
  const op: Array<string | number> = [kind, name, ...(service ? [service] : [])];
  const rows = db.all<{ path: string | null; duration: number; failed: number }>(
    `SELECT path, duration, failed FROM traces INDEXED BY traces_window WHERE kind = ? AND name = ?${svc} AND ${s.sql}`, ...op, ...s.args);
  type Agg = { d: number[]; failed: number; time: number; db: number; dur: number; cn: number; ch: number; example: string };
  const byPath = new Map<string, Agg>();
  let calls = 0, time = 0, failed = 0;
  for (const r of rows) {
    if (!r.path) continue;
    let g = byPath.get(r.path);
    if (!g) { g = { d: [], failed: 0, time: 0, db: 0, dur: 0, cn: 0, ch: 0, example: r.path }; byPath.set(r.path, g); }
    g.d.push(r.duration); g.failed += r.failed ? 1 : 0; g.time += r.duration;
    calls++; time += r.duration; failed += r.failed ? 1 : 0;
  }
  if (byPath.size < 2) return null;
  // Time in the database, from the requests whose spans were kept.
  for (const r of db.all<{ path: string; db: number; dur: number }>(
    `SELECT t.path, COALESCE(SUM(CASE WHEN sp.kind IN ('db', 'orm') THEN sp.self END), 0) db, t.duration dur
     FROM traces t JOIN spans sp ON sp.trace_row = t.id WHERE t.kind = ? AND t.name = ?${tsvc} AND ${st.sql} AND t.sampled = 1 GROUP BY t.id`, ...op, ...st.args)) {
    const g = byPath.get(r.path); if (g) { g.db += r.db; g.dur += r.dur; }
  }
  // Next.js's page cache, where it was recorded (0.32.2).
  const cache = db.all<{ path: string; n: number; h: number }>(
    `SELECT t.path, COUNT(*) n, SUM(sp.cache_hit) h FROM traces t JOIN spans sp ON sp.trace_row = t.id
     WHERE t.kind = ? AND t.name = ?${tsvc} AND ${st.sql} AND sp.system = 'nextjs' AND sp.statement LIKE 'page %' AND sp.cache_hit IS NOT NULL GROUP BY t.path`, ...op, ...st.args);
  for (const c of cache) { const g = byPath.get(c.path); if (g) { g.cn += c.n; g.ch += c.h; } }

  // A value whose p95 rests on a handful of calls says little, so a route with params lists the values seen often
  // enough to judge, and the rest go in one row. A list of paths keeps the busiest ones.
  const judge = 20;
  const summarize = (groups: Map<string, Agg>, byValue: boolean) => {
    const list = [...groups.entries()].map(([value, g]) => {
      const d = Float64Array.from(g.d).sort() as unknown as number[];
      return {
        value, path: g.example, calls: g.d.length, failed: g.failed, failureRate: round((g.failed / g.d.length) * 100, 1), p95: round(percentile(d, 95)),
        timeShare: round((g.time / Math.max(time, 1e-9)) * 100, 1), callShare: round((g.d.length / Math.max(calls, 1)) * 100, 1),
        dbShare: g.dur > 0 ? Math.round((g.db / g.dur) * 100) : null,
        pageCache: g.cn ? Math.round((g.ch / g.cn) * 100) : null,
      };
    }).sort((a, b) => b.calls - a.calls || b.timeShare! - a.timeShare! || cmp(a.value, b.value));
    // A value that takes far more of the time or the failures than its share of the calls.
    const hot = list.filter((p) => p.calls >= 5).map((p) => ({ p, failShare: failed ? (p.failed / failed) * 100 : 0 }))
      .filter(({ p, failShare }) => (p.timeShare! >= 20 && p.timeShare! >= 3 * p.callShare!) || (failed >= 3 && failShare >= 50 && failShare >= 3 * p.callShare!))
      .sort((a, b) => b.p.timeShare! - a.p.timeShare!)[0];
    const often = byValue && limit < 500 ? list.filter((p) => p.calls >= judge) : list;
    // Too few values seen often enough: still show the busiest few, and the standout.
    const judged = often.length >= 3 && often.length < list.length;
    let top = (often.length >= 3 ? often : list.slice(0, 5)).slice(0, limit);
    if (hot && !top.includes(hot.p)) top = [hot.p, ...top];
    const rest = list.filter((p) => !top.includes(p));
    const restD = Float64Array.from(rest.flatMap((r) => groups.get(r.value)!.d)).sort() as unknown as number[];
    return {
      count: list.length, top, judged,
      other: rest.length ? { count: rest.length, calls: rest.reduce((t, r) => t + r.calls, 0), minCalls: Math.min(...rest.map((r) => r.calls)), maxCalls: Math.max(...rest.map((r) => r.calls)), p95: round(percentile(restD, 95)) } : null,
      standout: hot ? { value: hot.p.value, path: hot.p.path, callShare: hot.p.callShare, timeShare: hot.p.timeShare, failed: hot.p.failed, ofFailed: failed, p95: hot.p.p95 } : null,
    };
  };

  const shape = routeParams(name.slice(name.indexOf(' ') + 1));
  if (shape.params.length && !shape.catchAll) {
    const params = shape.params.map((p) => {
      const groups = new Map<string, Agg>();
      for (const [path, g] of byPath) {
        const segs = path.split('/').filter(Boolean);
        if (segs.length !== shape.segments) continue;
        let value = segs[p.index];
        try { value = decodeURIComponent(value); } catch { /* keep it as sent */ }
        let v = groups.get(value);
        if (!v) { v = { d: [], failed: 0, time: 0, db: 0, dur: 0, cn: 0, ch: 0, example: path }; groups.set(value, v); }
        for (const x of g.d) v.d.push(x);
        v.failed += g.failed; v.time += g.time; v.db += g.db; v.dur += g.dur; v.cn += g.cn; v.ch += g.ch;
        // A value's example is a path a search will find it by: with one param, its own path.
        if (shape.params.length > 1) v.example = value;
      }
      return { name: p.name, ...summarize(groups, true) };
    }).filter((p) => p.count >= 2);
    if (!params.length) return null;
    // The param that explains the most, if any stands out.
    const lead = [...params].sort((a, b) => (b.standout?.timeShare ?? -1) - (a.standout?.timeShare ?? -1))[0];
    return { by: 'param' as const, calls, pageCache: cache.length > 0, params, standout: lead.standout ? { param: lead.name, ...lead.standout } : null, count: params[0].count };
  }
  const paths = summarize(byPath, false);
  return { by: 'path' as const, calls, pageCache: cache.length > 0, params: [{ name: 'path', ...paths }], standout: paths.standout ? { param: null, ...paths.standout } : null, count: paths.count };
}

/**
 * 0.32.2. A Next.js page or route, inside: middleware, the render and the data it fetched (own time per execution),
 * how often Next.js's data cache and page cache (ISR) answered, and the page's background regenerations. Null for
 * anything @obzerver/next didn't record.
 */
function nextjsSummary(db: Db, w: Window, name: string, service: string | undefined, breakdown: Array<{ name: string; kind: string; self: number; traces: number }>, sampled: number) {
  const s = scope(w, '', 'spans');
  const svc = service ? ' AND service = ?' : '';
  const svcArgs = service ? [service] : [];
  const caches = db.all<{ page: number; n: number; h: number }>(
    `SELECT statement LIKE 'page %' page, COUNT(*) n, SUM(cache_hit) h FROM spans WHERE system = 'nextjs' AND operation = ? AND cache_hit IS NOT NULL AND ${s.sql}${svc} GROUP BY 1`,
    name, ...s.args, ...svcArgs);
  const render = breakdown.find((b) => b.name === 'render' && b.kind === 'function');
  if (!render && !caches.length) return null;
  const sum = (f: (b: { name: string; kind: string }) => boolean) => breakdown.filter(f).reduce((t, b) => t + b.self, 0);
  // Render and data per request that rendered: a page served from the page cache does neither, and averaging those in
  // would hide what a render costs. Middleware runs on every request.
  const renders = render ? Math.min(sampled, render.traces) : sampled;
  const of = (page: number) => { const c = caches.find((x) => x.page === page); return c ? { lookups: c.n, hits: c.h, hitRatio: round((c.h / c.n) * 100, 1) } : null; };
  const route = name.slice(name.indexOf(' ') + 1);
  const ts = scope(w);
  const regen = db.get<{ n: number; avg: number | null; failed: number | null }>(
    `SELECT COUNT(*) n, AVG(duration) avg, SUM(failed) failed FROM traces WHERE kind = 'job' AND name = ? AND ${ts.sql}${svc}`, `revalidate ${route}`, ...ts.args, ...svcArgs)!;
  return {
    // Own time per execution: middleware, rendering (without the data it waited on), and data (queries, fetches, cache reads).
    middleware: round(sum((b) => b.kind === 'middleware') / sampled),
    render: round(sum((b) => (b.name === 'render' || b.name === 'getServerSideProps' || b.name === 'getStaticProps') && b.kind === 'function') / renders),
    data: round(sum((b) => b.kind === 'db' || b.kind === 'orm' || b.kind === 'http') / renders),
    rendered: round((renders / sampled) * 100, 1),
    dataCache: of(0),
    pageCache: of(1),
    revalidations: regen.n ? { count: regen.n, avg: round(regen.avg ?? 0), failed: regen.failed ?? 0, job: `revalidate ${route}` } : null,
  };
}

// ------------------------------------------------------------------ executions & traces

function rowToExecution(r: Row): ExecutionRecord {
  const data = parse<{ tags?: Record<string, unknown>; capture?: Record<string, any>; request?: Record<string, any>; spansSkipped?: boolean; keptBy?: string; spans?: ExecSpan[]; graphql?: ExecutionRecord['graphql']; rpc?: ExecutionRecord['rpc'] }>(r.data, {});
  return {
    id: r.id, traceId: r.trace_id, spanId: r.span_id, parentSpanId: r.parent_span_id, service: r.service, version: r.version,
    instance: r.instance, kind: r.kind, name: r.name, method: r.method, route: r.route, path: r.path, status: r.status,
    duration: r.duration, ts: r.ts, userId: r.user_id, tenantId: r.tenant_id ?? null, failed: !!r.failed, errorClass: r.error_class, fingerprint: r.fingerprint,
    errorMessage: r.error_message, queue: r.queue, queueWait: r.queue_wait, attempt: r.attempt, sampled: !!r.sampled,
    tags: data.tags || null, capture: data.capture || null, request: data.request || null, spansSkipped: !!data.spansSkipped, keptBy: data.keptBy ?? null, spans: data.spans || [], graphql: data.graphql || null, rpc: data.rpc || null,
  };
}

/** Merge every service's part of a distributed trace into one waterfall relative to `base`. */
function mergeTrace(db: Db, base: ExecutionRecord) {
  const rows = db.all('SELECT * FROM traces WHERE trace_id = ? ORDER BY ts LIMIT 50', base.traceId);
  const spans: MergedSpan[] = [];
  for (const r of rows) {
    const ex = r.id === base.id ? base : rowToExecution(r);
    const offset = ex.ts - base.ts;
    const list: ExecSpan[] = ex.spans.length ? ex.spans : [{ id: ex.spanId, parentId: null, name: ex.name, kind: ex.kind === 'job' ? 'job' : 'request', start: 0, duration: ex.duration, self: ex.duration }];
    for (const s of list) {
      spans.push({
        ...s,
        start: s.start + offset,
        parentId: s.parentId || (ex.parentSpanId && rows.length > 1 ? ex.parentSpanId : null),
        service: ex.service,
        executionId: ex.id,
        root: !s.parentId,
        name: !s.parentId ? ex.name : s.name,
        error: !s.parentId && ex.failed ? (ex.errorMessage || `HTTP ${ex.status}`) : s.error,
      });
    }
  }
  const byId = new Map(spans.map((s) => [s.id, s]));
  for (const s of spans) if (s.parentId && !byId.has(s.parentId)) s.parentId = null;
  // A remote service's request is time the calling span spent waiting, not its own.
  for (const s of spans) {
    const p = s.parentId ? byId.get(s.parentId) : undefined;
    if (p && p.service !== s.service) p.self = Math.max(0, p.self - Math.min(s.duration, p.duration));
  }
  const t0 = minOf(spans.map((s) => s.start));
  for (const s of spans) s.start -= t0;
  return {
    spans,
    services: [...new Set(rows.map((r) => r.service as string))],
    executions: rows.map((r) => ({ id: r.id as number, service: r.service as string, name: r.name as string, ts: r.ts as number, duration: r.duration as number, status: r.status as number | null, failed: !!r.failed, ...(r.rpc_code != null ? { rpc: { code: r.rpc_code as number } } : {}) })),
  };
}

export function execution(db: Db, id: number | string) {
  const r = db.get('SELECT * FROM traces WHERE id = ?', Number(id));
  if (!r) return null;
  const ex = rowToExecution(r);
  const waterfall = mergeTrace(db, ex);
  const errors = db.all('SELECT * FROM errors WHERE trace_id = ? ORDER BY ts LIMIT 20', ex.traceId).map(errorRow);
  const logs = db.all('SELECT * FROM logs WHERE trace_id = ? ORDER BY ts, id LIMIT 500', ex.traceId).map(logRow);
  const baseWhere = 'kind = ? AND name = ? AND service = ? AND ts BETWEEN ? AND ?';
  const baseArgs = [ex.kind, ex.name, ex.service, ex.ts - 86400e3, ex.ts + 3600e3];
  const baseCols = readColumns(db, baseWhere, baseArgs);
  const base = baseCols.n ? groupAgg(baseCols, 1, allRows)[0] : undefined;
  let faster = 0;
  for (let i = 0; i < baseCols.n; i++) if (baseCols.d[i] < ex.duration) faster++;
  const rank = base ? round((faster / base.calls) * 100, 0) : null;
  const rt = ex.instance ? db.get('SELECT * FROM runtime WHERE instance = ? AND service = ? ORDER BY ABS(ts - ?) LIMIT 1', ex.instance, ex.service, ex.ts) : undefined;
  const rtBase = ex.instance ? db.get('SELECT AVG(cpu) cpu, AVG(el_p99) el, AVG(rss) rss FROM runtime WHERE instance = ? AND ts BETWEEN ? AND ?', ex.instance, ex.ts - 3600e3, ex.ts) : undefined;
  const usual = baseline(db, { series: 'op', kind: ex.kind, service: ex.service, name: ex.name }, ex.ts);
  const issue = db.get("SELECT id, title, status FROM issues WHERE (source_type = 'execution' AND source_ref = ?) OR (source_type = 'error' AND source_ref = ?) LIMIT 1", String(ex.id), ex.fingerprint || '-');
  return {
    execution: ex,
    waterfall,
    errors,
    logs,
    baseline: { samples: base?.calls ?? 0, avg: meanOf(base), p50: round(base?.p50), p95: round(base?.p95), slowerThanPct: rank },
    /** Normal for this route at this hour, learned from earlier weeks; `vsUsualP95` is duration ÷ usual p95. */
    usual: usual.basis ? { ...usual, vsUsualP95: usual.p95?.expected ? round(ex.duration / usual.p95.expected) : null } : null,
    host: rt ? {
      cpu: round(rt.cpu), elP99: round(rt.el_p99), rss: rt.rss as number, elu: round(rt.elu), ts: rt.ts as number,
      platform: rt.platform === 'dotnet' ? 'dotnet' : 'node', tpQueue: round(rt.tp_queue as number | null, 1), tpThreads: round(rt.tp_threads as number | null, 1),
      baseline: rtBase ? { cpu: round(rtBase.cpu), elP99: round(rtBase.el), rss: rtBase.rss as number } : null,
    } : null,
    issue: issue || null,
    worthInvestigating: ex.failed || (rank != null && rank >= 95 && (base?.calls ?? 0) >= 20) || errors.length > 0,
  };
}

export type ExecutionDetail = NonNullable<ReturnType<typeof execution>>;

export function traceById(db: Db, traceId: string) {
  const r = db.get<{ id: number }>('SELECT id FROM traces WHERE trace_id = ? ORDER BY ts LIMIT 1', traceId);
  return r ? execution(db, r.id) : null;
}

export function traces(db: Db, w: Window, { q, tokens, failed, minDuration, kind, limit = 100 }: TracesQuery = {}): Row[] {
  const s = scope(w, 't');
  let where = s.sql;
  const args: Array<string | number> = [...s.args];
  if (kind) { where += ' AND t.kind = ?'; args.push(kind); }
  if (failed === '1' || failed === true) where += ' AND t.failed = 1';
  if (minDuration) { where += ' AND t.duration >= ?'; args.push(Number(minDuration)); }
  if (tokens?.length) {
    where += ` AND (${tokens.map(() => '(t.name LIKE ? OR t.path LIKE ? OR t.error_message LIKE ?)').join(' OR ')})`;
    for (const tk of tokens) args.push(`%${tk}%`, `%${tk}%`, `%${tk}%`);
  } else if (q) {
    const term = String(q).trim();
    if (/^[0-9a-f]{32}$/i.test(term)) { where += ' AND t.trace_id = ?'; args.push(term.toLowerCase()); } else {
      where += ' AND (t.name LIKE ? OR t.path LIKE ? OR t.user_id = ? OR t.error_message LIKE ?)';
      args.push(`%${term}%`, `%${term}%`, term, `%${term}%`);
    }
  }
  return db.all(`SELECT t.id, t.trace_id, t.service, t.kind, t.name, t.status, t.duration, t.ts, t.failed, t.user_id, t.error_message, t.sampled, t.env,
    (SELECT COUNT(*) FROM traces t2 WHERE t2.trace_id = t.trace_id) parts
    FROM traces t WHERE ${where} ORDER BY t.ts DESC LIMIT ?`, ...args, Number(limit));
}

// ------------------------------------------------------------------ errors

function errorRow(e: Row): ErrorEvent {
  return {
    id: e.id, ts: e.ts, service: e.service, version: e.version, instance: e.instance, traceId: e.trace_id, fingerprint: e.fingerprint,
    class: e.class, message: e.message, stack: e.stack, frames: parse<StackFrame[]>(e.frames, []), handled: !!e.handled, httpStatus: e.http_status,
    operation: e.operation, kind: e.kind, userId: e.user_id, code: e.code,
  };
}

/** Status-code chips on the Errors page: exact codes, or a class such as 5xx. */
export const ERROR_CODE_CHIPS = ['400', '401', '403', '404', '409', '410', '422', '429', '5xx'] as const;

/** `codes=400,429,5xx` and a text search `q`, as SQL on the errors table (alias e). */
function errorFilters(codes?: string, q?: string): { sql: string; args: Array<string | number> } {
  const cond: string[] = [];
  const args: Array<string | number> = [];
  const parts = String(codes ?? '').split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
  if (parts.length) {
    const ors: string[] = [];
    const exact = parts.filter((c) => /^\d{3}$/.test(c)).map(Number);
    if (exact.length) { ors.push(`e.http_status IN (${exact.map(() => '?').join(', ')})`); args.push(...exact); }
    for (const c of parts) {
      const m = /^([1-5])xx$/.exec(c);
      if (m) { ors.push('e.http_status BETWEEN ? AND ?'); args.push(Number(m[1]) * 100, Number(m[1]) * 100 + 99); }
    }
    cond.push(ors.length ? `(${ors.join(' OR ')})` : '0');
  }
  const needle = String(q ?? '').trim();
  if (needle) {
    const like = `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    cond.push(`(e.class LIKE ? ESCAPE '\\' OR e.message LIKE ? ESCAPE '\\' OR e.operation LIKE ? ESCAPE '\\' OR e.service LIKE ? ESCAPE '\\' OR e.fingerprint = ?)`);
    args.push(like, like, like, like, needle);
  }
  return { sql: cond.length ? ` AND ${cond.join(' AND ')}` : '', args };
}

export interface ErrorGroupRow {
  /** HTTP statuses this group answered with in the window, most frequent first (empty for jobs and processes). */
  statuses: number[];
  fingerprint: string; class: string; message: string; operation: string | null; service: string; count: number; users: number; lastSeen: number;
  firstSeen: number; firstVersion: string | null; status: string; handled: boolean; total: number; isNew: boolean; spark: number[];
}

export function errorGroups(db: Db, w: Window, { handled = '0', status, codes, q }: { handled?: string; status?: string; codes?: string; q?: string } = {}): ErrorGroupRow[] {
  const s0 = scope(w, 'e');
  const f = errorFilters(codes, q);
  const s = { sql: s0.sql + f.sql, args: [...s0.args, ...f.args] };
  let cond = s.sql;
  if (handled === '0' || handled === '1') cond += ` AND e.handled = ${handled === '1' ? 1 : 0}`;
  const rows = db.all(`SELECT e.fingerprint, COUNT(*) n, COUNT(DISTINCT e.user_id) users, MAX(e.ts) last,
      MAX(e.message) message, MAX(e.class) class, MAX(e.operation) operation, MAX(e.service) service, MIN(e.handled) handled,
      g.first_seen, g.first_version, g.status, g.count total
    FROM errors e LEFT JOIN error_groups g ON g.fingerprint = e.fingerprint WHERE ${cond}
    GROUP BY e.fingerprint ORDER BY n DESC LIMIT 200`, ...s.args);
  const b = buckets(w, 24);
  const sparks = new Map<string, number[]>();
  for (const r of db.all<{ fingerprint: string; b: number; c: number }>(`SELECT fingerprint, ((ts - ?) / ?) b, COUNT(*) c FROM errors e WHERE ${cond} GROUP BY fingerprint, b`, b.start, b.size, ...s.args)) {
    if (!sparks.has(r.fingerprint)) sparks.set(r.fingerprint, new Array<number>(b.n).fill(0));
    const i = Math.floor(r.b);
    if (i >= 0 && i < b.n) sparks.get(r.fingerprint)![i] = r.c;
  }
  const statuses = new Map<string, number[]>();
  for (const r of db.all<{ fingerprint: string; st: number }>(`SELECT fingerprint, http_status st, COUNT(*) c FROM errors e WHERE ${cond} AND e.http_status IS NOT NULL GROUP BY fingerprint, st ORDER BY c DESC`, ...s.args)) {
    if (!statuses.has(r.fingerprint)) statuses.set(r.fingerprint, []);
    statuses.get(r.fingerprint)!.push(r.st);
  }
  return rows
    .filter((r) => !status || (r.status || 'open') === status)
    .map((r) => ({
      fingerprint: r.fingerprint, class: r.class, message: r.message, operation: r.operation, service: r.service, count: r.n,
      users: r.users, lastSeen: r.last, firstSeen: r.first_seen, firstVersion: r.first_version, status: r.status || 'open',
      handled: !!r.handled, total: r.total, isNew: r.first_seen >= w.from, spark: sparks.get(r.fingerprint) || [],
      statuses: statuses.get(r.fingerprint) || [],
    }));
}

/**
 * The chart above the error list: handled and unhandled errors per time bucket, their share of calls, the
 * change against the window before, and how many errors each status-code chip would match (ignoring the chips
 * themselves, so they keep their counts while you pick).
 */
export function errorsChart(db: Db, w: Window, { codes, q }: { codes?: string; q?: string } = {}) {
  const count = (win: Window, withCodes: boolean) => {
    const s = scope(win, 'e');
    const f = errorFilters(withCodes ? codes : undefined, q);
    return { sql: s.sql + f.sql, args: [...s.args, ...f.args] };
  };
  const cur = count(w, true);
  const b = buckets(w, 60);
  const points = Array.from({ length: b.n }, (_, i) => ({ t: b.start + i * b.size, unhandled: 0, handled: 0 }));
  for (const r of db.all<{ b: number; h: number; c: number }>(`SELECT ((e.ts - ?) / ?) b, e.handled h, COUNT(*) c FROM errors e WHERE ${cur.sql} GROUP BY b, h`, b.start, b.size, ...cur.args)) {
    const i = Math.floor(r.b);
    if (i >= 0 && i < b.n) points[i][r.h ? 'handled' : 'unhandled'] += r.c;
  }
  const totals = { unhandled: points.reduce((a, p) => a + p.unhandled, 0), handled: points.reduce((a, p) => a + p.handled, 0) };
  const calls = (win: Window) => { const s = scope(win); return db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces WHERE kind IN ('http', 'job') AND ${s.sql}`, ...s.args)!.n; };
  const n = calls(w);
  const rate = n ? ((totals.unhandled + totals.handled) / n) * 100 : null;
  const prevW: Window = { ...w, from: w.from - (w.to - w.from), to: w.from - 1 };
  const prev = count(prevW, true);
  const prevErrors = db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors e WHERE ${prev.sql}`, ...prev.args)!.n;
  const prevCalls = calls(prevW);
  const prevRate = prevCalls ? (prevErrors / prevCalls) * 100 : null;
  const change = rate != null && prevRate ? round(((rate - prevRate) / prevRate) * 100) : null;
  const all = count(w, false);
  const byStatus = new Map<number, number>();
  for (const r of db.all<{ st: number; c: number }>(`SELECT e.http_status st, COUNT(*) c FROM errors e WHERE ${all.sql} AND e.http_status IS NOT NULL GROUP BY st`, ...all.args)) byStatus.set(r.st, r.c);
  const chips = ERROR_CODE_CHIPS.map((code) => ({
    code,
    count: [...byStatus].filter(([st]) => (code.endsWith('xx') ? Math.floor(st / 100) === Number(code[0]) : st === Number(code))).reduce((a, [, c]) => a + c, 0),
  }));
  return { bucketMs: b.size, points, totals, calls: n, rate: rate == null ? null : round(rate, 2), prevRate: prevRate == null ? null : round(prevRate, 2), change, chips };
}

export function errorGroup(db: Db, w: Window, fp: string) {
  const g = db.get('SELECT * FROM error_groups WHERE fingerprint = ?', fp);
  if (!g) return null;
  const s = scope(w);
  const se = scope(w, 'e');
  const rows = db.all<TimedRow>(`SELECT ts, 1 failed, 0 duration, 500 status FROM errors WHERE fingerprint = ? AND ${s.sql}`, fp, ...s.args);
  const latest = db.get('SELECT * FROM errors WHERE fingerprint = ? ORDER BY ts DESC LIMIT 1', fp);
  const occurrences = db.all(`SELECT e.id, e.ts, e.service, e.version, e.instance, e.trace_id, e.user_id, e.operation, e.http_status, e.message,
      (SELECT t.id FROM traces t WHERE t.trace_id = e.trace_id ORDER BY t.ts LIMIT 1) execution_id
    FROM errors e WHERE fingerprint = ? AND ${se.sql} ORDER BY e.ts DESC LIMIT 50`, fp, ...se.args);
  const ser = series(rows, w);
  return {
    group: {
      fingerprint: g.fingerprint as string, class: g.class as string, message: g.message as string, service: g.service as string, operation: g.operation as string | null,
      firstSeen: g.first_seen as number, lastSeen: g.last_seen as number, count: g.count as number, firstVersion: g.first_version as string | null,
      status: g.status as string, handled: !!g.handled, resolvedAt: g.resolved_at as number | null,
    },
    windowCount: rows.length,
    series: { bucketMs: ser.bucketMs, points: ser.points.map((p) => ({ t: p.t, count: p.count })) },
    latest: latest ? errorRow(latest) : null,
    occurrences,
    versions: db.all('SELECT version, COUNT(*) n, MIN(ts) first, MAX(ts) last FROM errors WHERE fingerprint = ? GROUP BY version ORDER BY first', fp),
    operations: db.all(`SELECT operation, COUNT(*) n FROM errors WHERE fingerprint = ? AND ${s.sql} GROUP BY operation ORDER BY n DESC LIMIT 10`, fp, ...s.args),
    users: db.all(`SELECT user_id, COUNT(*) n FROM errors WHERE fingerprint = ? AND user_id IS NOT NULL AND ${s.sql} GROUP BY user_id ORDER BY n DESC LIMIT 20`, fp, ...s.args),
    issues: db.all("SELECT id, title, status, severity FROM issues WHERE source_type = 'error' AND source_ref = ?", fp),
  };
}

export function errorTrend(db: Db, w: Window, fp?: string) {
  const half = (w.from + w.to) / 2;
  const who = whoScope(w, 'errors');
  const cond = (fp ? 'fingerprint = ? AND ' : '') + (w.env ? 'env = ? AND ' : '') + (who ? `${who.sql} AND ` : '');
  const a = [...(fp ? [fp] : []), ...(w.env ? [w.env] : []), ...(who?.args ?? [])];
  const first = db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors WHERE ${cond}handled = 0 AND ts >= ? AND ts < ?`, ...a, w.from, half)!.n;
  const second = db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors WHERE ${cond}handled = 0 AND ts >= ? AND ts <= ?`, ...a, half, w.to)!.n;
  let direction: 'growing' | 'decaying' | 'flat' | 'none' = 'flat';
  if (second > first * 1.5 && second - first >= 3) direction = 'growing';
  else if (second < first * 0.5 && first - second >= 3) direction = 'decaying';
  if (first + second === 0) direction = 'none';
  return { firstHalf: first, secondHalf: second, direction };
}

// ------------------------------------------------------------------ logs

function logRow(l: Row): LogEntry {
  return { id: l.id, ts: l.ts, service: l.service, instance: l.instance, level: l.level, message: l.message, logger: l.logger, traceId: l.trace_id, spanId: l.span_id, attrs: parse<Record<string, unknown> | null>(l.attrs, null) };
}

type LevelBucket = { t: number; debug: number; info: number; warn: number; error: number };

export function logs(db: Db, w: Window, { level, q, tokens, traceId, before, limit = 200 }: LogsQuery = {}) {
  const s = scope(w, '', 'logs');
  let where = s.sql;
  const args: Array<string | number> = [...s.args];
  if (level) {
    const levels = String(level).split(',').filter(Boolean);
    where += ` AND level IN (${levels.map(() => '?').join(',')})`;
    args.push(...levels);
  }
  if (tokens?.length) { where += ` AND (${tokens.map(() => 'message LIKE ?').join(' OR ')})`; for (const tk of tokens) args.push(`%${tk}%`); }
  else if (q) { where += ' AND message LIKE ?'; args.push(`%${q}%`); }
  if (traceId) { where += ' AND trace_id = ?'; args.push(traceId); }
  if (before) { where += ' AND id < ?'; args.push(Number(before)); }
  const rows = db.all(`SELECT * FROM logs WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ?`, ...args, Math.min(1000, Number(limit)));
  const execMap = new Map<string, number>();
  const ids = [...new Set(rows.map((r) => r.trace_id as string | null).filter((x): x is string => !!x))];
  if (ids.length) {
    for (const r of db.all<{ trace_id: string; id: number }>(`SELECT trace_id, MIN(id) id FROM traces WHERE trace_id IN (${ids.map(() => '?').join(',')}) GROUP BY trace_id`, ...ids)) execMap.set(r.trace_id, r.id);
  }
  const b = buckets(w);
  const levelSeries: LevelBucket[] = Array.from({ length: b.n }, (_, i) => ({ t: b.start + i * b.size, debug: 0, info: 0, warn: 0, error: 0 }));
  for (const r of db.all<{ level: string; ts: number }>(`SELECT level, ts FROM logs WHERE ${s.sql}`, ...s.args)) {
    const i = b.index(r.ts);
    if (i < 0) continue;
    const k = r.level === 'fatal' ? 'error' : r.level === 'trace' ? 'debug' : r.level;
    if (k === 'debug' || k === 'info' || k === 'warn' || k === 'error') levelSeries[i][k]++;
  }
  return { logs: rows.map((r) => ({ ...logRow(r), executionId: execMap.get(r.trace_id) ?? null })), series: levelSeries };
}

// ------------------------------------------------------------------ functions, queries, outbound

export function functions(db: Db, w: Window) {
  const s = scope(w, '', 'spans');
  const rows = db.all<{ service: string; name: string; kind: string; calls: number; total: number; self: number; max: number; errors: number; traces: number }>(
    `SELECT service, name, kind, SUM(count) calls, SUM(duration) total, SUM(self) self, MAX(duration) max, SUM(error) errors, COUNT(DISTINCT trace_row) traces
    FROM spans WHERE kind IN ('function','handler','middleware','custom') AND ${s.sql} GROUP BY service, name, kind ORDER BY self DESC LIMIT 300`, ...s.args);
  const allSelf = db.get<{ v: number | null }>(`SELECT SUM(self) v FROM spans WHERE ${s.sql}`, ...s.args)!.v || 1;
  return rows.map((r) => ({
    service: r.service, name: r.name, kind: r.kind, calls: r.calls, errors: r.errors, total: round(r.total), self: round(r.self),
    avgTotal: round(r.total / r.calls), avgSelf: round(r.self / r.calls), max: round(r.max), share: round((r.self / allSelf) * 100, 1), traces: r.traces,
  }));
}

/**
 * A short, stable id for a query: its application, database system and normalized statement. Used in the URL of
 * the query's page. FNV-1a over the text, 52 bits, so it is the same on every server and in the in-browser demo.
 */
export function queryId(service: string, system: string | null, statement: string): string {
  const text = `${service}\u0000${system || ''}\u0000${statement}`;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return (h1 >>> 0).toString(36).padStart(7, '0') + ((h2 >>> 12) >>> 0).toString(36).padStart(4, '0');
}

/** A db or outbound span with the request or job it ran in. */
interface CallRow { service: string; name: string; count: number; duration: number; error: number; ts: number; trace_row: number; operation: string | null; tkind: string | null; tdur: number | null; tenant_id?: string | null; user_id?: string | null; status?: number | null; statement?: string | null; system?: string | null; host?: string | null; rows?: number | null; error_text?: string | null; rpc_code?: number | null }

/** Per-call durations (a collapsed span counts as `count` calls at its average), the chart's rows, and totals. */
function perCall(rows: CallRow[]) {
  const timed: TimedRow[] = [];
  const d: number[] = [];
  let calls = 0, failures = 0;
  const perTrace = new Map<number, number>();
  for (const r of rows) {
    const c = r.count || 1;
    const each = r.duration / c;
    calls += c;
    if (r.error) failures++;
    perTrace.set(r.trace_row, (perTrace.get(r.trace_row) || 0) + c);
    for (let i = 0; i < c; i++) { d.push(each); timed.push({ ts: r.ts, duration: each, failed: i === 0 && !!r.error }); }
  }
  d.sort(asc);
  return { timed, d, calls, failures, perList: [...perTrace.values()] };
}

function callStats(w: Window, p: ReturnType<typeof perCall>) {
  const { d, calls, failures, perList } = p;
  return {
    calls, failures, failureRate: calls ? round((failures / calls) * 100, 2) : 0, avg: round(avg(d)), p50: round(percentile(d, 50)),
    p95: round(percentile(d, 95)), p99: round(percentile(d, 99)), max: round(d.length ? d[d.length - 1] : null), total: round0(sum(d), 0),
    executions: perList.length, perExecution: perList.length ? round(calls / perList.length, 1) : 0, maxPerExecution: maxOf(perList),
    rpm: round(calls / Math.max(1, (w.to - w.from) / 60000)),
  };
}

/** The requests and jobs these calls ran in: calls, per execution, latency, failures, and the share of their time. */
function callersOf(rows: CallRow[], service: string, totalCalls: number) {
  interface Caller { kind: string; name: string; calls: number; traces: Map<number, { calls: number; dur: number | null }>; d: number[]; failures: number }
  const callers = new Map<string, Caller>();
  for (const r of rows) {
    const kind = r.tkind || 'http';
    const name = r.operation || '(unknown)';
    const k = `${kind}\u0000${name}`;
    let c = callers.get(k);
    if (!c) callers.set(k, c = { kind, name, calls: 0, traces: new Map(), d: [], failures: 0 });
    const n = r.count || 1;
    c.calls += n;
    if (r.error) c.failures++;
    for (let i = 0; i < n; i++) c.d.push(r.duration / n);
    const t = c.traces.get(r.trace_row) || { calls: 0, dur: r.tdur };
    t.calls += n;
    c.traces.set(r.trace_row, t);
  }
  return [...callers.values()].map((c) => {
    c.d.sort(asc);
    const qTime = sum(c.d);
    const ts = [...c.traces.values()];
    const traceTime = ts.reduce((n, t) => n + (t.dur || 0), 0);
    return {
      kind: c.kind, name: c.name, service, calls: c.calls, failures: c.failures, executions: ts.length,
      perExecution: round(c.calls / ts.length, 1), maxPerExecution: maxOf(ts.map((t) => t.calls)),
      avg: round(avg(c.d)), p95: round(percentile(c.d, 95)), total: round0(qTime, 0),
      // The share of those executions' own time spent here (can pass 100% when calls run in parallel).
      share: traceTime > 0 ? round((qTime / traceTime) * 100, 1) : null,
      callShare: totalCalls ? round((c.calls / totalCalls) * 100, 1) : 0,
    };
  }).sort((a, b) => b.total - a.total);
}

/** The slowest calls, each with the request or job it ran in, to open its trace. */
function slowestOf(rows: CallRow[], detail?: (r: CallRow) => string | null, n = 10) {
  return rows.map((r) => ({ r, each: r.duration / (r.count || 1) }))
    .sort((a, b) => b.each - a.each || b.r.ts - a.r.ts).slice(0, n)
    .map(({ r, each }) => ({
      execution: r.trace_row, ts: r.ts, kind: r.tkind || 'http', caller: r.operation || '(unknown)', duration: round(each), count: r.count || 1,
      failed: !!r.error, status: r.status ?? null, rpcCode: r.rpc_code ?? null, rows: r.rows ?? null, executionDuration: round(r.tdur), detail: detail ? detail(r) : null,
    }));
}

const ERROR_KINDS: Array<[string, RegExp]> = [
  ['deadlock', /deadlock/i],
  ['lock wait', /lock wait|could not obtain lock|lock_timeout|lock timeout|lock request time ?out|database is locked|SQLITE_BUSY/i],
  ['timeout', /time(?:d)?\s?out|ETIMEDOUT|statement timeout|canceling statement|DEADLINE_EXCEEDED|MaxTimeMSExpired|exceeded time limit/i],
  ['unique', /unique|duplicate (?:key|entry)|ER_DUP_ENTRY|E11000|violation of primary key/i],
  ['foreign key', /foreign key/i],
  ['not null', /not-null|null value in column|cannot be null|cannot insert the value null|NOT NULL constraint|null constraint violation|^P2011\b/i],
  ['not found', /^P20(?:01|15|25)\b|No record was found|records? (?:that were )?required but not found/i],
  ['connection', /ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|connection (?:terminated|refused|reset|closed)|too many (?:clients|connections)|socket hang up|getaddrinfo|network-related|instance-specific error|transport-level error|^P10(?:01|02|17)\b|can't reach database server/i],
  ['syntax', /syntax error|ER_PARSE_ERROR|no such (?:table|column)/i],
  ['permission', /permission denied|access denied|not authorized|NOAUTH|WRONGPASS|login failed|cannot open (?:the )?database|^P1000\b|authentication failed against/i],
  ['server error', /^HTTP 5\d\d$|^gRPC (UNAVAILABLE|INTERNAL|UNKNOWN|DATA_LOSS|UNIMPLEMENTED)\b/],
];
/** What kind of failure a message describes: deadlock, timeout, unique violation, connection… */
export function errorKind(message: string): string {
  return ERROR_KINDS.find(([, re]) => re.test(message))?.[0] ?? 'other';
}
/** A message with its values taken out, so the same failure groups together: ids, quoted values, addresses. */
export function errorShape(message: string): string {
  return message
    .replace(/\(([^()]*)\)=\(([^()]*)\)/g, '($1)=(?)')
    .replace(/dup key: \{[^}]*\}/g, 'dup key: { ? }')
    .replace(/(?<!key )'[^']*'/gi, "'?'")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}
/** Failed calls grouped by message shape: kind, count, when last seen, and the latest execution to open. */
function callErrorGroups(rows: CallRow[]) {
  const by = new Map<string, { kind: string; message: string; count: number; last: number; execution: number }>();
  for (const r of rows) {
    if (!r.error) continue;
    const text = r.error_text || (r.status != null ? `HTTP ${r.status}` : 'error');
    const shape = errorShape(text);
    const g = by.get(shape);
    if (!g) by.set(shape, { kind: errorKind(text), message: shape, count: 1, last: r.ts, execution: r.trace_row });
    else { g.count++; if (r.ts >= g.last) { g.last = r.ts; g.execution = r.trace_row; } }
  }
  return [...by.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, 20);
}
/** Rows returned or changed per call, over the calls whose driver reported it. */
function rowStats(rows: CallRow[]) {
  const n = rows.filter((r) => r.rows != null && (r.count || 1) === 1).map((r) => r.rows as number).sort(asc);
  return n.length ? { avg: round(avg(n), 1), p95: percentile(n, 95), max: n[n.length - 1], reported: n.length } : null;
}

/**
 * One query's page: its numbers over the window, latency and calls over time, the requests and jobs that run it,
 * and its slowest calls (from the spans kept for sampled, slow and failed executions, like the Queries list).
 */
/** The SQL a Prisma call runs, each statement with its calls per Prisma call and its share of the time. */
function sqlOfOrm(db: Db, w: Window, service: string, op: string) {
  const s = scope(w, '', 'spans');
  const rows = db.all<{ system: string | null; statement: string | null; name: string; n: number; t: number; e: number; per: number }>(
    `SELECT system, statement, name, SUM(MAX(count, 1)) n, SUM(duration) t, SUM(error) e, COUNT(DISTINCT trace_row) per FROM spans
     WHERE kind = 'db' AND via = ? AND service = ? AND ${s.sql} GROUP BY system, statement, name ORDER BY t DESC LIMIT 30`, op, service, ...s.args);
  const total = rows.reduce((n, r) => n + r.t, 0) || 1;
  return rows.map((r) => ({
    id: queryId(service, r.system, r.statement || r.name), name: r.name, statement: r.statement || r.name, system: r.system,
    calls: r.n, avg: round(r.t / Math.max(r.n, 1)), total: round0(r.t, 0), share: round((r.t / total) * 100, 1), errors: r.e,
  }));
}

export function queryDetail(db: Db, w: Window, id: string) {
  const s = scope(w, 's', 'spans');
  const keys = db.all<{ service: string; system: string | null; statement: string | null; name: string; kind: string; orm: string | null }>(
    `SELECT DISTINCT s.service, s.system, s.statement, s.name, s.kind, s.orm FROM spans s WHERE s.kind IN ('db', 'orm') AND ${s.sql}`, ...s.args);
  const key = keys.find((k) => queryId(k.service, k.system, k.statement || k.name) === id);
  if (!key) return { found: false as const, id };
  const rows = db.all<CallRow>(
    `SELECT s.service, s.name, s.count, s.duration, s.error, s.error_text, s.rows, s.ts, s.trace_row, s.operation, t.kind tkind, t.duration tdur, t.tenant_id, t.user_id
     FROM spans s LEFT JOIN traces t ON t.id = s.trace_row
     WHERE s.kind = ? AND ${s.sql} AND s.service = ? AND COALESCE(s.system, '') = ? AND ${key.statement === null ? 's.statement IS NULL AND s.name = ?' : 's.statement = ?'}`,
    key.kind, ...s.args, key.service, key.system || '', key.statement ?? key.name);
  const p = perCall(rows);
  return {
    found: true as const, id, service: key.service, system: key.system, kind: key.kind, orm: key.orm, name: key.name, statement: key.statement || key.name,
    sql: key.kind === 'orm' ? sqlOfOrm(db, w, key.service, key.statement || key.name) : undefined,
    stats: callStats(w, p),
    nPlusOne: maxOf(p.perList) >= 10,
    series: series(p.timed, w),
    callers: callersOf(rows, key.service, p.calls),
    who: whoCalled(rows.map((r) => ({ tenant_id: r.tenant_id ?? null, user_id: r.user_id ?? null, duration: r.duration, failed: r.error ? 1 : 0, count: r.count }))),
    slowest: slowestOf(rows),
    rows: rowStats(rows),
    errors: callErrorGroups(rows),
  };
}

// ------------------------------------------------------------------ outbound HTTP

/** A short, stable id for an outbound host as called from one application. */
export const outboundId = (service: string, host: string): string => queryId(service, 'http', host);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A path segment that names one thing (an id, a UUID, a hash, a token) rather than a kind of thing. */
function isIdSegment(seg: string): boolean {
  if (!seg) return false;
  if (/^\d+$/.test(seg) || UUID.test(seg) || /^[0-9a-f]{16,}$/i.test(seg)) return true;
  // Prefixed ids such as pi_3NxA9bC2eZvKYlo2, cus_Q1w2e3r4t5: letters and digits, 12 or more characters.
  return seg.length >= 12 && /^[A-Za-z0-9_.~-]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg);
}

/** The endpoint a URL calls, with ids replaced: https://api.x.com/v1/orders/42/items → /v1/orders/:id/items. */
export function endpointTemplate(url: string | null): string {
  if (!url) return '/';
  let path = url.replace(/^[a-z]+:\/\/[^/]+/i, '');
  path = path.split(/[?#]/)[0] || '/';
  return path.split('/').map((seg) => (isIdSegment(seg) ? ':id' : seg)).join('/') || '/';
}
const methodOf = (name: string): string => /^([A-Z]+)\s/.exec(name)?.[1] ?? 'GET';

/** Calls per status class; a failure with no status is a network error (timeout, refused, DNS). */
function statusCounts(rows: CallRow[]) {
  const by: Record<string, number> = {};
  let s2xx = 0, s3xx = 0, s4xx = 0, s5xx = 0, rateLimited = 0, network = 0, unknown = 0;
  for (const r of rows) {
    const n = r.count || 1;
    const st = r.status ?? null;
    if (st == null) { if (r.error) network += n; else unknown += n; continue; }
    by[st] = (by[st] || 0) + n;
    if (st >= 500) s5xx += n; else if (st >= 400) s4xx += n; else if (st >= 300) s3xx += n; else s2xx += n;
    if (st === 429) rateLimited += n;
  }
  return { byStatus: by, s2xx, s3xx, s4xx, s5xx, rateLimited, network, unknown };
}

/** One outbound host as called from one application: numbers, chart, status codes, endpoints, callers, slowest calls. */
export function outboundDetail(db: Db, w: Window, id: string) {
  const s = scope(w, 's', 'spans');
  const keys = db.all<{ service: string; host: string | null; name: string }>(
    `SELECT DISTINCT s.service, s.host, CASE WHEN s.host IS NULL THEN s.name END name FROM spans s WHERE s.kind = 'http' AND ${s.sql}`, ...s.args);
  const key = keys.find((k) => outboundId(k.service, k.host || k.name) === id);
  if (!key) return { found: false as const, id };
  const host = key.host || key.name;
  const rows = db.all<CallRow>(
    `SELECT s.service, s.name, s.statement, s.count, s.duration, s.error, s.error_text, s.ts, s.trace_row, s.operation, s.status, s.rpc_code, t.kind tkind, t.duration tdur, t.tenant_id, t.user_id
     FROM spans s LEFT JOIN traces t ON t.id = s.trace_row
     WHERE s.kind = 'http' AND ${s.sql} AND s.service = ? AND ${key.host ? 's.host = ?' : 's.host IS NULL AND s.name = ?'}`,
    ...s.args, key.service, host);
  const p = perCall(rows);
  const endpointOf = (r: CallRow) => `${methodOf(r.name)} ${endpointTemplate(r.statement ?? null)}`;
  const endpoints = [...group(rows, endpointOf).entries()].map(([ep, g]) => {
    const q = perCall(g);
    const sc = statusCounts(g);
    const [method, ...path] = ep.split(' ');
    return { method, path: path.join(' '), calls: q.calls, failures: q.failures, s4xx: sc.s4xx, s5xx: sc.s5xx, network: sc.network,
      avg: round(avg(q.d)), p95: round(percentile(q.d, 95)), total: round0(sum(q.d), 0) };
  }).sort((a, b) => b.total - a.total).slice(0, 100);
  return {
    found: true as const, id, service: key.service, host,
    stats: callStats(w, p),
    statuses: statusCounts(rows),
    rpcCodes: rows.some((r) => r.name.startsWith('GRPC ')) ? rpcCodeCounts(db, `kind = 'http' AND ${scope(w, '', 'spans').sql} AND service = ? AND ${key.host ? 'host = ?' : 'host IS NULL AND name = ?'}`, [...scope(w).args, key.service, host], 'spans') : null,
    series: series(p.timed, w),
    endpoints,
    callers: callersOf(rows, key.service, p.calls),
    who: whoCalled(rows.map((r) => ({ tenant_id: r.tenant_id ?? null, user_id: r.user_id ?? null, duration: r.duration, failed: r.error ? 1 : 0, count: r.count }))),
    slowest: slowestOf(rows, endpointOf),
    errors: callErrorGroups(rows),
  };
}

/** Links from a route's "where the time goes": each database or outbound span name to its query or host page. */
function breakdownLinks(db: Db, w: Window, operation: string, service?: string): Map<string, { to: 'query' | 'outbound'; id: string }> {
  const s = scope(w, '', 'spans');
  const extra = service ? ' AND service = ?' : '';
  const out = new Map<string, { to: 'query' | 'outbound'; id: string; t: number }>();
  const keep = (k: string, v: { to: 'query' | 'outbound'; id: string; t: number }) => { const x = out.get(k); if (!x || v.t > x.t) out.set(k, v); };
  for (const r of db.all<{ service: string; system: string | null; statement: string | null; name: string; kind: string; t: number }>(
    `SELECT service, system, statement, name, kind, SUM(duration) t FROM spans WHERE kind IN ('db', 'orm') AND operation = ? AND ${s.sql}${extra} GROUP BY service, system, statement, name, kind`,
    operation, ...s.args, ...(service ? [service] : []))) keep(`${r.name}\u0000${r.kind}`, { to: 'query', id: queryId(r.service, r.system, r.statement || r.name), t: r.t });
  for (const r of db.all<{ service: string; host: string | null; name: string; t: number }>(
    `SELECT service, host, name, SUM(duration) t FROM spans WHERE kind = 'http' AND operation = ? AND ${s.sql}${extra} GROUP BY service, host, name`,
    operation, ...s.args, ...(service ? [service] : []))) keep(`${r.name}\u0000http`, { to: 'outbound', id: outboundId(r.service, r.host || r.name), t: r.t });
  return new Map([...out].map(([k, v]) => [k, { to: v.to, id: v.id }]));
}

export function queries(db: Db, w: Window) {
  const s = scope(w, '', 'spans');
  // Prisma calls ("orm" spans) are queries of their own; the SQL a Prisma call ran is listed on its page, not here again.
  const rows = db.all<{ service: string; system: string; name: string; statement: string | null; count: number; duration: number; trace_row: number; error: number; orm: string | null; kind: string; cache_hit: number | null }>(
    `SELECT service, system, name, statement, count, duration, trace_row, error, orm, kind, cache_hit FROM spans WHERE ((kind = 'db' AND via IS NULL) OR kind = 'orm') AND ${s.sql}`, ...s.args);
  return [...group(rows, (r) => `${r.kind}\u0000${r.service}\u0000${r.system}\u0000${r.statement || r.name}`).values()].map((g) => {
    const per = new Map<number, number>();
    let calls = 0, errors = 0, hits = 0, lookups = 0;
    const d: number[] = [];
    for (const r of g) {
      const c = r.count || 1;
      calls += c;
      if (r.error) errors++;
      if (r.cache_hit != null) { lookups++; hits += r.cache_hit; }
      d.push(r.duration / c);
      per.set(r.trace_row, (per.get(r.trace_row) || 0) + c);
    }
    d.sort(asc);
    const perList = [...per.values()];
    const first = g[0];
    return {
      id: queryId(first.service, first.system, first.statement || first.name),
      service: first.service, system: first.system, orm: g.find((r) => r.orm)?.orm ?? null, kind: first.kind, name: first.name, statement: first.statement || first.name, calls, avg: round(avg(d)), p95: round(percentile(d, 95)),
      total: round0(sum(d) * (calls / d.length), 0), traces: perList.length, perRequest: round(avg(perList), 1), maxPerRequest: maxOf(perList),
      nPlusOne: maxOf(perList) >= 10, errors, failureRate: calls ? round((errors / calls) * 100, 2) : 0,
      // 0.25.3: cache reads that found their key, of those that said (null: not a cache read).
      hitRatio: lookups ? round((hits / lookups) * 100, 1) : null, lookups,
    };
  }).sort((a, b) => b.total - a.total).slice(0, 200);
}

/**
 * Connection pools: how long calls waited for a free database connection (the SDK records a wait of 1 ms or
 * more). Per pool: waits, p95 and worst wait, the longest queue and the pool's size seen, the share of
 * requests and jobs that waited, and the routes that waited most.
 */
export function pools(db: Db, w: Window) {
  const s = scope(w, 's', 'spans');
  const rows = db.all<{ service: string; name: string; system: string | null; duration: number; error: number; waiting: number | null; size: number | null; trace_row: number; operation: string | null; okind: string | null }>(
    `SELECT s.service, s.name, s.system, s.duration, s.error, s.pool_waiting waiting, s.pool_size size, s.trace_row, s.operation,
       (SELECT t.kind FROM traces t WHERE t.id = s.trace_row) okind FROM spans s WHERE s.kind = 'pool' AND ${s.sql}`, ...s.args);
  if (!rows.length) return [];
  const t = scope(w);
  const execs = new Map(db.all<{ service: string; n: number }>(`SELECT service, COUNT(*) n FROM traces WHERE kind IN ('http', 'job') AND ${t.sql} GROUP BY service`, ...t.args).map((r) => [r.service, r.n]));
  return [...group(rows, (r) => `${r.service}\u0000${r.name}`).values()].map((g) => {
    const d = g.map((r) => r.duration).sort(asc);
    const traces = new Set(g.map((r) => r.trace_row));
    const byOp = new Map<string, { waits: number; total: number; kind: string }>();
    for (const r of g) {
      if (!r.operation) continue;
      const o = byOp.get(r.operation) ?? { waits: 0, total: 0, kind: r.okind === 'job' ? 'job' : 'http' };
      o.waits++; o.total += r.duration;
      byOp.set(r.operation, o);
    }
    const queued = g.map((r) => r.waiting).filter((v): v is number => v != null);
    const sizes = g.map((r) => r.size).filter((v): v is number => v != null);
    const n = execs.get(g[0].service) || 0;
    return {
      service: g[0].service, name: g[0].name, system: g[0].system, waits: g.length, failures: g.filter((r) => r.error).length,
      p95: round(percentile(d, 95)), max: round(d[d.length - 1]), total: round0(sum(d), 0),
      maxQueued: queued.length ? maxOf(queued) : null, size: sizes.length ? maxOf(sizes) : null,
      executions: traces.size, share: n ? round((traces.size / n) * 100, 1) : null,
      operations: [...byOp].map(([name, o]) => ({ name, kind: o.kind, waits: o.waits, total: round0(o.total, 0) })).sort((a, b) => b.total - a.total).slice(0, 5),
    };
  }).sort((a, b) => b.total - a.total);
}

export function outbound(db: Db, w: Window) {
  const s = scope(w, '', 'spans');
  const rows = db.all<CallRow>(`SELECT service, host, name, count, duration, error, status, ts, trace_row FROM spans WHERE kind = 'http' AND ${s.sql}`, ...s.args);
  return [...group(rows, (r) => `${r.service}\u0000${r.host || r.name}`).values()].map((g) => {
    const p = perCall(g);
    const sc = statusCounts(g);
    const host = g[0].host || g[0].name;
    return { id: outboundId(g[0].service, host), service: g[0].service, host, calls: p.calls, errors: p.failures, s4xx: sc.s4xx, s5xx: sc.s5xx, rateLimited: sc.rateLimited,
      network: sc.network, avg: round(avg(p.d)), p95: round(percentile(p.d, 95)), total: round0(sum(p.d), 0) };
  }).sort((a, b) => b.calls - a.calls);
}

// ------------------------------------------------------------------ users

/** The email domain of a user id, the tenant's fallback when the app sets none. */
const domainOf = (u: string | null): string | null => (u && u.includes('@') ? u.slice(u.lastIndexOf('@') + 1).toLowerCase() : null);

/**
 * Users in the window, busiest first. Each has its tenant: the one the app set (`getTenantId`, `setTenant`,
 * the OTLP `tenant.id` attribute), or else the email domain, marked `guessed`. With `groupBy: 'tenant'`,
 * the same numbers per tenant ('customer' is the name before 0.18).
 */
export function users(db: Db, w: Window, { groupBy }: { groupBy?: string } = {}): Row[] {
  const s = scope(w);
  if (groupBy === 'tenant' || groupBy === 'customer') {
    // Requests with a tenant count for it, with or without a user; the rest go to the user's email domain.
    const rows = db.all<{ tenant: string | null; guessed: number; users: number; calls: number; failed: number; last: number }>(
      `SELECT COALESCE(tenant_id, CASE WHEN instr(user_id, '@') > 0 THEN lower(substr(user_id, instr(user_id, '@') + 1)) END) tenant,
        tenant_id IS NULL guessed, COUNT(DISTINCT user_id) users, COUNT(*) calls, SUM(failed) failed, MAX(ts) last
      FROM traces INDEXED BY traces_window WHERE kind IN ('http', 'job') AND (user_id IS NOT NULL OR tenant_id IS NOT NULL) AND ${s.sql}
      GROUP BY 1, 2 ORDER BY calls DESC LIMIT 500`, ...s.args);
    return rows.map((r) => ({ tenant: r.tenant ?? '(no tenant)', guessed: !!r.guessed, users: r.users, calls: r.calls, failed: r.failed, lastSeen: r.last, failureRate: round((r.failed / r.calls) * 100) }));
  }
  return db.all<{ user_id: string; calls: number; failed: number; avg: number; last: number; first: number; ops: number; tenant: string | null; tenants: number }>(
    `SELECT user_id, COUNT(*) calls, SUM(failed) failed, AVG(duration) avg, MAX(ts) last, MIN(ts) first, COUNT(DISTINCT name) ops,
      MAX(tenant_id) tenant, COUNT(DISTINCT tenant_id) tenants
    FROM traces WHERE user_id IS NOT NULL AND ${s.sql} GROUP BY user_id ORDER BY calls DESC LIMIT 500`, ...s.args)
    .map((r) => ({
      userId: r.user_id, calls: r.calls, failed: r.failed, failureRate: round((r.failed / r.calls) * 100), avg: round(r.avg), lastSeen: r.last, firstSeen: r.first, operations: r.ops,
      tenant: r.tenant ?? domainOf(r.user_id), tenantGuessed: !r.tenant && !!domainOf(r.user_id), tenants: r.tenants,
    }));
}

/** A user's tenants in the window, busiest first; the email domain (guessed) when the app set none. */
function tenantsOf(db: Db, w: Window, id: string): { tenants: string[]; tenantGuessed: boolean } {
  const s = scope(w);
  const set = db.all<{ t: string }>(`SELECT tenant_id t FROM traces WHERE user_id = ? AND tenant_id IS NOT NULL AND ${s.sql} GROUP BY tenant_id ORDER BY COUNT(*) DESC`, id, ...s.args).map((r) => r.t);
  if (set.length) return { tenants: set, tenantGuessed: false };
  const d = domainOf(id);
  return { tenants: d ? [d] : [], tenantGuessed: !!d };
}

/** The tenants behind a set of errors: the ones the app set, else the users' email domains (`guessed`). */
export function tenantsOfErrors(rows: Array<{ user_id: string | null; tenant_id: string | null }>): Array<{ name: string; guessed: boolean }> {
  const out = new Map<string, { name: string; guessed: boolean }>();
  for (const r of rows) {
    const name = r.tenant_id ?? domainOf(r.user_id);
    if (!name) continue;
    const guessed = r.tenant_id == null;
    out.set(`${guessed ? 1 : 0}|${name}`, { name, guessed });
  }
  return [...out.values()];
}

/** One caller's numbers in "Who called": calls, failures and p95, and its share of all calls. */
interface Caller { id: string; guessed?: boolean; calls: number; failed: number; failureRate: number; p95: number | null; share: number }

/**
 * Who called something: its tenants (the one the app set, or the user's email domain, marked `guessed`) and its users,
 * busiest first. `rows` are the calls with the request's tenant and user; a collapsed span counts as `count` calls.
 */
function whoCalled(rows: Array<{ tenant_id: string | null; user_id: string | null; duration: number; failed: number; count?: number }>, top = 15) {
  type G = { calls: number; failed: number; d: number[]; guessed?: boolean };
  const tenants = new Map<string, G>(), users = new Map<string, G>();
  let total = 0, anonymous = 0;
  const add = (m: Map<string, G>, k: string, n: number, f: number, d: number, guessed?: boolean) => {
    let g = m.get(k);
    if (!g) { g = { calls: 0, failed: 0, d: [], guessed }; m.set(k, g); }
    g.calls += n; g.failed += f; g.d.push(d);
  };
  for (const r of rows) {
    const n = Math.max(1, r.count ?? 1), f = r.failed ? n : 0, d = r.duration / n;
    total += n;
    const tenant = r.tenant_id ?? domainOf(r.user_id);
    if (tenant) add(tenants, `${r.tenant_id == null ? 1 : 0}|${tenant}`, n, f, d, r.tenant_id == null);
    if (r.user_id) add(users, r.user_id, n, f, d); else anonymous += n;
  }
  const list = (m: Map<string, G>): Caller[] => [...m.entries()].map(([k, g]) => {
    const d = Float64Array.from(g.d).sort();
    return { id: g.guessed === undefined ? k : k.slice(2), ...(g.guessed ? { guessed: true } : {}), calls: g.calls, failed: g.failed,
      failureRate: round0((g.failed / g.calls) * 100), p95: round(percentile(d as unknown as number[], 95)), share: round((g.calls / Math.max(total, 1)) * 100, 1)! };
  }).sort((a, b) => b.calls - a.calls || cmp(a.id, b.id));
  const t = list(tenants), u = list(users);
  return { tenants: t.slice(0, top), users: u.slice(0, top), tenantCount: t.length, userCount: u.length, anonymous, total };
}

/** Which requests are a tenant's: the ones the app tagged with it, or (`guessed`) untagged ones whose user has that email domain. */
export function tenantWhere(id: string, guessed: boolean): { sql: string; args: string[] } {
  return guessed
    ? { sql: "tenant_id IS NULL AND user_id LIKE ? ESCAPE '\\'", args: [`%@${id.replace(/[\\%_]/g, (c) => `\\${c}`)}`] }
    : { sql: 'tenant_id = ?', args: [id] };
}

// 0.28.1: one tenant's page (tenant()) is part of Obzerver Plus (its tenants feature).

// ------------------------------------------------------------------ rate limiting (the app's own 429s)

export type RateLimitVerdict = 'abuse' | 'too_tight' | 'mixed' | 'anonymous' | 'none';

/**
 * The app's own 429 (rate-limited) answers, in the window and scope (a route, a tenant or a user can narrow
 * it): how many and what share, over time, which routes, and who was limited, with a verdict: a few heavy
 * callers (abuse, a bot or a retry loop: the limit is working) or many light ones (the limit may be too tight).
 */
export function rateLimited(db: Db, w: Window, { name, service }: { name?: string; service?: string } = {}) {
  const s = scope(w);
  const cond: string[] = ["kind = 'http'", s.sql];
  const args: Array<string | number> = [...s.args];
  if (name) { cond.push('name = ?'); args.push(name); }
  if (service) { cond.push('service = ?'); args.push(service); }
  const where = cond.join(' AND ');
  const calls = db.get<{ n: number; u: number }>(`SELECT COUNT(*) n, COUNT(DISTINCT user_id) u FROM traces WHERE ${where}`, ...args)!;
  const rows = db.all<{ ts: number; user_id: string | null; tenant_id: string | null; name: string; service: string }>(
    `SELECT ts, user_id, tenant_id, name, service FROM traces WHERE ${where} AND status = 429`, ...args);
  const b = buckets(w);
  const points = Array.from({ length: b.n }, (_, i) => ({ t: b.start + i * b.size, limited: 0 }));
  for (const r of rows) { const k = b.index(r.ts); if (k >= 0) points[k].limited++; }
  const count = <K extends string>(key: (r: typeof rows[number]) => K | null) => {
    const m = new Map<K, number>();
    for (const r of rows) { const k = key(r); if (k != null) m.set(k, (m.get(k) || 0) + 1); }
    return [...m].sort((a, c) => c[1] - a[1] || cmp(a[0], c[0]));
  };
  const users = count((r) => r.user_id);
  const tenantOf = (r: typeof rows[number]) => r.tenant_id ?? domainOf(r.user_id);
  const tenants = count(tenantOf);
  const routes = count((r) => `${r.service}\u0001${r.name}`);
  const identified = sum(users.map((u) => u[1]));
  const top3 = sum(users.slice(0, 3).map((u) => u[1]));
  const verdict: RateLimitVerdict = !rows.length ? 'none'
    : identified < Math.max(5, rows.length * 0.3) ? 'anonymous'
      : users.length <= 5 && top3 / identified >= 0.7 ? 'abuse'
        : users.length >= 10 && users[0][1] / identified < 0.2 ? 'too_tight' : 'mixed';
  const tenantOfUser = new Map(rows.filter((r) => r.user_id).map((r) => [r.user_id!, tenantOf(r)]));
  return {
    limited: rows.length, calls: calls.n, share: calls.n ? round((rows.length / calls.n) * 100, 2) : 0,
    users: users.length, usersCalling: calls.u, anonymous: rows.length - identified, verdict,
    series: { bucketMs: b.size, points },
    topUsers: users.slice(0, 10).map(([userId, n]) => ({ userId, limited: n, tenant: tenantOfUser.get(userId) ?? null })),
    topTenants: tenants.slice(0, 10).map(([tenant, n]) => ({ tenant, limited: n })),
    routes: routes.slice(0, 10).map(([k, n]) => { const [svc, route] = k.split('\u0001'); return { service: svc, name: route, limited: n }; }),
  };
}

/** A gap longer than this between two actions starts a new session. */
export const SESSION_GAP = 30 * 60e3;
/** Sessions the user page replays; the rest are on the sessions page. */
export const REPLAY_SESSIONS = 4;

export interface UserSession { n: number; start: number; end: number; actions: number; failed: number }

/** Every session of a user in the window, oldest first, numbered from 1. */
function sessionsOf(db: Db, w: Window, id: string): UserSession[] {
  const s = scope(w);
  const rows = db.all<{ ts: number; failed: number }>(`SELECT ts, failed FROM traces WHERE user_id = ? AND ${s.sql} ORDER BY ts`, id, ...s.args);
  const out: UserSession[] = [];
  for (const r of rows) {
    const cur = out[out.length - 1];
    if (cur && r.ts - cur.end <= SESSION_GAP) { cur.end = r.ts; cur.actions++; cur.failed += r.failed ? 1 : 0; }
    else out.push({ n: out.length + 1, start: r.ts, end: r.ts, actions: 1, failed: r.failed ? 1 : 0 });
  }
  return out;
}

type Action = { id: number; ts: number; name: string; kind: string; status: number | null; duration: number; failed: number; error_message: string | null; trace_id: string };

function actionsBetween(db: Db, w: Window, id: string, from: number, to: number, limit = 1000): Action[] {
  const s = scope({ ...w, from: Math.max(w.from, from), to: Math.min(w.to, to) });
  return db.all<Action>(`SELECT id, ts, name, kind, status, duration, failed, error_message, trace_id FROM traces WHERE user_id = ? AND ${s.sql} ORDER BY ts DESC LIMIT ${limit}`, id, ...s.args);
}

/** Newest session first, each with its actions newest first. */
function withActions(db: Db, w: Window, id: string, list: UserSession[]) {
  return list.map((x) => ({ ...x, items: actionsBetween(db, w, id, x.start, x.end) }));
}

export function user(db: Db, w: Window, id: string) {
  const s = scope(w);
  const all = sessionsOf(db, w, id);
  const ops = db.all<{ name: string; calls: number; failed: number; avg: number }>(`SELECT name, COUNT(*) calls, SUM(failed) failed, AVG(duration) avg FROM traces WHERE user_id = ? AND ${s.sql} GROUP BY name ORDER BY calls DESC`, id, ...s.args);
  const errors = db.all(`SELECT fingerprint, class, MAX(message) message, COUNT(*) n FROM errors WHERE user_id = ? AND ${s.sql} GROUP BY fingerprint ORDER BY n DESC`, id, ...s.args);
  // Last seen anywhere, not only in this window.
  const last = db.get<{ ts: number | null }>(`SELECT MAX(ts) ts FROM traces WHERE user_id = ?${scopeBase(w).sql}`, id, ...scopeBase(w).args)!.ts;
  // Paths: consecutive action transitions within a session, over the newest 300 actions.
  const chron = actionsBetween(db, w, id, w.from, w.to, 300).reverse();
  const paths = new Map<string, number>();
  for (let i = 1; i < chron.length; i++) {
    if (chron[i].ts - chron[i - 1].ts > SESSION_GAP) continue;
    const k = `${chron[i - 1].name} → ${chron[i].name}`;
    paths.set(k, (paths.get(k) || 0) + 1);
  }
  const limited = db.get<{ n: number; calls: number }>(`SELECT SUM(status = 429) n, COUNT(*) calls FROM traces WHERE user_id = ? AND kind = 'http' AND ${s.sql}`, id, ...s.args)!;
  return {
    userId: id, lastSeen: last, sessionCount: all.length, ...tenantsOf(db, w, id),
    rateLimited: limited.n || 0, rateLimitedShare: limited.calls ? round(((limited.n || 0) / limited.calls) * 100, 1) : 0,
    actionCount: sum(all.map((x) => x.actions)), failedCount: sum(all.map((x) => x.failed)),
    sessions: withActions(db, w, id, all.slice(-REPLAY_SESSIONS).reverse()),
    operations: ops.map((o) => ({ ...o, avg: round(o.avg) })), errors,
    paths: [...paths.entries()].map(([path, n]) => ({ path, n })).sort((a, b) => b.n - a.n).slice(0, 15),
  };
}

/** All of a user's sessions in the window, newest first; with `n`, also the actions of session `n`. */
export function userSessions(db: Db, w: Window, id: string, n?: number) {
  const all = sessionsOf(db, w, id);
  const pick = n ? all.find((x) => x.n === n) : undefined;
  return { userId: id, sessions: [...all].reverse(), session: pick ? withActions(db, w, id, [pick])[0] : null };
}

// ------------------------------------------------------------------ runtime & metrics

export function runtime(db: Db, w: Window) {
  const s = scope(w, '', 'host');
  const rows = db.all(`SELECT * FROM runtime WHERE ${s.sql} ORDER BY ts`, ...s.args);
  const size = bucketFor(w.from, w.to, 90);
  const pick = (arr: Row[], f: (x: Row) => number | null): number | null => avg(arr.map(f).filter((v): v is number => v != null));
  return [...group(rows, (r) => `${r.service}\u0000${r.instance}`).values()].map((inst) => ({
    service: inst[0].service as string,
    instance: inst[0].instance as string,
    points: [...group(inst, (r) => Math.floor(r.ts / size) * size).entries()].sort((a, b) => a[0] - b[0]).map(([t, arr]) => ({
      t,
      cpu: round(pick(arr, (x) => x.cpu)),
      cpuUtil: round(pick(arr, (x) => cpuUtilOf(x as RtRow))),
      memUtil: round(pick(arr, (x) => memUtilOf(x as RtRow)?.pct ?? null)),
      rss: round((pick(arr, (x) => x.rss) ?? 0) / 1048576, 1),
      heapUsed: round((pick(arr, (x) => x.heap_used) ?? 0) / 1048576, 1),
      heapTotal: round((pick(arr, (x) => x.heap_total) ?? 0) / 1048576, 1),
      elP50: round(pick(arr, (x) => x.el_p50)),
      elP99: round(pick(arr, (x) => x.el_p99)),
      elMax: round(Math.max(...arr.map((x) => x.el_max || 0))),
      elu: round(pick(arr, (x) => x.elu)),
      gcMs: round(sum(arr.map((x) => x.gc_ms || 0))),
      gcCount: sum(arr.map((x) => x.gc_count || 0)),
      inflight: round(pick(arr, (x) => x.inflight), 1),
      handles: round(pick(arr, (x) => x.handles), 0),
    })),
  }));
}

/** Operations running around a spike, ranked by how far they deviate from their own baseline. */
export function runtimeSpike(db: Db, { service, instance, ts, windowMs = 60000 }: { service: string; instance?: string; ts: number; windowMs?: number }) {
  const near = db.all<{ name: string; duration: number }>(`SELECT name, duration FROM traces WHERE service = ? ${instance ? 'AND instance = ?' : ''} AND ts BETWEEN ? AND ?`,
    ...[service, ...(instance ? [instance] : []), ts - windowMs, ts + windowMs]);
  const base = db.all<{ name: string; avg: number; n: number }>('SELECT name, AVG(duration) avg, COUNT(*) n FROM traces WHERE service = ? AND ts BETWEEN ? AND ? GROUP BY name', service, ts - 6 * 3600e3, ts - windowMs);
  const bmap = new Map(base.map((b) => [b.name, b]));
  const baseRate = new Map(base.map((b) => [b.name, b.n / ((6 * 3600e3 - windowMs) / (2 * windowMs))]));
  return [...group(near, (r) => r.name).entries()].map(([name, g]) => {
    const d = g.map((r) => r.duration);
    const b = bmap.get(name);
    const a = avg(d) ?? 0;
    const rate = baseRate.get(name);
    return { name, calls: d.length, avg: round(a), baselineAvg: b ? round(b.avg) : null, latencyX: b ? round(a / b.avg) : null, volumeX: rate ? round(d.length / rate) : null };
  }).map((x) => ({ ...x, score: (x.latencyX || 1) * Math.sqrt(x.volumeX || 1) })).sort((a, b) => b.score - a.score).slice(0, 12);
}

/** How a gauge's series and instances combine: the newest kind reported, else `additive` (a sum). */
export type GaugeKind = 'additive' | 'ratio' | 'peak';
export function combineGauge(vals: number[], kind: GaugeKind | null | undefined): number | null {
  if (!vals.length) return null;
  if (kind === 'ratio') return sum(vals) / vals.length;
  if (kind === 'peak') return maxOf(vals);
  return sum(vals);
}

/** The newest kind reported for each gauge, by name. */
function gaugeKinds(db: Db): Map<string, GaugeKind> {
  return new Map(db.all<{ name: string; kind: GaugeKind }>(
    "SELECT name, kind FROM metrics m WHERE type = 'gauge' AND kind IS NOT NULL AND ts = (SELECT MAX(ts) FROM metrics WHERE name = m.name AND kind IS NOT NULL) GROUP BY name").map((r) => [r.name, r.kind]));
}

export function metricsList(db: Db, w: Window) {
  const s = scope(w, '', 'host');
  const kinds = gaugeKinds(db);
  return db.all(`SELECT name, type, labels, service, COUNT(*) points, SUM(count) count, AVG(value) avg, MAX(ts) last FROM metrics WHERE ${s.sql} GROUP BY name, labels, service ORDER BY name`, ...s.args)
    .map((r) => ({ ...r, labels: parse<Record<string, string>>(r.labels, {}), avg: round(r.avg), kind: r.type === 'gauge' ? kinds.get(r.name) ?? null : null }));
}

/**
 * One card per metric name, for the KPIs view: its value over the window (counter: the sum, and the sum at any time;
 * gauge: the latest reading and when; summary: the average and how many values) and a small series to draw.
 */
export function metricCards(db: Db, w: Window) {
  const s = scope(w, '', 'host');
  const base = scopeBase(w);
  const rows = db.all<{ ts: number; name: string; type: string; service: string | null; instance: string | null; labels: string | null; value: number | null; count: number | null; sum: number | null }>(
    `SELECT ts, name, type, service, instance, labels, value, count, sum FROM metrics WHERE ${s.sql} ORDER BY ts`, ...s.args);
  const b = buckets(w, 24);
  const kinds = gaugeKinds(db);
  // A gauge's series: one per application, instance and label set.
  const seriesKey = (r: { service: string | null; instance: string | null; labels: string | null }) => `${r.service}\u0000${r.instance}\u0000${r.labels || '{}'}`;
  return [...group(rows, (r) => r.name).entries()].map(([name, list]) => {
    const type = list[list.length - 1].type;
    const services = [...new Set(list.map((r) => r.service).filter((x): x is string => !!x))].sort(cmp);
    const kind = type === 'gauge' ? kinds.get(name) ?? null : null;
    const series = new Set(list.map((r) => `${r.service}\u0000${r.labels || '{}'}`)).size;
    // Per bucket: counter sums, summary averages, gauge the last reading of each series, summed (one series: its value).
    const acc = Array.from({ length: b.n }, () => ({ v: 0, c: 0, n: 0, last: new Map<string, number>() }));
    for (const r of list) {
      const i = b.index(r.ts); if (i < 0) continue;
      const x = acc[i];
      if (type === 'counter') { x.v += r.value || 0; x.n++; }
      else if (type === 'summary') { x.v += r.sum || 0; x.c += r.count || 0; x.n++; }
      else if (r.value != null) { x.last.set(seriesKey(r), r.value); x.n++; }
    }
    const spark = acc.map((x, i) => ({
      t: b.start + i * b.size,
      value: !x.n ? (type === 'counter' ? 0 : null) : type === 'counter' ? round(x.v) : type === 'summary' ? (x.c ? round(x.v / x.c) : null) : round(combineGauge([...x.last.values()], kind)),
    }));
    if (type === 'counter') {
      const total = sum(list.map((r) => r.value || 0));
      const lifetime = db.get<{ v: number | null }>(`SELECT SUM(value) v FROM metrics WHERE name = ? AND type = 'counter'${base.sql}`, name, ...base.args)!.v;
      return { name, type, services, series, value: round(total), lifetime: round(lifetime ?? total), last: list[list.length - 1].ts, spark };
    }
    if (type === 'summary') {
      const total = sum(list.map((r) => r.sum || 0)), n = sum(list.map((r) => r.count || 0));
      return { name, type, services, series, value: n ? round(total / n) : null, observations: n, last: list[list.length - 1].ts, spark };
    }
    // Gauge: the newest reading of each series (application, instance, labels), combined by its kind.
    const latest = new Map<string, { ts: number; v: number }>();
    for (const r of list) if (r.value != null) latest.set(seriesKey(r), { ts: r.ts, v: r.value });
    const vals = [...latest.values()];
    return { name, type, kind, services, series, value: round(combineGauge(vals.map((x) => x.v), kind)), last: vals.length ? Math.max(...vals.map((x) => x.ts)) : null, spark };
  }).sort((a, b2) => cmp(a.name, b2.name));
}

export function metricSeries(db: Db, w: Window, name: string) {
  const s = scope(w, '', 'host');
  const rows = db.all<{ ts: number; type: string; service: string | null; instance: string | null; labels: string | null; value: number | null; count: number | null; sum: number | null }>(
    `SELECT ts, type, service, instance, labels, value, count, sum FROM metrics WHERE name = ? AND ${s.sql} ORDER BY ts`, name, ...s.args);
  const size = bucketFor(w.from, w.to);
  const kind = gaugeKinds(db).get(name) ?? null;
  // A gauge's bucket: each application and instance's last reading in it, combined by the gauge's kind.
  const gaugeValue = (g: typeof rows) => {
    const last = new Map<string, number>();
    for (const r of g) if (r.value != null) last.set(`${r.service}\u0000${r.instance}`, r.value);
    return combineGauge([...last.values()], kind);
  };
  return {
    name, bucketMs: size, kind,
    series: [...group(rows, (r) => r.labels || '{}').entries()].map(([lk, list]) => {
      const type = list[0].type;
      return {
        labels: parse<Record<string, string>>(lk, {}), type,
        points: [...group(list, (r) => Math.floor(r.ts / size) * size).entries()].sort((a, b) => a[0] - b[0]).map(([t, g]) => {
          const total = sum(g.map((r) => (type === 'summary' ? r.sum || 0 : r.value || 0)));
          const cnt = sum(g.map((r) => r.count || 0));
          return { t, value: round(type === 'counter' ? total : type === 'gauge' ? gaugeValue(g) : cnt ? total / cnt : null) };
        }),
      };
    }),
  };
}

// ------------------------------------------------------------------ releases

function twoPropZ(f1: number, n1: number, f2: number, n2: number): number {
  if (!n1 || !n2) return 0;
  const p = (f1 + f2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se ? (f2 / n2 - f1 / n1) / se : 0;
}

/**
 * A version's numbers only change when executions arrive for it or retention takes some away, and both move its
 * row in trace_versions: kept until they do. (The exact p95 needs a pass over the version's requests.)
 */
const versionCaches = new WeakMap<object, Map<string, { gen: string; stats: VersionStats & { routes: Map<string, number> } }>>();
function versionStats(db: Db, service: string, version: string | null): VersionStats & { routes: Map<string, number> } {
  let cache = versionCaches.get(db.raw);
  if (!cache) versionCaches.set(db.raw, (cache = new Map()));
  const g = db.get<Row>('SELECT first, last, http_n, http_first, http_last FROM trace_versions WHERE service = ? AND version IS ?', service, version);
  const gen = g ? `${g.first}|${g.last}|${g.http_n}|${g.http_first}|${g.http_last}` : '';
  const key = `${service}\u0000${version}`;
  const hit = cache.get(key);
  if (hit && gen && hit.gen === gen) return hit.stats;
  const stats = computeVersionStats(db, service, version);
  if (cache.size > 500) cache.clear();
  if (gen) cache.set(key, { gen, stats });
  return stats;
}

function computeVersionStats(db: Db, service: string, version: string | null): VersionStats & { routes: Map<string, number> } {
  const where = "service = ? AND version IS ? AND kind = 'http'";
  const cols = readColumns(db, where, [service, version as string], { index: false });
  const a = cols.n ? groupAgg(cols, 1, allRows)[0] : undefined;
  const span = db.get<{ first: number | null; last: number | null }>(`SELECT MIN(ts) first, MAX(ts) last FROM traces WHERE ${where}`, service, version)!;
  const routes = new Map<string, number>();
  for (const r of db.all<{ name: string; n: number }>(`SELECT name, COUNT(*) n FROM traces WHERE ${where} GROUP BY name`, service, version)) routes.set(r.name, r.n);
  const n = a?.calls ?? 0;
  const s5 = a?.s5xx ?? 0;
  const { first, last } = span;
  return {
    requests: n, s5xx: s5, errorRate: n ? round((s5 / n) * 100) : 0, p95: round(a?.p95), avg: meanOf(a), first, last,
    rpm: first && last && last > first ? round(n / ((last - first) / 60000)) : null, routes,
  };
}

/** Runtime samples of a service while a version was serving (its first to last request). */
function runtimeStats(db: Db, service: string, from: number | null, to: number | null): RuntimeStats | null {
  if (from == null || to == null) return null;
  const rows = db.all<RtRow & { instance: string }>(`SELECT ts, instance, cpu, rss, heap_used, heap_total, el_p50, el_p99, el_max, elu, gc_count, gc_ms, handles, inflight,
    cpu_user, cpu_system, interval_ms, cores, cpu_limit, heap_limit, mem_limit FROM runtime WHERE service = ? AND ts >= ? AND ts <= ? ORDER BY ts`, service, from, to);
  if (rows.length < 4) return null;
  const MB = 1048576;
  const mean = (v: Array<number | null>) => { const x = v.filter((y): y is number => y != null && Number.isFinite(y)); return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null; };
  const slope = (pts: Array<[number, number]>): number | null => {
    if (pts.length < 10 || pts[pts.length - 1][0] - pts[0][0] < 30 * 60000) return null;
    const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    let num = 0, den = 0;
    for (const [x, y] of pts) { num += (x - mx) * (y - my); den += (x - mx) ** 2; }
    return den ? (num / den) * 3600e3 / MB : null; // bytes/ms → MB/hour
  };
  const insts = [...group(rows, (r) => r.instance).values()];
  const growth = (col: 'heap_used' | 'rss') => mean(insts.map((g) => slope(g.filter((r) => r[col] != null).map((r) => [r.ts, r[col] as number]))));
  const level = (col: 'heap_used' | 'rss') => { const v = mean(insts.map((g) => mean(g.map((r) => r[col])))); return v == null ? null : round(v / MB, 1); };
  return {
    samples: rows.length, hours: round((to - from) / 3600e3, 1)!,
    heapUsed: level('heap_used'), rss: level('rss'),
    heapGrowth: round(growth('heap_used'), 2), rssGrowth: round(growth('rss'), 2),
    cpuUtil: round(mean(rows.map(cpuUtilOf)), 1), cpu: round(mean(rows.map((r) => r.cpu)), 1), elP99: round(mean(rows.map((r) => r.el_p99))),
  };
}

function spanProfile(db: Db, service: string, version: string) {
  // Kept per version at ingest: calls and own time (in exact microseconds) per query, outbound host and method.
  const traceCount = db.get<{ n: number }>('SELECT sampled_n n FROM trace_versions WHERE service = ? AND version = ?', service, version)?.n || 1;
  const m = new Map<string, { calls: number; self: number; perReq: number; selfPerCall: number }>();
  for (const r of db.all<{ key: string; calls: number; us: number }>('SELECT key, calls, self_us us FROM version_profile WHERE service = ? AND version = ? ORDER BY key', service, version)) {
    m.set(r.key, { calls: r.calls, self: r.us / 1000, perReq: r.calls / traceCount, selfPerCall: r.us / 1000 / Math.max(1, r.calls) });
  }
  return m;
}

const stripRoutes = ({ routes: _routes, ...rest }: VersionStats & { routes: Map<string, number> }): VersionStats => rest;

/** Verdicts are expensive; cache them per database for a minute. */
// Keyed by the underlying SQLite handle: `db` may be a per-project scoped view of several databases.
const verdictCaches = new WeakMap<object, Map<string, ReleaseVerdict | null>>();
export function releaseVerdict(db: Db, service: string, version: string): ReleaseVerdict | null {
  let verdictCache = verdictCaches.get(db.raw);
  if (!verdictCache) { verdictCache = new Map(); verdictCaches.set(db.raw, verdictCache); }
  const key = `${service}|${version}|${Math.floor(Date.now() / 60000)}`;
  if (verdictCache.has(key)) return verdictCache.get(key) ?? null;
  if (verdictCache.size > 200) verdictCache.clear();
  const out = computeVerdict(db, service, version);
  verdictCache.set(key, out);
  return out;
}

function computeVerdict(db: Db, service: string, version: string): ReleaseVerdict | null {
  const versions = db.all<{ version: string }>('SELECT version, http_first first FROM trace_versions WHERE service = ? AND http_n > 0 ORDER BY http_first, version', service);
  const idx = versions.findIndex((v) => v.version === version);
  if (idx < 0) return null;
  const cur = versionStats(db, service, version);
  const prevV = idx > 0 ? versions[idx - 1].version : null;
  const newErrors = db.all('SELECT fingerprint, class, message, count FROM error_groups WHERE service = ? AND first_version = ? AND handled = 0 ORDER BY count DESC LIMIT 20', service, version);
  const base = { service, version, previous: prevV, stats: stripRoutes(cur), newErrors };
  if (!prevV) return { ...base, verdict: 'baseline', summary: 'First release seen for this service; nothing to compare against.', changes: [], evidence: [] };
  const prev = versionStats(db, service, prevV);
  if (cur.requests < 50 || prev.requests < 50) {
    return { ...base, previousStats: stripRoutes(prev), verdict: 'not_enough_data', summary: `Too few requests to judge (${cur.requests} vs ${prev.requests}; need 50 each).`, changes: [], evidence: [] };
  }
  const z = twoPropZ(prev.s5xx, prev.requests, cur.s5xx, cur.requests);
  const evidence: { type: string; text: string }[] = [];
  const quiet = [...prev.routes.entries()].filter(([r, n]) => n >= 20 && !cur.routes.has(r)).map(([r]) => r);
  if (newErrors.length) evidence.push({ type: 'new_errors', text: `${newErrors.length} new error group(s) first seen in ${version}` });
  if (quiet.length) evidence.push({ type: 'quiet_routes', text: `Routes that stopped after the boundary: ${quiet.slice(0, 5).join(', ')}` });
  if (prev.p95 && cur.p95 && cur.p95 > prev.p95 * 1.3 && cur.p95 - prev.p95 > 20) evidence.push({ type: 'latency', text: `p95 rose from ${prev.p95}ms to ${cur.p95}ms` });

  // What changed in the code: queries, outbound calls and methods per request.
  const a = spanProfile(db, service, prevV);
  const b = spanProfile(db, service, version);
  const changes: ReleaseChange[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const sep = k.indexOf('|');
    const type = k.slice(0, sep);
    const label = k.slice(sep + 1);
    const x = a.get(k);
    const y = b.get(k);
    if (!x && y && y.calls >= 5) changes.push({ type, label, change: 'new', perRequest: round(y.perReq) });
    else if (x && !y && x.calls >= 5) changes.push({ type, label, change: 'gone', perRequest: round(x.perReq) });
    else if (x && y && x.calls >= 5 && y.calls >= 5) {
      const freq = y.perReq / x.perReq;
      const slow = y.selfPerCall / Math.max(0.01, x.selfPerCall);
      if (freq >= 2) changes.push({ type, label, change: 'more_frequent', multiplier: round(freq, 1), perRequest: round(y.perReq) });
      else if (freq <= 0.5) changes.push({ type, label, change: 'less_frequent', multiplier: round(freq, 1), perRequest: round(y.perReq) });
      if (slow >= 2 && y.selfPerCall > 1) changes.push({ type, label, change: 'slower', multiplier: round(slow, 1), selfMs: round(y.selfPerCall) });
    }
  }
  if (changes.some((c) => c.type === 'outbound' && c.change === 'new')) evidence.push({ type: 'outbound', text: 'New outbound hosts called' });

  // Runtime across the boundary: a steady heap climb is a leak; memory, CPU and event-loop shifts are changes.
  const rtA = runtimeStats(db, service, prev.first, prev.last);
  const rtB = runtimeStats(db, service, cur.first, cur.last);
  let leak: string | null = null;
  if (rtA && rtB) {
    const g = rtB.heapGrowth ?? 0;
    const gPrev = rtA.heapGrowth ?? 0;
    if (rtB.hours >= 1 && g >= 5 && g > 3 * Math.max(gPrev, 1)) {
      leak = `Heap grows ${round(g, 1)} MB/hour per instance since ${version} (${prevV}: ${round(gPrev, 1)} MB/hour)`;
      evidence.push({ type: 'memory_leak', text: leak });
    } else if (rtA.heapUsed && rtB.heapUsed && rtB.heapUsed > rtA.heapUsed * 1.3 && rtB.heapUsed - rtA.heapUsed > 20) {
      evidence.push({ type: 'memory', text: `Heap used per instance rose from ${rtA.heapUsed} MB to ${rtB.heapUsed} MB` });
    }
    const [ca, cb] = rtA.cpuUtil != null && rtB.cpuUtil != null ? [rtA.cpuUtil, rtB.cpuUtil] : [rtA.cpu, rtB.cpu];
    if (ca != null && cb != null && cb > ca * 1.3 && cb - ca > 5) evidence.push({ type: 'cpu', text: `CPU ${rtA.cpuUtil != null ? 'utilization' : 'usage'} rose from ${ca}% to ${cb}%` });
    if (rtA.elP99 && rtB.elP99 && rtB.elP99 > rtA.elP99 * 1.5 && rtB.elP99 - rtA.elP99 > 10) evidence.push({ type: 'event_loop', text: `Event-loop delay p99 rose from ${rtA.elP99}ms to ${rtB.elP99}ms` });
  }

  let verdict: Verdict = 'clean';
  let summary = `5xx rate ${prev.errorRate}% → ${cur.errorRate}%, p95 ${prev.p95}ms → ${cur.p95}ms; no new error groups or behaviour changes beyond noise.`;
  if (z > 2.5 && (cur.errorRate ?? 0) - (prev.errorRate ?? 0) > 0.3) {
    verdict = 'regression';
    summary = `5xx errors rose across the release boundary: ${prev.errorRate}% (${prev.s5xx}/${prev.requests}) → ${cur.errorRate}% (${cur.s5xx}/${cur.requests}), z=${round(z, 1)}.`;
    if (leak) summary += ` ${leak}.`;
  } else if (leak) {
    verdict = 'regression';
    summary = `Memory leak: ${leak}. 5xx rate ${prev.errorRate}% → ${cur.errorRate}%.`;
  } else if (evidence.length || changes.some((c) => c.change === 'new' || c.change === 'more_frequent' || c.change === 'slower')) {
    verdict = 'changed';
    summary = `No rise in 5xx (${prev.errorRate}% → ${cur.errorRate}%), but behaviour changed: ${evidence.map((e) => e.text).join('; ') || 'calls in the code path moved beyond noise'}.`;
  }
  return { ...base, previousStats: stripRoutes(prev), runtime: rtB, previousRuntime: rtA, verdict, summary, evidence, changes: changes.slice(0, 40), z: round(z) };
}

export function releases(db: Db, w: Window) {
  const out = [];
  const services = db.all<{ service: string }>(`SELECT DISTINCT service FROM trace_versions${w.service ? ' WHERE service = ?' : ''} ORDER BY service`, ...(w.service ? [w.service] : []));
  for (const { service } of services) {
    const versions = db.all<{ version: string; first: number; last: number; n: number }>(
      'SELECT version, http_first first, http_last last, http_n n FROM trace_versions WHERE service = ? AND http_n > 0 ORDER BY http_first DESC LIMIT 15', service);
    for (const v of versions) {
      const verdict = releaseVerdict(db, service, v.version);
      if (!verdict) continue;
      out.push({ service, version: v.version, first: v.first, last: v.last, requests: v.n, verdict: verdict.verdict, summary: verdict.summary, stats: verdict.stats, previous: verdict.previous, newErrors: verdict.newErrors.length });
    }
  }
  return out.sort((a, b) => b.first - a.first);
}

// ------------------------------------------------------------------ service map

type NodeType = 'service' | 'queue' | 'database' | 'external';
interface MapNode { id: string; type: NodeType; label: string; calls: number; errors: number; d: number[]; owner?: string }
interface MapEdge { from: string; to: string; kind: string; calls: number; errors: number; d: number[] }

export function serviceMap(db: Db, w: Window) {
  const s = scope(w, '', 'spans');
  const st = scope(w, 't');
  const nodes = new Map<string, MapNode>();
  const edges = new Map<string, MapEdge>();
  const node = (id: string, type: NodeType, label: string, extra: Partial<MapNode> = {}): MapNode => {
    let n = nodes.get(id);
    if (!n) { n = { id, type, label, calls: 0, errors: 0, d: [], ...extra }; nodes.set(id, n); }
    return n;
  };
  const edge = (from: string, to: string, kind: string): MapEdge => {
    const k = `${from}->${to}`;
    let e = edges.get(k);
    if (!e) { e = { from, to, kind, calls: 0, errors: 0, d: [] }; edges.set(k, e); }
    return e;
  };
  const add = (x: MapNode | MapEdge, n: number, f: number, a?: number) => { x.calls += n; x.errors += f; if (a != null) x.d.push(a); };

  for (const r of db.all<{ service: string; kind: string; queue: string | null; n: number; f: number; a: number }>(
    `SELECT service, kind, queue, COUNT(*) n, SUM(failed) f, AVG(duration) a FROM traces WHERE ${s.sql} GROUP BY service, kind, queue`, ...s.args)) {
    const n = node(`svc:${r.service}`, 'service', r.service);
    add(n, r.n, r.f, r.a);
    if (r.kind === 'job') {
      const q = node(`queue:${r.queue || 'default'}`, 'queue', r.queue || 'default');
      add(q, r.n, r.f);
      add(edge(q.id, n.id, 'consume'), r.n, r.f, r.a);
    }
  }
  // service -> service from distributed parent spans
  const linkedHosts = new Set<string>();
  for (const r of db.all<{ src: string; dst: string; host: string | null; n: number; f: number; a: number }>(
    `SELECT s.service src, t.service dst, s.host host, COUNT(*) n, SUM(t.failed) f, AVG(t.duration) a FROM traces t JOIN spans s ON s.span_id = t.parent_span_id
      WHERE t.parent_span_id IS NOT NULL AND ${st.sql} GROUP BY s.service, t.service, s.host`, ...st.args)) {
    if (r.src === r.dst) continue;
    add(edge(`svc:${r.src}`, `svc:${r.dst}`, 'http'), r.n, r.f, r.a);
    if (r.host) linkedHosts.add(`${r.src}|${r.host}`);
  }
  for (const r of db.all<{ service: string; kind: string; system: string | null; host: string | null; n: number; f: number; a: number }>(
    `SELECT service, kind, system, host, SUM(count) n, SUM(error) f, AVG(duration) a FROM spans WHERE kind IN ('db','http') AND ${s.sql} GROUP BY service, kind, system, host`, ...s.args)) {
    if (r.kind === 'db') {
      const id = `db:${r.service}:${r.system}`;
      add(node(id, 'database', r.system || 'db', { owner: r.service }), r.n, r.f);
      add(edge(`svc:${r.service}`, id, 'db'), r.n, r.f, r.a);
    } else if (!linkedHosts.has(`${r.service}|${r.host}`)) {
      const id = `ext:${r.host}`;
      add(node(id, 'external', r.host || 'external'), r.n, r.f);
      add(edge(`svc:${r.service}`, id, 'http'), r.n, r.f, r.a);
    }
  }
  // keep the 8 busiest external hosts per service
  const keepExt = new Set<string>();
  for (const list of group([...edges.values()].filter((e) => e.to.startsWith('ext:')), (e) => e.from).values()) {
    list.sort((a, b) => b.calls - a.calls).slice(0, 8).forEach((e) => keepExt.add(e.to));
  }
  for (const id of [...nodes.keys()]) if (id.startsWith('ext:') && !keepExt.has(id)) nodes.delete(id);
  const fin = <T extends { calls: number; errors: number; d: number[] }>({ d, ...x }: T) => ({ ...x, avg: round(avg(d)), errorRate: x.calls ? round0((x.errors / x.calls) * 100) : 0 });
  return {
    nodes: [...nodes.values()].map(fin),
    edges: [...edges.values()].filter((e) => nodes.has(e.from) && nodes.has(e.to)).map(fin),
  };
}

// ------------------------------------------------------------------ agent prompt

export function agentPrompt(db: Db, id: number | string): string | null {
  const ex = execution(db, id);
  if (!ex) return null;
  const e = ex.execution;
  const err = ex.errors.find((x) => !x.handled) || ex.errors[0];
  const lines: string[] = [
    `# Investigate: ${e.name} (${e.service}${e.version ? `@${e.version}` : ''})`,
    '',
    'You are debugging a production issue reported by Obzerver. Find the root cause and propose a minimal diff with tests.',
    '',
    '## Context',
    `- Operation: \`${e.name}\` (${e.kind})`,
    `- When: ${new Date(e.ts).toISOString()}`,
    `- Status: ${e.status ?? 'n/a'}${e.failed ? ' (failed)' : ''}`,
    `- Duration: ${e.duration.toFixed(1)}ms (route avg ${ex.baseline.avg ?? '?'}ms, p95 ${ex.baseline.p95 ?? '?'}ms; slower than ${ex.baseline.slowerThanPct ?? '?'}% of calls)`,
    ...(ex.usual?.p95 ? [`- Usual for this hour: p95 ${ex.usual.p95.expected}ms (normal up to ${ex.usual.p95.high}ms), from the ${ex.usual.description}`] : []),
  ];
  if (e.userId) lines.push(`- User: ${e.userId}`);
  lines.push(`- Trace id: ${e.traceId}`);
  if (err) {
    lines.push('', '## Error', `\`${err.class}: ${err.message}\``, '');
    for (const f of err.frames.filter((x) => x.inApp).slice(0, 5)) {
      lines.push(`- at ${f.fn} (${f.rel}:${f.line})`);
      if (f.context) {
        const ctx = f.context;
        lines.push('```js', ...ctx.lines.map((l, i) => `${ctx.start + i === f.line ? '>' : ' '} ${String(ctx.start + i).padStart(4)} | ${l}`), '```');
      }
    }
  }
  const top = ex.waterfall.spans.filter((s) => !s.root).sort((a, b) => b.self - a.self).slice(0, 8);
  if (top.length) {
    lines.push('', '## Top spans by self time');
    for (const s of top) {
      const stmt = typeof s.attrs?.statement === 'string' ? ` — \`${s.attrs.statement.slice(0, 160)}\`` : '';
      lines.push(`- ${s.name} [${s.kind}] self ${s.self.toFixed(1)}ms / total ${s.duration.toFixed(1)}ms${(s.count ?? 1) > 1 ? ` ×${s.count}` : ''}${stmt}${s.error ? ` — error: ${s.error}` : ''}`);
    }
  }
  const logLines = [...ex.logs].sort((a, b) => Number(b.level === 'error') - Number(a.level === 'error')).slice(0, 40);
  if (logLines.length) {
    lines.push('', '## Logs (errors first)', '```', ...logLines.map((l) => `${new Date(l.ts).toISOString()} ${l.level.toUpperCase()} ${l.message.slice(0, 300)}`), '```');
  }
  lines.push('', '## Task', '1. Explain the root cause, citing the spans/logs/source above.', '2. Propose a diff that fixes it.', '3. Add or update tests that would have caught it.');
  return lines.join('\n');
}

// ------------------------------------------------------------------ profiler view

interface RtRow {
  ts: number; instance: string; cpu: number | null; rss: number | null; heap_used: number | null; heap_total: number | null; el_p50: number | null; el_p99: number | null;
  el_max: number | null; elu: number | null; gc_count: number | null; gc_ms: number | null; handles: number | null; inflight: number | null;
  cpu_user: number | null; cpu_system: number | null; interval_ms: number | null; cores: number | null; cpu_limit: number | null; heap_limit: number | null; mem_limit: number | null;
  tp_queue: number | null; tp_threads: number | null; platform: string | null;
}

/** Share of the CPUs the process may use (container quota, else logical CPUs), %; null for SDKs older than 0.8.2. */
const cpuUtilOf = (r: RtRow): number | null => (r.cpu == null || !r.cores ? null : r.cpu / Math.min(r.cores, r.cpu_limit || r.cores));
/** The tighter of heap vs V8's heap limit and RSS vs the container's memory limit, %. */
function memUtilOf(r: RtRow): { pct: number; basis: 'heap' | 'container' } | null {
  const heap = r.heap_used != null && r.heap_limit ? (r.heap_used / r.heap_limit) * 100 : null;
  const box = r.rss != null && r.mem_limit ? (r.rss / r.mem_limit) * 100 : null;
  if (heap == null && box == null) return null;
  return (box ?? -1) > (heap ?? -1) ? { pct: box!, basis: 'container' } : { pct: heap!, basis: 'heap' };
}
const perSec = (v: number | null, ms: number | null) => (v == null || !ms ? null : (v / ms) * 1000);

/**
 * The Profiler for one application (all its instances, or one): memory, memory utilization, CPU utilization,
 * CPU time (user/system), event loop and GC per bucket, window averages, and the previous window's averages.
 * Several instances: memory and CPU time are summed (the app's footprint); utilizations and the event loop
 * take the worst instance; ELU is averaged.
 */
export function runtimeView(db: Db, w: Window, { service, instance }: { service: string; instance?: string | null }) {
  const load = (from: number, to: number) => db.all<RtRow>(`SELECT ts, instance, cpu, rss, heap_used, heap_total, el_p50, el_p99, el_max, elu, gc_count, gc_ms, handles, inflight,
      cpu_user, cpu_system, interval_ms, cores, cpu_limit, heap_limit, mem_limit, tp_queue, tp_threads, platform FROM runtime WHERE service = ?${instance ? ' AND instance = ?' : ''}${w.env ? ' AND env = ?' : ''} AND ts >= ? AND ts <= ? ORDER BY ts`,
  service, ...(instance ? [instance] : []), ...(w.env ? [w.env] : []), from, to);
  const rows = load(w.from, w.to);
  const size = bucketFor(w.from, w.to, 90);
  const mean = (v: Array<number | null>) => { const x = v.filter((y): y is number => y != null && Number.isFinite(y)); return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null; };
  const maxOf = (v: Array<number | null>) => { const x = v.filter((y): y is number => y != null && Number.isFinite(y)); return x.length ? Math.max(...x) : null; };
  const sumOf = (v: Array<number | null>) => { const x = v.filter((y): y is number => y != null && Number.isFinite(y)); return x.length ? x.reduce((a, b) => a + b, 0) : null; };
  const MB = 1048576;

  function bucketPoint(arr: RtRow[]) {
    const byInst = [...group(arr, (r) => r.instance).values()];
    const per = byInst.map((g) => {
      const util = g.map(memUtilOf);
      const top = util.reduce<{ pct: number; basis: 'heap' | 'container' } | null>((a, u) => (u && (!a || u.pct > a.pct) ? u : a), null);
      return {
        rss: mean(g.map((r) => r.rss)), heapUsed: mean(g.map((r) => r.heap_used)), heapTotal: mean(g.map((r) => r.heap_total)),
        memUtil: mean(util.map((u) => u?.pct ?? null)), memBasis: top?.basis ?? null,
        cpuUtil: mean(g.map(cpuUtilOf)), cpu: mean(g.map((r) => r.cpu)),
        user: mean(g.map((r) => perSec(r.cpu_user, r.interval_ms))), system: mean(g.map((r) => perSec(r.cpu_system, r.interval_ms))),
        elP50: mean(g.map((r) => r.el_p50)), elP99: mean(g.map((r) => r.el_p99)), elMax: maxOf(g.map((r) => r.el_max)), elu: mean(g.map((r) => r.elu)),
        gcMs: sumOf(g.map((r) => r.gc_ms)), gcCount: sumOf(g.map((r) => r.gc_count)),
        tpQueue: mean(g.map((r) => r.tp_queue)), tpThreads: mean(g.map((r) => r.tp_threads)),
      };
    });
    const worst = per.reduce<typeof per[number] | null>((a, p) => (p.memUtil != null && (!a || (a.memUtil ?? -1) < p.memUtil) ? p : a), null);
    return {
      rss: sumOf(per.map((p) => p.rss)), heapUsed: sumOf(per.map((p) => p.heapUsed)), heapTotal: sumOf(per.map((p) => p.heapTotal)),
      memUtil: maxOf(per.map((p) => p.memUtil)), memBasis: worst?.memBasis ?? null,
      cpuUtil: maxOf(per.map((p) => p.cpuUtil)), cpu: sumOf(per.map((p) => p.cpu)),
      cpuUser: sumOf(per.map((p) => p.user)), cpuSystem: sumOf(per.map((p) => p.system)),
      elP50: mean(per.map((p) => p.elP50)), elP99: maxOf(per.map((p) => p.elP99)), elMax: maxOf(per.map((p) => p.elMax)), elu: mean(per.map((p) => p.elu)),
      gcMs: sumOf(per.map((p) => p.gcMs)), gcCount: sumOf(per.map((p) => p.gcCount)), instances: per.length,
      tpQueue: maxOf(per.map((p) => p.tpQueue)), tpThreads: sumOf(per.map((p) => p.tpThreads)),
    };
  }
  const buckets = [...group(rows, (r) => Math.floor(r.ts / size) * size).entries()].sort((a, b) => a[0] - b[0]).map(([t, arr]) => ({ t, ...bucketPoint(arr) }));
  const points = buckets.map((b) => ({
    t: b.t, rss: round(b.rss != null ? b.rss / MB : null, 1), heapUsed: round(b.heapUsed != null ? b.heapUsed / MB : null, 1), heapTotal: round(b.heapTotal != null ? b.heapTotal / MB : null, 1),
    memUtil: round(b.memUtil, 2), memBasis: b.memBasis, cpuUtil: round(b.cpuUtil, 2), cpu: round(b.cpu, 1), cpuUser: round(b.cpuUser, 2), cpuSystem: round(b.cpuSystem, 2),
    elP50: round(b.elP50), elP99: round(b.elP99), elMax: round(b.elMax), elu: round(b.elu, 2), gcMs: round(b.gcMs), gcCount: b.gcCount, instances: b.instances,
    tpQueue: round(b.tpQueue, 1), tpThreads: round(b.tpThreads, 1),
  }));
  const summarize = (list: ReturnType<typeof bucketPoint>[]) => list.length ? {
    heapUsed: round((mean(list.map((b) => b.heapUsed)) ?? 0) / MB, 1), rss: round((mean(list.map((b) => b.rss)) ?? 0) / MB, 1),
    memUtil: round(mean(list.map((b) => b.memUtil)), 2), cpuUtil: round(mean(list.map((b) => b.cpuUtil)), 2),
    cpuTime: round(mean(list.map((b) => (b.cpuUser != null || b.cpuSystem != null ? (b.cpuUser ?? 0) + (b.cpuSystem ?? 0) : null))), 2),
    elP99: round(mean(list.map((b) => b.elP99))), elu: round(mean(list.map((b) => b.elu)), 2), gcMs: round(sumOf(list.map((b) => b.gcMs))),
    tpQueue: round(mean(list.map((b) => b.tpQueue)), 1), tpThreads: round(mean(list.map((b) => b.tpThreads)), 1),
  } : null;
  // The previous window counts only when raw samples cover it.
  const prevFrom = w.from - (w.to - w.from);
  const oldest = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM runtime WHERE service = ?', service)!.t;
  const prevRows = oldest != null && oldest <= prevFrom + size ? load(prevFrom, w.from) : [];
  const prev = summarize([...group(prevRows, (r) => Math.floor(r.ts / size) * size).values()].map(bucketPoint));

  const latest = [...group(rows, (r) => r.instance).values()].map((g) => {
    const r = g[g.length - 1];
    const u = memUtilOf(r);
    return {
      instance: r.instance, ts: r.ts, cpu: round(r.cpu), cpuUtil: round(cpuUtilOf(r), 1), rss: round((r.rss ?? 0) / MB, 1), heapUsed: round((r.heap_used ?? 0) / MB, 1), heapTotal: round((r.heap_total ?? 0) / MB, 1),
      memUtil: round(u?.pct ?? null, 1), memBasis: u?.basis ?? null, elP99: round(r.el_p99), elu: round(r.elu, 1), gcMs: round(r.gc_ms), handles: r.handles, inflight: r.inflight,
      cores: r.cores, cpuLimit: r.cpu_limit, heapLimitMb: r.heap_limit ? round(r.heap_limit / MB, 0) : null, memLimitMb: r.mem_limit ? round(r.mem_limit / MB, 0) : null,
    };
  });
  // Per instance, for the charts that compare processes (utilization, event loop).
  const byInstance = [...group(rows, (r) => r.instance).entries()].map(([name, list]) => ({
    instance: name,
    points: [...group(list, (r) => Math.floor(r.ts / size) * size).entries()].sort((a, b) => a[0] - b[0]).map(([t, arr]) => {
      const p = bucketPoint(arr);
      return { t, memUtil: round(p.memUtil, 2), cpuUtil: round(p.cpuUtil, 2), elP99: round(p.elP99), elu: round(p.elu, 2), tpQueue: round(p.tpQueue, 1) };
    }),
  }));
  // .NET apps (over OpenTelemetry) have a thread pool where Node apps have an event loop.
  const platform = rows.some((r) => r.platform === 'dotnet') ? 'dotnet' : 'node';
  return { service, instance: instance || null, platform, bucketMs: size, points, byInstance, summary: summarize(buckets.map(({ t: _t, ...b }) => b as ReturnType<typeof bucketPoint>)), prev, instances: latest };
}
