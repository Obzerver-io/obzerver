// The read path computes in SQLite since 0.16: every number must equal what 0.15 computed in JavaScript.
// The reference below is 0.15's code: it loads the window's rows and sorts them. One deliberate change:
// 0.15 summed durations as floats, so an average could come out 0.01 off when it sat on a rounding edge
// (about 1 group in 1,000). Sums are now exact integers of microseconds, and so is the reference here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../dist/db.js';
import { createIngest } from '../dist/ingest.js';
import { generate } from '../dist/seed.js';
import * as Q from '../dist/queries.js';

type Json = Record<string, any>;
interface TimedRow { ts: number; duration: number; failed: number | boolean; status?: number | null; queue_wait?: number | null }

// ---------------------------------------------------------------- 0.15's implementation

const round = (v: number | null | undefined, d = 2): number | null => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const round0 = (v: number | null | undefined, d = 2): number => round(v, d) ?? 0;
const micros = (arr: number[]): number => arr.reduce((a, b) => a + Math.round(b * 1000), 0);
/** Exact mean to two decimals (the one change from 0.15, which summed floats). */
const avg = (arr: number[]): number | null => (arr.length ? Math.round(micros(arr) / (arr.length * 10)) / 100 : null);
const sum = (arr: number[]): number => micros(arr) / 1000;
const asc = (a: number, b: number): number => a - b;
function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}
function stats(rows: TimedRow[]) {
  const d = rows.map((r) => r.duration).sort(asc);
  const failed = rows.filter((r) => r.failed).length;
  return {
    calls: rows.length, failed, failureRate: rows.length ? round0((failed / rows.length) * 100) : 0, avg: avg(d),
    p50: round(percentile(d, 50)), p95: round(percentile(d, 95)), p99: round(percentile(d, 99)), max: round(d[d.length - 1]), totalTime: round0(sum(d), 0),
  };
}
function buckets(w: Q.Window, target?: number) {
  const size = Q.bucketFor(w.from, w.to, target);
  const start = Math.floor(w.from / size) * size;
  const n = Math.ceil((w.to - start) / size);
  return { size, start, n, index: (ts: number) => { const i = Math.floor((ts - start) / size); return i >= 0 && i < n ? i : -1; } };
}
function series(rows: TimedRow[], w: Q.Window, extra?: string) {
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
      const o: Json = {
        t: x.t, count: x.d.length, rpm: round(x.d.length / (b.size / 60000)), failed: x.failed, s2xx: x.s2, s4xx: x.s4, s5xx: x.s5,
        avg: avg(x.d), p95: round(percentile(x.d, 95)), p50: round(percentile(x.d, 50)), failureRate: x.d.length ? round0((x.failed / x.d.length) * 100) : 0,
      };
      if (extra === 'job') { x.qw.sort(asc); o.queueWaitAvg = avg(x.qw); o.queueWaitP95 = round(percentile(x.qw, 95)); }
      return o;
    }),
  };
}
function scope(w: Q.Window) {
  const cond = ['ts >= ?', 'ts <= ?'];
  const args: Array<string | number> = [w.from, w.to];
  if (w.service) { cond.push('service = ?'); args.push(w.service); }
  if (w.env) { cond.push('env = ?'); args.push(w.env); }
  return { sql: cond.join(' AND '), args };
}
function operations(db: Db, w: Q.Window, kind = 'http') {
  const s = scope(w);
  const rows = db.all<Json>(`SELECT service, name, method, route, duration, failed, status, ts, queue, queue_wait FROM traces WHERE kind = ? AND ${s.sql}`, kind, ...s.args);
  const minutes = (w.to - w.from) / 60000;
  const b = buckets(w, 24);
  const groups = new Map<string, Json[]>();
  for (const r of rows) { const k = `${r.service}\u0000${r.name}`; groups.set(k, [...(groups.get(k) || []), r]); }
  return [...groups.values()].map((g) => {
    const first = g[0];
    const spark = new Array<number>(b.n).fill(0);
    for (const r of g) { const i = b.index(r.ts); if (i >= 0) spark[i]++; }
    const st = stats(g as TimedRow[]);
    const out: Json = {
      service: first.service, name: first.name, method: first.method, route: first.route, ...st,
      rpm: round(st.calls / minutes), lastSeen: g.reduce((m, r) => Math.max(m, r.ts), 0), spark,
      s4xx: g.filter((r) => (r.status ?? 0) >= 400 && (r.status ?? 0) < 500).length,
      s429: g.filter((r) => r.status === 429).length, // since 0.21
    };
    if (kind === 'job') {
      const qw = g.map((r) => r.queue_wait).filter((v): v is number => v != null).sort(asc);
      out.queue = first.queue; out.queueWaitAvg = avg(qw); out.queueWaitP95 = round(percentile(qw, 95));
    }
    return out;
  });
}

// ---------------------------------------------------------------- data

const db = new Db(':memory:');
const now = Math.floor(Date.now() / 60000) * 60000;
await generate(createIngest(db), { hours: 6, rpm: 60, now, staging: true });
// Ties, single-row groups and odd sizes: the percentile ranks' edge cases.
const ingest = createIngest(db);
const one = (o: Json) => ({ traceId: Math.random().toString(16).slice(2).padEnd(32, '0'), spanId: '1'.repeat(16), parentSpanId: null, kind: 'http', path: '/x', status: 200, ts: now - 60000, duration: 5, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false, ...o });
ingest({ sdk: { name: 't', version: '0' }, service: { id: 'edge', instance: 'e', environment: 'production' }, traces: [
  one({ name: 'GET /single', method: 'GET', route: '/single', duration: 7.125 }),
  ...Array.from({ length: 20 }, () => one({ name: 'GET /ties', method: 'GET', route: '/ties', duration: 3 })),
  ...Array.from({ length: 101 }, (_, i) => one({ name: 'GET /odd', method: 'GET', route: '/odd', duration: (i * 37) % 101 + 0.333, status: i % 7 === 0 ? 503 : i % 5 === 0 ? 404 : null, failed: i % 7 === 0 })),
] } as never);

const windows: [string, Q.Window][] = [
  ['last hour', { from: now - 3600e3, to: now, service: null }],
  ['last 6 hours', { from: now - 6 * 3600e3, to: now, service: null }],
  ['odd edges', { from: now - 5555e3 + 123, to: now - 17, service: null }],
  ['one app', { from: now - 3 * 3600e3, to: now, service: 'shop-api' }],
  ['staging', { from: now - 6 * 3600e3, to: now, service: null, env: 'staging' }],
  ['production, one app', { from: now - 2 * 3600e3, to: now, service: 'billing', env: 'production' }],
  ['empty', { from: now - 100 * 86400e3, to: now - 99 * 86400e3, service: null }],
];

function same(actual: unknown, expected: unknown, where: string): void {
  assert.deepEqual(actual, expected, where);
}
const byKey = (ops: Json[]) => new Map(ops.map((o) => [`${o.service} ${o.name}`, o]));

for (const [label, w] of windows) {
  test(`exact read path equals 0.15's (${label})`, () => {
    const s = scope(w);
    const http = db.all<TimedRow>(`SELECT ts, duration, failed, status FROM traces WHERE kind = 'http' AND ${s.sql}`, ...s.args);
    const jobs = db.all<TimedRow>(`SELECT ts, duration, failed, queue_wait, status FROM traces WHERE kind = 'job' AND ${s.sql}`, ...s.args);
    const ov = Q.overview(db, w) as Json;
    const cur = stats(http);
    same({ requests: ov.kpis.requests, failureRate: ov.kpis.failureRate, failed: ov.kpis.failed, avg: ov.kpis.avg, p95: ov.kpis.p95, p99: ov.kpis.p99 },
      { requests: cur.calls, failureRate: cur.failureRate, failed: cur.failed, avg: cur.avg, p95: cur.p95, p99: cur.p99 }, 'overview kpis');
    same(ov.kpis.clientErrors, http.filter((r) => (r.status ?? 0) >= 400 && (r.status ?? 0) < 500).length, 'client errors');
    same([ov.kpis.jobs, ov.kpis.jobsFailed], [jobs.length, jobs.filter((j) => j.failed).length], 'jobs');
    same(ov.series, series(http, w), 'request chart');
    same(ov.jobSeries, series(jobs, w, 'job'), 'job chart');

    for (const kind of ['http', 'job']) {
      const want = operations(db, w, kind);
      const got = Q.operations(db, w, kind) as Json[];
      assert.equal(got.length, want.length, `${kind} operation count`);
      const g = byKey(got);
      for (const o of want) same(g.get(`${o.service} ${o.name}`), o, `${kind} ${o.service} ${o.name}`);
      for (let i = 1; i < got.length; i++) assert.ok(got[i - 1].calls >= got[i].calls, 'busiest first');
    }

    for (const protocol of ['http', 'graphql', 'grpc']) {
      const cond = protocol === 'graphql' ? "COALESCE(method, '') IN ('QUERY', 'MUTATION', 'SUBSCRIPTION')" : protocol === 'grpc' ? "method = 'GRPC'" : "COALESCE(method, '') NOT IN ('QUERY', 'MUTATION', 'SUBSCRIPTION', 'GRPC')";
      const rows = db.all<TimedRow>(`SELECT duration, failed, status, ts, queue_wait FROM traces WHERE kind = 'http' AND ${s.sql} AND ${cond}`, ...s.args);
      same(Q.protocolSeries(db, w, protocol), series(rows, w), `${protocol} chart`);
    }

    for (const o of operations(db, w, 'http').slice(0, 8)) {
      const rows = db.all<TimedRow>(`SELECT ts, duration, failed, status, queue_wait FROM traces WHERE kind = 'http' AND name = ? AND ${s.sql} AND service = ?`, o.name, ...s.args, o.service);
      const got = Q.operation(db, w, { kind: 'http', name: o.name, service: o.service }) as Json;
      const st = stats(rows);
      same(got.stats, { ...st, rpm: round(st.calls / ((w.to - w.from) / 60000)) }, `${o.name}: numbers`);
      same(got.series, series(rows, w, 'http'), `${o.name}: chart`);
      const statuses: Json = {};
      for (const r of rows) { const k = String(r.status ?? 'none'); statuses[k] = (statuses[k] || 0) + 1; }
      same(got.statuses, statuses, `${o.name}: status codes`);
      const edges = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, Infinity];
      const hist = edges.map((e, i) => ({ le: e, label: i === edges.length - 1 ? `>${edges[i - 1]}ms` : `≤${e}ms`, count: 0 }));
      for (const r of rows) hist[edges.findIndex((e) => r.duration <= e)].count++;
      while (hist.length > 1 && hist[hist.length - 1].count === 0) hist.pop();
      same(got.histogram, hist, `${o.name}: histogram`);
    }
  });
}

test('percentile ranks: one value, ties, and an odd count', () => {
  const w = { from: now - 3600e3, to: now, service: 'edge' };
  const ops = byKey(Q.operations(db, w, 'http') as Json[]);
  assert.deepEqual([ops.get('edge GET /single')!.p50, ops.get('edge GET /single')!.p99], [7.13, 7.13]);
  assert.deepEqual([ops.get('edge GET /ties')!.p50, ops.get('edge GET /ties')!.p95, ops.get('edge GET /ties')!.max], [3, 3, 3]);
  // 101 values 0.333 … 100.333: the 51st, 96th and 100th smallest.
  const odd = ops.get('edge GET /odd')!;
  assert.deepEqual([odd.p50, odd.p95, odd.p99, odd.calls], [50.33, 95.33, 99.33, 101]);
});

test('an execution is ranked against its route with the same numbers', () => {
  const ex = db.get<{ id: number; kind: string; name: string; service: string; ts: number; duration: number }>("SELECT id, kind, name, service, ts, duration FROM traces WHERE kind = 'http' ORDER BY ts DESC LIMIT 1")!;
  const d = db.all<{ duration: number }>('SELECT duration FROM traces WHERE kind = ? AND name = ? AND service = ? AND ts BETWEEN ? AND ?', ex.kind, ex.name, ex.service, ex.ts - 86400e3, ex.ts + 3600e3)
    .map((x) => x.duration).sort(asc);
  const got = Q.execution(db, ex.id)!.baseline;
  assert.deepEqual(got, { samples: d.length, avg: avg(d), p50: round(percentile(d, 50)), p95: round(percentile(d, 95)), slowerThanPct: round((d.filter((x) => x < ex.duration).length / d.length) * 100, 0) });
});

test('a query\'s page: numbers per call (collapsed spans counted by call), its chart, and the requests and jobs that run it', () => {
  const ORDERS = 'SELECT * FROM orders WHERE id = ?';
  const db1 = (id: string, duration: number, more: Json = {}) => ({ id, parentId: 'r', name: 'SELECT orders', kind: 'db', start: 1, duration, self: duration, attrs: { system: 'postgres', statement: ORDERS }, ...more });
  const root = { id: 'r', parentId: null, name: 'root', kind: 'http', start: 0, duration: 100, self: 1 };
  const at = now - 30 * 60e3;
  const run = (name: string, kind: string, duration: number, spans: Json[], i: number) => one({ name, kind, ts: at + i * 60e3, duration, sampled: true, spans: [{ ...root, duration }, ...spans],
    ...(kind === 'http' ? { method: 'GET', route: '/orders' } : { path: null }) });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'qsvc', instance: 'q', environment: 'production' }, traces: [
    run('GET /orders', 'http', 100, [...Array.from({ length: 12 }, (_, k) => db1(`a${k}`, 2)), { ...db1('u', 9), name: 'SELECT users', attrs: { system: 'postgres', statement: 'SELECT * FROM users' } }], 0),
    run('GET /orders', 'http', 100, Array.from({ length: 12 }, (_, k) => db1(`b${k}`, 2)), 1),
    run('GET /orders', 'http', 100, [db1('cx', 30, { count: 10 }), db1('c1', 4, { attrs: { system: 'postgres', statement: ORDERS, rows: 5 } }), db1('c2', 4, { attrs: { system: 'postgres', statement: ORDERS, rows: 7 } })], 2),
    run('sync-orders', 'job', 50, [db1('j1', 10)], 3),
    run('sync-orders', 'job', 50, [db1('j2', 10, { error: 'deadlock detected: Process 21334 waits for ShareLock on transaction 705512' })], 4),
  ] } as never);
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'qsvc' };
  const row = (Q.queries(db, w) as Json[]).find((r) => r.statement === ORDERS)!;
  assert.equal(row.id, Q.queryId('qsvc', 'postgres', ORDERS), 'the list links to the page');
  assert.deepEqual([row.errors, row.failureRate], [1, 2.63], 'failures on the list');
  assert.notEqual(row.id, Q.queryId('qsvc', 'postgres', 'SELECT * FROM users'));
  const d = Q.queryDetail(db, w, row.id) as Json;
  assert.equal(d.found, true);
  assert.equal(d.statement, ORDERS);
  assert.equal(d.name, 'SELECT orders');
  assert.deepEqual([d.stats.calls, d.stats.failures, d.stats.total, d.stats.executions, d.stats.perExecution, d.stats.maxPerExecution], [38, 1, 106, 5, 7.6, 12]);
  assert.equal(d.stats.avg, Math.round((106 / 38) * 100) / 100);
  assert.deepEqual([d.stats.p50, d.stats.max], [2, 10], 'the ten collapsed calls count at 3ms each');
  assert.equal(d.nPlusOne, true);
  assert.equal(d.series.points.reduce((n: number, p: Json) => n + p.count, 0), 38, 'every call is in the chart');
  assert.equal(d.series.points.reduce((n: number, p: Json) => n + p.failed, 0), 1);
  assert.deepEqual(d.callers.map((c: Json) => [c.kind, c.name, c.calls, c.executions, c.perExecution, c.maxPerExecution, c.total, c.share, c.callShare, c.failures]), [
    ['http', 'GET /orders', 36, 3, 12, 12, 86, 28.7, 94.7, 0],
    ['job', 'sync-orders', 2, 2, 1, 1, 20, 20, 5.3, 1],
  ]);
  assert.deepEqual(d.slowest.slice(0, 2).map((x: Json) => [x.duration, x.caller, x.kind, x.failed, x.executionDuration]), [[10, 'sync-orders', 'job', true, 50], [10, 'sync-orders', 'job', false, 50]],
    'slowest first; equal durations newest first');
  assert.equal(d.slowest.length, 10);
  assert.ok(d.slowest.every((x: Json) => typeof x.execution === 'number'), 'each opens its execution');
  const op = Q.operation(db, w, { kind: 'http', name: 'GET /orders', service: 'qsvc' }) as Json;
  const linked = op.breakdown.find((b: Json) => b.name === 'SELECT orders');
  assert.deepEqual(linked.link, { to: 'query', id: row.id }, 'the route breakdown links to the query');
  assert.deepEqual(d.rows, { avg: 6, p95: 7, max: 7, reported: 2 }, 'rows over the calls that reported them');
  assert.deepEqual(d.errors.map((e: Json) => [e.kind, e.message, e.count]), [['deadlock', 'deadlock detected: Process ? waits for ShareLock on transaction ?', 1]]);
  assert.equal(Q.dbShares(db, w).get('qsvc\u0000GET /orders'), Math.round((95 / 300) * 1000) / 10, 'database share of the route: all its db time (orders and users) over the time of the executions');
  assert.equal((Q.operationsBy(db, w, 'http') as Json[]).find((o) => o.name === 'GET /orders')!.dbShare, Math.round((95 / 300) * 1000) / 10);
  assert.equal(Q.queryDetail(db, w, 'nope').found, false);
  assert.equal(Q.queryDetail(db, { from: now - 100 * 86400e3, to: now - 99 * 86400e3, service: null }, row.id).found, false, 'not in that window');
});

test('Prisma calls are queries of their own: their SQL is listed on their page, not again on the list; nothing is counted twice', () => {
  const at = now - 20 * 60e3;
  const FIND = 'SELECT "public"."User"."id" FROM "public"."User" WHERE "public"."User"."id" = ? LIMIT ?';
  const POSTS = 'SELECT "public"."Post"."id" FROM "public"."Post" WHERE "public"."Post"."userId" IN (?)';
  const RAW = 'SELECT count(*) FROM "Order"';
  const orm = (id: string, name: string, start: number, duration: number, more: Json = {}) => ({ id, parentId: 'r', name, kind: 'orm', start, duration, self: 1, attrs: { orm: 'prisma', statement: name, system: 'postgres' }, ...more });
  const sql = (id: string, parent: string, via: string, statement: string, start: number, duration: number, more: Json = {}) =>
    ({ id, parentId: parent, name: statement.includes('Post') ? 'SELECT Post' : 'SELECT User', kind: 'db', start, duration, self: duration, attrs: { system: 'postgres', statement, orm: 'prisma', via }, ...more });
  const req = (i: number, spans: Json[]) => one({ name: 'GET /users', kind: 'http', method: 'GET', route: '/users', ts: at + i * 60e3, duration: 100, sampled: true,
    spans: [{ id: 'r', parentId: null, name: 'root', kind: 'http', start: 0, duration: 100, self: 10 }, ...spans] });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'psvc', instance: 'p', environment: 'production' }, traces: [
    req(0, [orm('o1', 'User.findMany', 1, 30), sql('s1', 'o1', 'User.findMany', FIND, 2, 12), sql('s2', 'o1', 'User.findMany', POSTS, 15, 14),
      { id: 'raw', parentId: 'r', name: 'SELECT Order', kind: 'db', start: 40, duration: 6, self: 6, attrs: { system: 'postgres', statement: RAW } }]),
    req(1, [orm('o2', 'User.findMany', 1, 20), sql('s3', 'o2', 'User.findMany', FIND, 2, 8), sql('s4', 'o2', 'User.findMany', POSTS, 11, 8),
      ...Array.from({ length: 12 }, (_, k) => orm(`f${k}`, 'Post.findUnique', 30 + k * 3, 2)),
      { ...orm('bad', 'User.create', 80, 5), error: 'P2002 Unique constraint failed on the fields: (`email`)' }]),
    req(2, [{ id: 'dz', parentId: 'r', name: 'SELECT orders', kind: 'db', start: 1, duration: 4, self: 4, attrs: { system: 'postgres', statement: 'select "id" from "orders" where "id" = $1', orm: 'drizzle' } }]),
  ] } as never);
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'psvc' };
  const list = Q.queries(db, w) as Json[];
  assert.deepEqual(list.map((r) => [r.name, r.kind, r.orm, r.calls]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))), [
    ['Post.findUnique', 'orm', 'prisma', 12], ['SELECT Order', 'db', null, 1], ['SELECT orders', 'db', 'drizzle', 1], ['User.create', 'orm', 'prisma', 1], ['User.findMany', 'orm', 'prisma', 2],
  ], 'Prisma calls and the SQL nothing above ran; the Prisma calls\' own SQL is not listed again');
  const loop = list.find((r) => r.name === 'Post.findUnique')!;
  assert.equal(loop.nPlusOne, true, 'a Prisma call in a loop is an N+1');
  assert.equal(list.find((r) => r.name === 'User.create')!.errors, 1);

  const d = Q.queryDetail(db, w, list.find((r) => r.name === 'User.findMany')!.id) as Json;
  assert.deepEqual([d.found, d.kind, d.orm, d.statement, d.stats.calls], [true, 'orm', 'prisma', 'User.findMany', 2]);
  assert.deepEqual(d.sql.map((x: Json) => [x.name, x.statement, x.calls, x.total, x.share]), [
    ['SELECT Post', POSTS, 2, 22, 52.4], ['SELECT User', FIND, 2, 20, 47.6],
  ], 'the SQL it runs, costliest first, with its share');
  assert.equal(d.sql[0].id, Q.queryId('psvc', 'postgres', POSTS));
  assert.equal((Q.queryDetail(db, w, d.sql[0].id) as Json).found, true, 'each statement still has a page');
  const create = Q.queryDetail(db, w, list.find((r) => r.name === 'User.create')!.id) as Json;
  assert.deepEqual(create.errors.map((e: Json) => [e.kind, e.message]), [['unique', 'P2002 Unique constraint failed on the fields: (`email`)']], 'Prisma\'s code survives grouping');
  assert.equal(Q.errorKind('P2025 An operation failed because it depends on one or more records that were required but not found.'), 'not found');
  assert.equal(Q.errorKind("P1001 Can't reach database server at `db:5432`"), 'connection');
  assert.equal(Q.errorKind('SQLITE_BUSY: database is locked'), 'lock wait');
  assert.equal(Q.errorKind('NOT NULL constraint failed: User.email'), 'not null');

  // In database: the SQL's time, not the Prisma call's on top of it.
  const share = Q.dbShares(db, w).get('psvc\u0000GET /users');
  assert.equal(share, Math.round(((12 + 14 + 6 + 8 + 8 + 4) / 300) * 1000) / 10, "the SQL's 52ms over three requests");
  const op = Q.operation(db, w, { kind: 'http', name: 'GET /users', service: 'psvc' }) as Json;
  assert.deepEqual(op.breakdown.find((b: Json) => b.name === 'User.findMany').link, { to: 'query', id: list.find((r) => r.name === 'User.findMany')!.id }, 'the route links to the Prisma call');
});

test('outbound: endpoints with ids replaced, status classes, a page per host with callers and slowest calls', () => {
  assert.equal(Q.endpointTemplate('https://api.stripe.com/v1/payment_intents/pi_3NxA9bC2eZvKYlo2abcd/confirm'), '/v1/payment_intents/:id/confirm');
  assert.equal(Q.endpointTemplate('https://x.io/users/42/orders/7c9e6679-7425-40de-944b-e07fc1f90ae7?expand=1'), '/users/:id/orders/:id');
  assert.equal(Q.endpointTemplate('https://x.io/v2/taxes'), '/v2/taxes');
  assert.equal(Q.endpointTemplate('https://x.io/blobs/9f86d081884c7d659a2feaa0c55ad015'), '/blobs/:id');
  assert.equal(Q.endpointTemplate('https://x.io/api/payment_intents_list'), '/api/payment_intents_list', 'words stay words');
  const at = now - 20 * 60e3;
  const call = (id: string, url: string, duration: number, status: number | null, more: Json = {}) => ({ id, parentId: 'r', name: `${url.startsWith('GET') ? 'GET' : 'POST'} pay.example`, kind: 'http', start: 1, duration, self: duration,
    attrs: { host: 'pay.example', url: url.replace(/^(GET|POST) /, ''), ...(status == null ? {} : { status }) }, ...more });
  const run = (name: string, kind: string, dur: number, spans: Json[], i: number) => one({ name, kind, ts: at + i * 60e3, duration: dur, sampled: true,
    spans: [{ id: 'r', parentId: null, name: 'root', kind: 'http', start: 0, duration: dur, self: 1 }, ...spans], ...(kind === 'http' ? { method: 'POST', route: '/checkout' } : { path: null }) });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'osvc', instance: 'o', environment: 'production' }, traces: [
    run('POST /checkout', 'http', 400, [call('a', 'POST https://pay.example/v1/intents', 100, 200), call('b', 'POST https://pay.example/v1/intents/pi_3AbCdEfGh12345/confirm', 150, 200)], 0),
    run('POST /checkout', 'http', 400, [call('c', 'POST https://pay.example/v1/intents', 100, 200), call('d', 'POST https://pay.example/v1/intents/pi_3ZyXwVuT98765/confirm', 120, 402)], 1),
    run('POST /checkout', 'http', 300, [call('e', 'POST https://pay.example/v1/intents', 30, 429)], 2),
    run('sync-pay', 'job', 6000, [call('f', 'GET https://pay.example/v1/balance', 5000, null, { error: 'connect ETIMEDOUT' }), call('g', 'GET https://pay.example/v1/balance', 200, 503, { error: 'HTTP 503' })], 3),
  ] } as never);
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'osvc' };
  const row = (Q.outbound(db, w) as Json[]).find((r) => r.host === 'pay.example')!;
  assert.deepEqual([row.id, row.calls, row.errors, row.s4xx, row.s5xx, row.rateLimited, row.network], [Q.outboundId('osvc', 'pay.example'), 7, 2, 2, 1, 1, 1]);
  const d = Q.outboundDetail(db, w, row.id) as Json;
  assert.equal(d.found, true);
  assert.equal(d.host, 'pay.example');
  assert.deepEqual([d.stats.calls, d.stats.failures, d.stats.executions, d.stats.max], [7, 2, 4, 5000]);
  assert.deepEqual(d.statuses.byStatus, { 200: 3, 402: 1, 429: 1, 503: 1 });
  assert.deepEqual([d.statuses.s2xx, d.statuses.s4xx, d.statuses.s5xx, d.statuses.rateLimited, d.statuses.network], [3, 2, 1, 1, 1]);
  assert.deepEqual(d.endpoints.map((e: Json) => [e.method, e.path, e.calls, e.failures, e.s4xx, e.total]), [
    ['GET', '/v1/balance', 2, 2, 0, 5200],
    ['POST', '/v1/intents/:id/confirm', 2, 0, 1, 270],
    ['POST', '/v1/intents', 3, 0, 1, 230],
  ]);
  assert.deepEqual(d.callers.map((c: Json) => [c.kind, c.name, c.calls, c.executions, c.failures]), [['job', 'sync-pay', 2, 1, 2], ['http', 'POST /checkout', 5, 3, 0]]);
  assert.deepEqual(d.slowest.slice(0, 2).map((x: Json) => [x.duration, x.detail, x.status, x.failed, x.caller]), [[5000, 'GET /v1/balance', null, true, 'sync-pay'], [200, 'GET /v1/balance', 503, true, 'sync-pay']]);
  const op = Q.operation(db, w, { kind: 'http', name: 'POST /checkout', service: 'osvc' }) as Json;
  assert.deepEqual(op.breakdown.find((b: Json) => b.kind === 'http').link, { to: 'outbound', id: row.id }, 'the route breakdown links to the host');
  assert.deepEqual(d.errors.map((e: Json) => e.kind).sort(), ['server error', 'timeout']);
  assert.equal(Q.outboundDetail(db, w, 'nope').found, false);
});

test('call errors: grouped by message with values taken out, and named by kind', () => {
  assert.equal(Q.errorShape('deadlock detected: Process 21334 waits for ShareLock on transaction 705512'), 'deadlock detected: Process ? waits for ShareLock on transaction ?');
  assert.equal(Q.errorShape("Duplicate entry 'ann@x.io' for key 'users.email'"), "Duplicate entry '?' for key 'users.email'", 'the key name stays');
  assert.equal(Q.errorShape('Key (email)=(ann@x.io) already exists.'), 'Key (email)=(?) already exists.');
  assert.equal(Q.errorShape('connect ECONNREFUSED 10.0.3.7:5432'), 'connect ECONNREFUSED ?');
  assert.deepEqual(['deadlock detected', 'Lock wait timeout exceeded; try restarting transaction', 'canceling statement due to statement timeout', 'connect ETIMEDOUT',
    'duplicate key value violates unique constraint "invoices_order_id_key"', 'insert or update on table "items" violates foreign key constraint "fk"',
    'connect ECONNREFUSED 10.0.0.1:5432', 'syntax error at or near "FORM"', 'HTTP 503', 'something odd'].map(Q.errorKind),
  ['deadlock', 'lock wait', 'timeout', 'timeout', 'unique', 'foreign key', 'connection', 'syntax', 'server error', 'other']);
});

test('gRPC: its own tab, code names on the method and host pages, the call on its execution; MongoDB error kinds', () => {
  const at = now - 25 * 60e3;
  const call = (code: number, i: number, outCode: number | null) => one({
    name: 'GRPC inv.Stock/Reserve', method: 'GRPC', route: '/inv.Stock/Reserve', path: '/inv.Stock/Reserve', ts: at + i * 1000, duration: 10,
    status: [200, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401][code], failed: code === 14, sampled: true,
    rpc: { system: 'grpc', service: 'inv.Stock', method: 'Reserve', type: 'unary', code, messagesIn: 1, messagesOut: code ? 0 : 1 },
    spans: [{ id: 'r', parentId: null, name: 'root', kind: 'http', start: 0, duration: 10, self: 1 },
      ...(outCode == null ? [] : [{ id: 'g', parentId: 'r', name: 'GRPC pricing:50051', kind: 'http', start: 1, duration: 4, self: 4, attrs: { host: 'pricing:50051', url: '/pricing.Price/Quote', method: 'GRPC', status: outCode === 0 ? 200 : 503, rpcCode: outCode }, ...(outCode ? { error: 'gRPC UNAVAILABLE: no healthy upstream' } : {}) }])],
  });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'gsvc', instance: 'g', environment: 'production' }, traces: [call(0, 0, 0), call(0, 1, 0), call(9, 2, 14), call(14, 3, null)] } as never);
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'gsvc' };
  assert.deepEqual((Q.operationsBy(db, w, 'http', 'grpc') as Json[]).map((o) => o.name), ['GRPC inv.Stock/Reserve']);
  assert.equal((Q.operationsBy(db, w, 'http', 'http') as Json[]).length, 0, 'not on the HTTP tab');
  assert.equal(Q.protocolOf('GRPC'), 'grpc');
  const op = Q.operation(db, w, { kind: 'http', name: 'GRPC inv.Stock/Reserve', service: 'gsvc' }) as Json;
  assert.deepEqual(op.rpcCodes, { OK: 2, FAILED_PRECONDITION: 1, UNAVAILABLE: 1 });
  assert.equal(op.stats.failed, 1, 'only UNAVAILABLE failed');
  const ex = Q.execution(db, op.executions.find((e: Json) => e.status === 400).id) as Json;
  assert.deepEqual(ex.execution.rpc, { system: 'grpc', service: 'inv.Stock', method: 'Reserve', type: 'unary', code: 9, messagesIn: 1, messagesOut: 0 });
  const host = (Q.outbound(db, w) as Json[]).find((h) => h.host === 'pricing:50051')!;
  const d = Q.outboundDetail(db, w, host.id) as Json;
  assert.deepEqual(d.rpcCodes, { OK: 2, UNAVAILABLE: 1 });
  assert.deepEqual(d.endpoints.map((e: Json) => [e.method, e.path, e.calls, e.failures]), [['GRPC', '/pricing.Price/Quote', 3, 1]]);
  assert.equal(d.slowest[0].rpcCode != null, true);
  assert.deepEqual(d.errors.map((e: Json) => [e.kind, e.message]), [['server error', 'gRPC UNAVAILABLE: no healthy upstream']]);
  assert.equal(Q.errorKind('E11000 duplicate key error collection: shop.users index: email_1 dup key: { email: "a@b.io" }'), 'unique');
  assert.equal(Q.errorShape('E11000 duplicate key error collection: shop.users index: email_1 dup key: { email: "a@b.io" }'), 'E11000 duplicate key error collection: shop.users index: email_1 dup key: { ? }', 'the index name stays');
  assert.equal(Q.errorKind('gRPC DEADLINE_EXCEEDED: deadline'), 'timeout');
});

test('user sessions: split after 30 minutes, numbered from the oldest, latest 4 replayed', () => {
  const t0 = now - 6 * 3600e3;
  // Seven sessions: gaps of exactly 30 minutes stay in a session, longer gaps start a new one.
  const at = [0, 10, 40, 75, 76, 120, 200, 260, 291, 330].map((m) => t0 + m * 60e3);
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'edge', instance: 'e', environment: 'production' }, traces:
    at.map((ts, i) => one({ name: 'GET /s', method: 'GET', route: '/s', ts, userId: 'sess@x.io', failed: i === 3, status: i === 3 ? 500 : 200 })) } as never);
  const w: Q.Window = { from: now - 7 * 3600e3, to: now, service: null };
  const u = Q.user(db, w, 'sess@x.io');
  assert.equal(u.sessionCount, 7);
  assert.equal(u.actionCount, 10);
  assert.equal(u.failedCount, 1);
  assert.equal(u.lastSeen, at[at.length - 1]);
  assert.deepEqual(u.sessions.map((s: Json) => [s.n, s.actions, s.items.length]), [[7, 1, 1], [6, 1, 1], [5, 1, 1], [4, 1, 1]]);
  const all = Q.userSessions(db, w, 'sess@x.io');
  assert.deepEqual(all.sessions.map((s: Json) => [s.n, s.start, s.end, s.actions, s.failed]), [
    [7, at[9], at[9], 1, 0], [6, at[8], at[8], 1, 0], [5, at[7], at[7], 1, 0], [4, at[6], at[6], 1, 0], [3, at[5], at[5], 1, 0], [2, at[3], at[4], 2, 1], [1, at[0], at[2], 3, 0]]);
  assert.equal(all.session, null);
  const two = Q.userSessions(db, w, 'sess@x.io', 2).session!;
  assert.deepEqual(two.items.map((a: Json) => a.ts), [at[4], at[3]]);
  // Last seen is not limited to the window.
  assert.equal(Q.user(db, { from: t0 - 3600e3, to: t0 - 1, service: null }, 'sess@x.io').lastSeen, at[9]);
});

test('tenants: set by the app, else the email domain; per user and grouped', () => {
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'tenants' };
  const at = now - 30 * 60e3;
  const tr = (userId: string | null, tenantId: string | null, failed = false) => one({ name: 'GET /t', method: 'GET', route: '/t', ts: at, userId, tenantId, failed, status: failed ? 500 : 200 });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'tenants', instance: 't', environment: 'production' }, traces: [
    tr('ann@gmail.com', 'org_a'), tr('ann@gmail.com', 'org_a', true), tr('bob@corp.io', 'org_a'), // one tenant, two domains
    tr('cy@corp.io', null), tr('cy@corp.io', null), // no tenant: its domain
    tr('dee@corp.io', 'org_b'), tr(null, 'org_b'), // a tenant's request without a user counts for it
    tr('svc-42', null), // neither
  ] } as never);
  const groups = Q.users(db, w, { groupBy: 'tenant' }).map((r: Json) => [r.tenant, r.guessed, r.users, r.calls, r.failed]);
  assert.deepEqual(groups, [['org_a', false, 2, 3, 1], ['corp.io', true, 1, 2, 0], ['org_b', false, 1, 2, 0], ['(no tenant)', true, 1, 1, 0]]);
  assert.deepEqual(Q.users(db, w, { groupBy: 'customer' }), Q.users(db, w, { groupBy: 'tenant' }), "'customer' still works");
  const byUser = Object.fromEntries(Q.users(db, w).map((r: Json) => [r.userId, [r.tenant, r.tenantGuessed]]));
  assert.deepEqual(byUser, { 'ann@gmail.com': ['org_a', false], 'bob@corp.io': ['org_a', false], 'cy@corp.io': ['corp.io', true], 'dee@corp.io': ['org_b', false], 'svc-42': [null, false] });
  assert.deepEqual([Q.user(db, w, 'ann@gmail.com').tenants, Q.user(db, w, 'ann@gmail.com').tenantGuessed], [['org_a'], false]);
  assert.deepEqual([Q.user(db, w, 'cy@corp.io').tenants, Q.user(db, w, 'cy@corp.io').tenantGuessed], [['corp.io'], true]);
  assert.deepEqual(Q.tenantsOfErrors([{ user_id: 'a@x.io', tenant_id: 'org_a' }, { user_id: 'b@x.io', tenant_id: null }, { user_id: 'c', tenant_id: null }, { user_id: 'd@y.io', tenant_id: 'org_a' }]), [{ name: 'org_a', guessed: false }, { name: 'x.io', guessed: true }]);
});

const round2 = (v: number) => Math.round(v * 100) / 100;

test('tenant page: KPIs against the previous period and all tenants, operations, users, errors', () => {
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'tenant-page' };
  const at = now - 20 * 60e3, before = now - 80 * 60e3;
  const tr = (ts: number, name: string, userId: string | null, tenantId: string | null, duration: number, failed = false) =>
    one({ name, method: 'GET', route: name.slice(4), ts, userId, tenantId, duration, failed, status: failed ? 500 : 200 });
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'tenant-page', instance: 't', environment: 'production' }, traces: [
    tr(at, 'GET /a', 'a1@x.io', 'acme', 10), tr(at, 'GET /a', 'a1@x.io', 'acme', 20, true), tr(at, 'GET /b', 'a2@x.io', 'acme', 30), tr(at, 'GET /b', null, 'acme', 40),
    tr(at, 'GET /a', 'g1@y.io', null, 5), tr(at, 'GET /a', 'g2@y.io', null, 5), // guessed tenant y.io
    tr(before, 'GET /a', 'a1@x.io', 'acme', 10), tr(before, 'GET /a', 'a1@x.io', 'acme', 10), // previous period
  ] } as never);
  const t = Q.tenant(db, w, 'acme');
  assert.deepEqual([t.kpis.requests, t.kpis.prevRequests, t.kpis.failed, t.kpis.failureRate, t.kpis.prevFailureRate], [4, 2, 1, 25, 0]);
  assert.equal(t.kpis.p95, 40);
  assert.equal(t.kpis.allFailureRate, round2((1 / 6) * 100), 'all tenants: requests with a user or a tenant');
  assert.equal(t.kpis.allFailed, 1);
  assert.equal(t.kpis.allP95, 40);
  assert.deepEqual([t.kpis.users, t.kpis.prevUsers], [2, 1]);
  assert.deepEqual(t.operations.map((o: Json) => [o.name, o.kind, o.calls, o.failed, o.p95]), [['GET /a', 'http', 2, 1, 20], ['GET /b', 'http', 2, 0, 40]]);
  assert.deepEqual(t.users.map((u: Json) => [u.userId, u.calls, u.failed]), [['a1@x.io', 2, 1], ['a2@x.io', 1, 0]]);
  assert.equal(t.lastSeen, at);
  assert.equal(t.series.points.reduce((n: number, p: Json) => n + p.count, 0), 4);
  const g = Q.tenant(db, w, 'y.io', true);
  assert.deepEqual([g.kpis.requests, g.kpis.users, g.guessed], [2, 2, true]);
  assert.equal(Q.tenant(db, w, 'y_io', true).kpis.requests, 0, 'the domain is matched literally');
});

test('metric cards: counter sums (window and all time), gauge latest per series summed, summary average', () => {
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'metric-cards' };
  const t1 = now - 30 * 60e3, t2 = now - 10 * 60e3, old = now - 5 * 3600e3;
  ingest({ sdk: { name: 't', version: '0' }, service: { id: 'metric-cards', instance: 'm', environment: 'production' }, traces: [], metrics: [
    { ts: old, name: 'mc.orders', type: 'counter', labels: {}, value: 100, count: 1 },
    { ts: t1, name: 'mc.orders', type: 'counter', labels: { ch: 'web' }, value: 3, count: 1 },
    { ts: t2, name: 'mc.orders', type: 'counter', labels: { ch: 'app' }, value: 4, count: 1 },
    { ts: t1, name: 'mc.pool', type: 'gauge', labels: { i: 'a' }, value: 5, count: 1 },
    { ts: t2, name: 'mc.pool', type: 'gauge', labels: { i: 'a' }, value: 7, count: 1 },
    { ts: t1, name: 'mc.pool', type: 'gauge', labels: { i: 'b' }, value: 2, count: 1 },
    { ts: t1, name: 'mc.render', type: 'summary', labels: {}, value: 0, count: 2, sum: 30 },
    { ts: t2, name: 'mc.render', type: 'summary', labels: {}, value: 0, count: 3, sum: 70 },
  ] } as never);
  const cards = Object.fromEntries(Q.metricCards(db, w).map((c: Json) => [c.name, c]));
  assert.deepEqual([cards['mc.orders'].type, cards['mc.orders'].value, cards['mc.orders'].lifetime, cards['mc.orders'].series], ['counter', 7, 107, 2]);
  assert.deepEqual([cards['mc.pool'].value, cards['mc.pool'].last], [9, t2], 'newest reading of each series, summed');
  assert.deepEqual([cards['mc.render'].value, cards['mc.render'].observations], [20, 5]);
  assert.equal(cards['mc.orders'].spark.reduce((n: number, p: Json) => n + (p.value || 0), 0), 7);
  assert.deepEqual(cards['mc.orders'].services, ['metric-cards']);
});

test('gauge kinds: instances and series combine as the gauge says (sum, average, highest); none sums', () => {
  const w: Q.Window = { from: now - 3600e3, to: now, service: 'gauge-kinds' };
  const t = now - 10 * 60e3;
  const send = (instance: string, v: { ratio: number; pool: number; peak: number; plain: number }) => ingest({
    sdk: { name: 't', version: '0' }, service: { id: 'gauge-kinds', instance, environment: 'production' }, traces: [], metrics: [
      { ts: t, name: 'gk.hit_ratio', type: 'gauge', kind: 'ratio', labels: {}, value: v.ratio, count: 1 },
      { ts: t, name: 'gk.pool', type: 'gauge', kind: 'additive', labels: {}, value: v.pool, count: 1 },
      { ts: t, name: 'gk.rss_peak', type: 'gauge', kind: 'peak', labels: {}, value: v.peak, count: 1 },
      { ts: t, name: 'gk.plain', type: 'gauge', labels: {}, value: v.plain, count: 1 },
      { ts: t, name: 'gk.bogus', type: 'gauge', kind: 'nonsense', labels: {}, value: 1, count: 1 },
    ] } as never);
  send('a', { ratio: 0.7, pool: 8, peak: 300, plain: 2 });
  send('b', { ratio: 0.8, pool: 8, peak: 410, plain: 3 });
  const cards = Object.fromEntries(Q.metricCards(db, w).map((c: Json) => [c.name, c]));
  assert.deepEqual(['gk.hit_ratio', 'gk.pool', 'gk.rss_peak', 'gk.plain'].map((n) => [cards[n].kind, cards[n].value]),
    [['ratio', 0.75], ['additive', 16], ['peak', 410], [null, 5]]);
  assert.equal(cards['gk.bogus'].kind, null, 'an unknown kind is not stored');
  const series = (n: string) => Q.metricSeries(db, w, n).series[0].points.filter((p: Json) => p.value != null).map((p: Json) => p.value);
  assert.deepEqual([series('gk.hit_ratio'), series('gk.pool'), series('gk.rss_peak'), series('gk.plain')], [[0.75], [16], [410], [5]], 'the chart combines the instances too');
  assert.equal(Q.metricsList(db, w).find((m: Json) => m.name === 'gk.hit_ratio')?.kind, 'ratio');
});

test('an older database gets tenant_id in its window index, under the same name', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'obz-idx-'));
  const file = join(dir, 'old.db');
  const old = new Db(file);
  old.raw.exec('DROP INDEX traces_window');
  old.raw.exec('CREATE INDEX traces_window ON traces(kind, ts, duration, failed, status, service, name, method, env, queue_wait, user_id, sampled)');
  old.close();
  const db2 = new Db(file);
  const sql = (db2.raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'traces_window'").get() as { sql: string }).sql;
  assert.match(sql, /tenant_id/);
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test('release numbers per version are the same', () => {
  for (const r of Q.releases(db, { from: now - 6 * 3600e3, to: now, service: null }) as Json[]) {
    const rows = db.all<{ duration: number; status: number | null; ts: number }>("SELECT duration, status, ts FROM traces WHERE service = ? AND version IS ? AND kind = 'http'", r.service, r.version);
    const d = rows.map((x) => x.duration).sort(asc);
    const s5 = rows.filter((x) => (x.status ?? 0) >= 500).length;
    assert.equal(r.stats.requests, rows.length);
    assert.equal(r.stats.s5xx, s5);
    assert.equal(r.stats.p95, round(percentile(d, 95)));
    assert.equal(r.stats.avg, avg(d));
  }
});

// ---------------------------------------------------------------- per-version totals kept at ingest

import { retention } from '../dist/db.js';
import { pruneSpanTrees } from '../dist/usage.js';

/** What 0.15 computed from the raw tables, for every version. */
function versionsFromRaw(d: Db) {
  const versions = d.all(`SELECT service, version, MIN(ts) first, MAX(ts) last, SUM(kind = 'http') http_n, MIN(CASE WHEN kind = 'http' THEN ts END) http_first,
    MAX(CASE WHEN kind = 'http' THEN ts END) http_last, SUM(sampled = 1) sampled_n FROM traces WHERE version IS NOT NULL GROUP BY service, version ORDER BY service, version`);
  const profile = new Map<string, { calls: number; us: number }>();
  for (const r of d.all<Json>('SELECT service, version, kind, name, statement, host, count, self FROM spans WHERE version IS NOT NULL')) {
    const k = `${r.service}|${r.version}|${r.kind === 'db' ? `query|${r.statement || r.name}` : r.kind === 'http' ? `outbound|${r.host || r.name}` : `method|${r.name}`}`;
    const p = profile.get(k) ?? { calls: 0, us: 0 };
    p.calls += r.count; p.us += Math.round(r.self * 1000);
    profile.set(k, p);
  }
  return { versions, profile: [...profile.entries()].sort(([a], [b]) => (a < b ? -1 : 1)) };
}
function versionsKept(d: Db) {
  return {
    versions: d.all('SELECT service, version, first, last, http_n, http_first, http_last, sampled_n FROM trace_versions ORDER BY service, version'),
    profile: d.all<Json>('SELECT service, version, key, calls, self_us FROM version_profile ORDER BY service, version, key')
      .map((r) => [`${r.service}|${r.version}|${r.key}`, { calls: r.calls, us: r.self_us }] as [string, { calls: number; us: number }]).sort(([a], [b]) => (a < b ? -1 : 1)),
  };
}

test('version totals kept at ingest equal the raw tables, through retention and span pruning', async () => {
  const d = new Db(':memory:');
  const t0 = Math.floor(Date.now() / 60000) * 60000;
  await generate(createIngest(d), { hours: 30, rpm: 20, now: t0, release: t0 - 20 * 3600e3, staging: true });
  assert.deepEqual(versionsKept(d), versionsFromRaw(d), 'after ingest');
  retention(d, 1, t0); // drops the oldest 6 hours
  assert.ok(d.get<Json>('SELECT COUNT(*) n FROM traces WHERE ts < ?', t0 - 86400e3)!.n === 0);
  assert.deepEqual(versionsKept(d), versionsFromRaw(d), 'after retention');
  pruneSpanTrees(d, t0 + 7 * 86400e3 - 12 * 3600e3); // fast successes older than 12 hours lose their spans
  assert.deepEqual(versionsKept(d), versionsFromRaw(d), 'after pruning span trees');
  retention(d, 0, t0 + 3600e3); // everything
  assert.deepEqual(versionsKept(d), { versions: [], profile: [] }, 'all gone');
});

test('a database from before 0.16 gets its version totals on upgrade', async () => {
  const d = new Db(':memory:');
  await generate(createIngest(d), { hours: 4, rpm: 20, now, staging: true });
  const want = versionsKept(d);
  d.exec("DELETE FROM trace_versions; DELETE FROM version_profile; DELETE FROM settings WHERE k = 'versions_backfill'");
  (d as unknown as { migrate(): void }).migrate();
  assert.deepEqual(versionsKept(d), want);
  assert.deepEqual(versionsKept(d), versionsFromRaw(d));
});

// ---------------------------------------------------------------- a route's span breakdown from per-minute totals

function breakdownFromSpans(d: Db, w: Q.Window, name: string, service?: string) {
  const cond = ['operation = ?', 'ts >= ?', 'ts <= ?'];
  const args: Array<string | number> = [name, w.from, w.to];
  if (w.service) { cond.push('service = ?'); args.push(w.service); }
  if (service) { cond.push('service = ?'); args.push(service); }
  if (w.env) { cond.push('env = ?'); args.push(w.env); }
  return d.all<Json>(`SELECT name, kind, COUNT(*) calls, SUM(count) execs, SUM(CAST(ROUND(self * 1000) AS INTEGER)) / 1000.0 self, SUM(CAST(ROUND(duration * 1000) AS INTEGER)) / 1000.0 total,
    COUNT(DISTINCT trace_row) traces FROM spans WHERE ${cond.join(' AND ')} GROUP BY name, kind ORDER BY self DESC, name, kind LIMIT 15`, ...args)
    .map((b) => ({ name: b.name, kind: b.kind, calls: b.calls, execs: b.execs, self: round(b.self), total: round(b.total), traces: b.traces }));
}

test('a route\'s breakdown from per-minute totals equals summing its spans, through retention and pruning', async () => {
  const d = new Db(':memory:');
  const t0 = Math.floor(Date.now() / 60000) * 60000;
  await generate(createIngest(d), { hours: 30, rpm: 20, now: t0, release: t0 - 20 * 3600e3, staging: true });
  const check = (label: string) => {
    for (const [wl, w] of [
      ['hour', { from: t0 - 3600e3, to: t0, service: null }], ['odd edges', { from: t0 - 7777e3 + 31, to: t0 - 4321, service: null }],
      ['inside one minute', { from: t0 - 600e3 + 5, to: t0 - 600e3 + 50000, service: null }], ['staging', { from: t0 - 6 * 3600e3, to: t0, service: null, env: 'staging' }],
      ['one app, 30 h', { from: t0 - 30 * 3600e3, to: t0, service: 'shop-api' }],
    ] as [string, Q.Window][]) {
      for (const o of operations(d, w, 'http').slice(0, 6)) {
        const got = (Q.operation(d, w, { kind: 'http', name: o.name, service: o.service }) as Json).breakdown.map(({ perExec: _p, avgSelf: _a, link: _l, ...b }: Json) => b);
        assert.deepEqual(got, breakdownFromSpans(d, w, o.name, o.service), `${label}, ${wl}: ${o.name}`);
      }
    }
  };
  check('after ingest');
  retention(d, 1, t0 - 17); // a cutoff in the middle of a minute
  check('after retention');
  pruneSpanTrees(d, t0 + 7 * 86400e3 - 12 * 3600e3);
  check('after pruning span trees');
});

// ---------------------------------------------------------------- the window cache

test('cached slots give the same numbers, and a late or deleted execution is seen', async () => {
  const d = new Db(':memory:');
  const t0 = Math.floor(Date.now() / 60000) * 60000;
  await generate(createIngest(d), { hours: 3, rpm: 40, now: t0, staging: true });
  const w: Q.Window = { from: t0 - 2 * 3600e3 + 12345, to: t0 - 1, service: null };
  const fresh = () => {
    const s = scope(w);
    const http = d.all<TimedRow>(`SELECT ts, duration, failed, status FROM traces WHERE kind = 'http' AND ${s.sql}`, ...s.args);
    return { kpis: stats(http), series: series(http, w), ops: byKey(operations(d, w, 'http')) };
  };
  const got = () => {
    const ov = Q.overview(d, w) as Json;
    return { kpis: { requests: ov.kpis.requests, p95: ov.kpis.p95, p99: ov.kpis.p99, avg: ov.kpis.avg }, series: ov.series, ops: byKey(Q.operations(d, w, 'http') as Json[]) };
  };
  const check = (label: string) => {
    const g = got();
    const f = fresh();
    assert.deepEqual(g.kpis, { requests: f.kpis.calls, p95: f.kpis.p95, p99: f.kpis.p99, avg: f.kpis.avg }, `${label}: totals`);
    assert.deepEqual(g.series, f.series, `${label}: chart`);
    assert.deepEqual(g.ops, f.ops, `${label}: routes`);
  };
  const before = Q.cacheStats.hits;
  check('first read');
  check('from the cache');
  assert.ok(Q.cacheStats.hits > before, 'the second read used cached slots');
  // A late batch lands in the middle of the window, in a slot that is cached.
  createIngest(d)({ sdk: { name: 't', version: '0' }, service: { id: 'shop-api', instance: 'a', environment: 'production' }, traces: [
    { traceId: 'f'.repeat(32), spanId: '2'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /late', method: 'GET', route: '/late', path: '/late', status: 500, ts: t0 - 3600e3, duration: 99999, failed: true, sampled: false },
  ] } as never);
  check('after a late execution');
  retention(d, (t0 - (t0 - 5400e3)) / 86400e3, t0); // deletes everything older than 90 minutes
  check('after retention');
});
