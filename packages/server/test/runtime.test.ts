// Profiler view: memory and CPU utilization against the right limits, CPU time, several instances, and the previous window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
const MB = 1048576;

test('the Profiler measures utilization against the tighter limit and sums an app across instances', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const now = Date.now();
  const sample = (instance: string, ts: number, o: Json = {}) => ({
    ts, cpu: 50, rss: 400 * MB, heapUsed: 100 * MB, heapTotal: 150 * MB, external: 0, elDelayP50: 10, elDelayP99: 20, elDelayMax: 40, elu: 30, gcCount: 2, gcMs: 5,
    handles: 10, inflight: 1, cpuUser: 6000, cpuSystem: 1500, intervalMs: 15000, cores: 8, cpuLimit: 2, heapLimit: 1000 * MB, memLimit: 500 * MB, ...o,
  });
  const runtime = [
    // Previous hour: lighter.
    ...Array.from({ length: 20 }, (_, i) => sample('a', now - 2 * 3600e3 + i * 150e3, { heapUsed: 80 * MB, cpu: 20 })),
    // This hour, instance a: RSS 400 of a 500 MB container (80%) is tighter than heap 100 of 1000 MB (10%).
    ...Array.from({ length: 20 }, (_, i) => sample('a', now - 3600e3 + i * 150e3)),
    // Instance b: no container limit, so heap 300 of 1000 MB (30%) counts; CPU 50% of one core with 8 cores.
    ...Array.from({ length: 20 }, (_, i) => sample('b', now - 3600e3 + i * 150e3, { heapUsed: 300 * MB, memLimit: null, cpuLimit: null })),
  ];
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.8.2' }, service: { id: 'api', version: '1', instance: 'x' }, runtime } });
  assert.equal(r.statusCode, 200);
  // Ingest takes the instance from the batch; give the second half its own instance.
  srv.db.run("UPDATE runtime SET instance = CASE WHEN heap_used = ? THEN 'b' ELSE 'a' END", 300 * MB);

  const v = (await srv.app.inject({ method: 'GET', url: `/api/runtime/view?service=api&from=${now - 3600e3}&to=${now}` })).json();
  const p = v.points.find((x: Json) => x.instances === 2)!;
  assert.equal(p.heapUsed, 400, 'memory is the app footprint: summed across instances');
  assert.equal(p.rss, 800);
  assert.equal(p.memUtil, 80, 'utilization is the busiest instance, against its tighter limit');
  assert.equal(p.memBasis, 'container');
  assert.equal(p.cpuUtil, 25, '50% of one core with a 2-core quota');
  assert.equal(p.cpuUser, 800, 'user CPU ms per second, both instances');
  assert.equal(p.cpuSystem, 200);

  const a = v.instances.find((x: Json) => x.instance === 'a')!;
  const b = v.instances.find((x: Json) => x.instance === 'b')!;
  assert.deepEqual([a.memUtil, a.memBasis, a.cpuUtil, a.memLimitMb, a.heapLimitMb], [80, 'container', 25, 500, 1000]);
  assert.deepEqual([b.memUtil, b.memBasis, b.cpuUtil], [30, 'heap', 6.3]);

  // Per instance, for the comparison charts.
  assert.deepEqual(v.byInstance.map((x: Json) => x.instance).sort(), ['a', 'b']);
  assert.equal(v.byInstance.find((x: Json) => x.instance === 'a').points[0].memUtil, 80);
  assert.equal(v.byInstance.find((x: Json) => x.instance === 'b').points[0].memUtil, 30);

  const one = (await srv.app.inject({ method: 'GET', url: `/api/runtime/view?service=api&instance=b&from=${now - 3600e3}&to=${now}` })).json();
  assert.ok(one.points.every((x: Json) => x.instances === 1 && x.memBasis === 'heap'));

  assert.ok(v.prev, 'the previous hour has samples');
  assert.ok(v.summary.heapUsed > v.prev.heapUsed);
  assert.ok(v.summary.cpuUtil > v.prev.cpuUtil);

  // Samples from an older SDK carry no limits: utilization is unknown, not guessed.
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.7.0' }, service: { id: 'old', version: '1', instance: 'o' }, runtime: [{ ts: now - 60e3, cpu: 40, rss: MB, heapUsed: MB, heapTotal: MB, external: 0, elDelayP50: 1, elDelayP99: 2, elDelayMax: 3, elu: 4, gcCount: 0, gcMs: 0, handles: 1, inflight: 0 }] } });
  const old = (await srv.app.inject({ method: 'GET', url: `/api/runtime/view?service=old&from=${now - 3600e3}&to=${now}` })).json();
  assert.deepEqual([old.points[0].memUtil, old.points[0].cpuUtil, old.points[0].cpuUser], [null, null, null]);
  assert.equal(old.prev, null, 'nothing before this window: no comparison');
  await srv.app.close();
});

test('a release whose heap keeps climbing is a regression, with the runtime compared across the boundary', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const now = Date.now();
  let seq = 0;
  const send = (version: string, from: number, hours: number, heap: (h: number) => number, cpu: number) => {
    const n = Math.round(hours * 60);
    const traces = Array.from({ length: n }, (_, i) => ({
      traceId: (++seq).toString(16).padStart(32, '0'), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /items', method: 'GET', route: '/items', path: '/items',
      status: 200, ts: from + i * 60000, duration: 20, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false,
    }));
    const runtime = Array.from({ length: n }, (_, i) => ({
      ts: from + i * 60000, cpu, rss: (200 + heap(i / 60)) * MB, heapUsed: heap(i / 60) * MB, heapTotal: 300 * MB, external: 0, elDelayP50: 10, elDelayP99: 15, elDelayMax: 20, elu: 10,
      gcCount: 1, gcMs: 1, handles: 5, inflight: 0, cpuUser: 1, cpuSystem: 1, intervalMs: 60000, cores: 4, cpuLimit: null, heapLimit: 2000 * MB, memLimit: null,
    }));
    return srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.18.4-alpha02' }, service: { id: 'api', version, instance: 'h:1' }, traces, runtime } });
  };
  await send('1.0.0', now - 6 * 3600e3, 3, () => 100 + Math.random(), 20);
  await send('1.1.0', now - 3 * 3600e3, 2.9, (h) => 100 + 25 * h, 20); // +25 MB per hour

  const v = (await srv.app.inject({ method: 'GET', url: '/api/releases/api/1.1.0' })).json();
  assert.equal(v.verdict, 'regression');
  assert.match(v.summary, /Memory leak: Heap grows 2\d(\.\d)? MB\/hour per instance since 1\.1\.0 \(1\.0\.0: /);
  assert.ok(v.evidence.some((e: Json) => e.type === 'memory_leak'));
  assert.ok(Math.abs(v.runtime.heapGrowth - 25) < 1);
  assert.ok(Math.abs(v.previousRuntime.heapGrowth) < 1);
  assert.equal(v.runtime.cpuUtil, 5, '20% of one core with 4 cores');
  await srv.app.close();
});
