// The app's own 429s (who is limited, and whether it looks like abuse or a limit that is too tight), the 429
// column on Requests, the tenant and user KPIs, the 429 alert rules, and connection-pool waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();
const trace = (name: string, status: number, userId: string | null, ts: number, spans: Json[] = []) => {
  const id = (++seq).toString(16).padStart(32, '0');
  return { traceId: id, spanId: id.slice(16), parentSpanId: null, kind: 'http', name, method: name.split(' ')[0], route: name.split(' ')[1], path: name.split(' ')[1], status,
    ts, duration: 5, userId, failed: status >= 500, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: spans.length > 0,
    spans: spans.map((s, i) => ({ id: `${id.slice(16, 28)}${String(i).padStart(4, '0')}`, parentId: id.slice(16), start: 0, self: s.duration, count: 1, error: null, ...s })) };
};

test('429s: abuse vs a limit too tight, per route, tenant and user, and the alert', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const send = async (traces: Json[]) => assert.equal((await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' },
    payload: { sdk: { name: '@obzerver/node', version: '0.22.0' }, service: { id: 'shop', version: '1.0.0', instance: 'shop:1' }, traces, errors: [], logs: [], runtime: [] } })).statusCode, 200);
  const t0 = now - 20 * 60000;
  // POST /login: one bot makes almost every 429. GET /feed: 30 users each limited once or twice.
  await send([
    ...Array.from({ length: 60 }, (_, i) => trace('POST /login', 429, i < 57 ? 'bot@hooli.xyz' : `u${i}@acme.io`, t0 + i * 1000)),
    ...Array.from({ length: 40 }, (_, i) => trace('POST /login', 200, `u${i % 20}@acme.io`, t0 + i * 1000)),
    ...Array.from({ length: 45 }, (_, i) => trace('GET /feed', 429, `reader${i % 30}@globex.com`, t0 + i * 1000)),
    ...Array.from({ length: 300 }, (_, i) => trace('GET /feed', 200, `reader${i % 60}@globex.com`, t0 + i * 1000)),
  ]);
  const get = async (url: string) => (await srv.app.inject({ url })).json() as Json;
  const W = `from=${now - 3600e3}&to=${now}`;

  const login = await get(`/api/ratelimited?${W}&name=${encodeURIComponent('POST /login')}&op_service=shop`);
  assert.equal(login.limited, 60);
  assert.equal(login.share, 60);
  assert.equal(login.verdict, 'abuse');
  assert.deepEqual(login.topUsers[0], { userId: 'bot@hooli.xyz', limited: 57, tenant: 'hooli.xyz' });
  assert.equal(login.series.points.reduce((a: number, p: Json) => a + p.limited, 0), 60);

  const feed = await get(`/api/ratelimited?${W}&name=${encodeURIComponent('GET /feed')}&op_service=shop`);
  assert.equal(feed.verdict, 'too_tight');
  assert.equal(feed.users, 30);
  assert.equal(feed.usersCalling, 60);

  const all = await get(`/api/ratelimited?${W}`);
  assert.equal(all.limited, 105);
  assert.equal(all.verdict, 'mixed');
  assert.deepEqual(all.routes.map((r: Json) => r.name), ['POST /login', 'GET /feed']);

  const ops = await get(`/api/operations?${W}&kind=http`) as Json[];
  assert.equal(ops.find((o) => o.name === 'POST /login')!.s429, 60);

  const tenant = await get(`/api/tenants/globex.com?${W}&guessed=1`);
  assert.equal(tenant.kpis.rateLimited, 45);
  const user = await get(`/api/users/${encodeURIComponent('bot@hooli.xyz')}?${W}`);
  assert.equal(user.rateLimited, 57);
  assert.equal(user.rateLimitedShare, 100);

  // Alert rules: share of requests limited, and distinct users limited.
  const rule = async (type: string, params: Json) => (await srv.app.inject({ method: 'POST', url: '/api/alerts', payload: { name: type, type, params, channels: [{ type: 'inapp' }] } })).json() as Json;
  await rule('rate_limited', { threshold: 10, windowMin: 60 });
  await rule('rate_limited_users', { threshold: 25, windowMin: 60 });
  await srv.alerts.evaluate(now);
  const firing = (await get('/api/alerts') as Json).rules.filter((r: Json) => r.state === 'firing' && r.type.startsWith('rate_limited')).map((r: Json) => r.type).sort();
  assert.deepEqual(firing, ['rate_limited', 'rate_limited_users']);
  await srv.app.close();
});

test('connection pools: waits per pool, share of requests that waited, routes that waited most', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const wait = (ms: number, waiting: number) => ({ name: 'connection wait (postgres)', kind: 'pool', duration: ms, attrs: { system: 'postgres', waiting, size: 10, inUse: 10, reason: 'queued' } });
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.22.0' }, service: { id: 'shop', version: '1.0.0', instance: 'shop:1' }, errors: [], logs: [], runtime: [],
    traces: [
      ...Array.from({ length: 6 }, (_, i) => trace('GET /orders', 200, null, now - 60000 - i * 1000, [wait(100 + i * 50, i)])),
      ...Array.from({ length: 2 }, (_, i) => trace('GET /cart', 200, null, now - 60000 - i * 1000, [wait(20, 1)])),
      ...Array.from({ length: 12 }, (_, i) => trace('GET /cart', 200, null, now - 60000 - i * 1000)),
    ],
  } });
  const pools = (await srv.app.inject({ url: `/api/pools?from=${now - 3600e3}&to=${now}` })).json() as Json[];
  assert.equal(pools.length, 1);
  const p = pools[0];
  assert.deepEqual([p.name, p.system, p.waits, p.maxQueued, p.size, p.max], ['connection wait (postgres)', 'postgres', 8, 5, 10, 350]);
  assert.equal(p.share, 40, '8 of 20 requests waited');
  assert.deepEqual(p.operations.map((o: Json) => o.name), ['GET /orders', 'GET /cart']);
  await srv.app.close();
});
