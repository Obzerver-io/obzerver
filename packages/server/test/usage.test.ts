import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { countEvents, dayKey, monthKey } from '../dist/usage.js';

type Json = Record<string, any>;
let seq = 0;
const id = () => (++seq).toString(16).padStart(32, '0');

/** One request: three of the app's own methods, a database query and an outbound call. */
const request = (o: { status?: number; duration?: number; ts?: number } = {}) => {
  const t = id();
  const status = o.status ?? 200;
  return {
    traceId: t, spanId: t.slice(16), parentSpanId: null, kind: 'http', name: 'GET /orders', method: 'GET', route: '/orders', path: '/orders',
    status, ts: o.ts ?? Date.now(), duration: o.duration ?? 40, userId: null, failed: status >= 500, errorClass: null, fingerprint: null, errorMessage: null,
    queue: null, queueWait: null, attempt: null, sampled: true,
    spans: [
      { id: 'r', parentId: null, name: 'GET /orders', kind: 'request', start: 0, duration: 40, self: 2 },
      { id: 'a', parentId: 'r', name: 'OrdersService.list', kind: 'function', start: 1, duration: 30, self: 5 },
      { id: 'b', parentId: 'a', name: 'OrdersService.price', kind: 'function', start: 2, duration: 10, self: 10 },
      { id: 'c', parentId: 'a', name: 'Cache.get', kind: 'custom', start: 12, duration: 3, self: 3 },
      { id: 'd', parentId: 'a', name: 'SELECT', kind: 'db', start: 15, duration: 8, self: 8, attrs: { system: 'pg', statement: 'SELECT 1' } },
      { id: 'e', parentId: 'a', name: 'GET api.example.com', kind: 'http', start: 24, duration: 5, self: 5, attrs: { host: 'api.example.com' } },
    ],
  };
};
const payload = (traces: Json[], extra: Json = {}) => ({
  sdk: { name: '@obzerver/node', version: '0.18.4-alpha01' },
  service: { id: 'shop', version: '1.0.0', instance: 'shop:1', environment: 'production' },
  traces, errors: [], logs: [], runtime: [{ ts: Date.now(), cpu: 5, rss: 1e8, heapUsed: 5e7, heapTotal: 8e7 }], ...extra,
});
const sevenEvents = () => payload([request()], {
  logs: [{ ts: Date.now(), level: 'info', message: 'one' }, { ts: Date.now(), level: 'warn', message: 'two' }],
  errors: [{ ts: Date.now(), class: 'Boom', message: 'boom', fingerprint: 'fp1', handled: true, operation: 'GET /orders' }],
});

async function server() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-usage-')), 'o.db');
  const srv = await createServer({ dbFile: file, defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const send = (p: unknown) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: p as never });
  const get = async (url: string) => (await srv.app.inject({ url })).json() as Json;
  const put = (body: Json) => srv.app.inject({ method: 'PUT', url: '/api/usage', payload: body });
  /** Pretend the month (or today) already has this many events. */
  const used = (n: number, day = dayKey(Date.now())) => {
    srv.db.run('DELETE FROM usage_daily');
    srv.db.run("INSERT INTO usage_daily(day, service, env, requests, billed) VALUES(?, 'shop', 'production', ?, ?)", day, n, n);
    srv.usage.invalidate();
  };
  const firstOfMonth = `${monthKey(Date.now())}-01`;
  return { srv, send, get, put, used, firstOfMonth };
}

test('events add up the way NestJS Observe counts them', () => {
  // A request through three of your own methods, two log lines and one error: seven events.
  assert.deepEqual(countEvents(sevenEvents() as never), { requests: 1, jobs: 0, errors: 1, logs: 2, spans: 3 });
  // Collapsed sibling spans count once per call; jobs count as job runs.
  const job = { ...request(), kind: 'job', spans: [{ id: 'r', parentId: null, kind: 'job' }, { id: 'x', parentId: 'r', kind: 'function', count: 4 }] };
  assert.deepEqual(countEvents(payload([job]) as never), { requests: 0, jobs: 1, errors: 0, logs: 0, spans: 4 });
});

test('Self-hosted meters everything and limits nothing', async () => {
  const { srv, send, get } = await server();
  const r = await send(sevenEvents());
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().usage, 'unlimited');
  const u = await get('/api/usage');
  assert.equal(u.plan.id, 'self-hosted');
  assert.equal(u.included, null);
  assert.equal(u.used, 7);
  assert.deepEqual(u.kinds, { requests: 1, jobs: 0, errors: 1, logs: 2, spans: 3 });
  assert.equal(u.byProject[0].apps[0].service, 'shop');
  assert.equal(u.byProject[0].apps[0].env, 'production');
  assert.equal((await get('/api/meta')).usage.state, 'unlimited');
  assert.equal((await srv.app.inject({ url: '/api/logs?range=3600000' })).statusCode, 200);
  await srv.app.close();
});

test('Free: no logs, alerts or SLOs; paced, then reduced, then refused', async () => {
  const { srv, send, get, put, used } = await server();
  assert.equal((await put({ plan: 'free' })).statusCode, 200);
  const meta = await get('/api/meta');
  assert.deepEqual(meta.usage.features, { logs: false, alerts: false, slos: false });
  for (const url of ['/api/logs?range=3600000', '/api/alerts', '/api/simple/alerts', '/api/slos']) {
    const r = await srv.app.inject({ url });
    assert.equal(r.statusCode, 402, url);
    assert.match(r.json().error, /Free plan/);
  }

  // Logs are not collected (and not counted) on Free.
  await send(sevenEvents());
  let u = await get('/api/usage');
  assert.equal(u.kinds.logs, 0);
  assert.equal(u.used, 5);
  assert.equal(u.dropped, 2);
  assert.equal(srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM logs')!.n, 0);

  const spansOf = (traceId: string) => srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM spans WHERE trace_id = ?', traceId)!.n;

  // Past 30k events in a day: most waterfalls pause; server errors and slow requests keep theirs.
  used(30_000);
  assert.equal((await get('/api/usage')).state, 'paced');
  const fast = request();
  const slow = request({ duration: 1500 });
  const failed = request({ status: 500 });
  assert.equal((await send(payload([fast, slow, failed]))).json().usage, 'paced');
  assert.equal(spansOf(fast.traceId), 0);
  assert.equal(spansOf(slow.traceId), 5);
  assert.equal(spansOf(failed.traceId), 5);

  // Past the 300k allowance: charts stay live, most traces arrive without spans.
  used(300_000);
  u = await get('/api/usage');
  assert.equal(u.state, 'reduced');
  const later = request();
  assert.equal((await send(payload([later]))).statusCode, 200);
  assert.equal(spansOf(later.traceId), 0);
  assert.ok(srv.db.get('SELECT 1 FROM traces WHERE trace_id = ?', later.traceId));

  // At 600k: refused with 429 until the next period, and dropped.
  used(600_000);
  const refused = await send(payload([request()]));
  assert.equal(refused.statusCode, 429);
  assert.ok(Number(refused.headers['retry-after']) > 0);
  assert.match(refused.json().error, /refused until the 1st/);
  assert.equal((await get('/api/usage')).state, 'refused');
  await srv.app.close();
});

test('Pro: overage within spend controls, unbilled server errors while paused, thresholds', async () => {
  const { srv, send, get, put, used } = await server();
  await put({ plan: 'pro', thresholds: [50, 80, 100], notify: '' });
  assert.equal((await srv.app.inject({ url: '/api/logs?range=3600000' })).statusCode, 200);
  assert.equal((await srv.app.inject({ url: '/api/slos' })).statusCode, 402);
  let u = await get('/api/usage');
  assert.equal(u.plan.retentionDays, 30);
  assert.equal(u.spikeProtection.on, true);

  // Past the allowance with no budget: overage is collected (spike protection off for this part).
  await put({ spikeProtection: false });
  used(25_000_000);
  assert.equal((await send(payload([request()]))).json().usage, 'overage');
  u = await get('/api/usage');
  assert.equal(u.overage, 4);
  assert.deepEqual(u.notified.map((n: Json) => n.pct), [50, 80, 100]);

  // A $0 budget collects nothing beyond the allowance, except server errors and failed jobs (unbilled).
  await put({ budget: 0 });
  const ok = request();
  const boom = request({ status: 503 });
  const r = await send(payload([ok, boom], {
    errors: [{ ts: Date.now(), class: 'Boom', message: 'boom', fingerprint: 'fp2', handled: false, operation: 'GET /orders' }],
    logs: [{ ts: Date.now(), level: 'info', message: 'dropped' }],
  }));
  assert.equal(r.json().usage, 'paused');
  assert.ok(!srv.db.get('SELECT 1 FROM traces WHERE trace_id = ?', ok.traceId));
  assert.ok(srv.db.get('SELECT 1 FROM traces WHERE trace_id = ?', boom.traceId));
  assert.ok(srv.db.get("SELECT 1 FROM errors WHERE fingerprint = 'fp2'"));
  assert.ok(!srv.db.get("SELECT 1 FROM logs WHERE message = 'dropped'"));
  u = await get('/api/usage');
  assert.equal(u.state, 'paused');
  assert.match(u.reason, /budget is 0/);
  assert.equal(u.unbilled, 5);
  assert.equal(u.dropped, 5);

  // Pause and resume by hand.
  await put({ budget: null });
  assert.equal((await get('/api/usage')).state, 'overage');
  await srv.app.inject({ method: 'POST', url: '/api/usage/pause' });
  assert.match((await get('/api/usage')).reason, /by hand/);
  await srv.app.inject({ method: 'POST', url: '/api/usage/resume' });
  assert.equal((await get('/api/usage')).state, 'overage');
  await srv.app.close();
});

test('Spike protection pauses overage when the pace would pass the limit', async () => {
  const { srv, send, get, put, used } = await server();
  // At $1,000,000 per million events, NestJS's $50 rule is 50 events.
  await put({ plan: 'pro', overageRate: 1e6 });
  used(25_000_000);
  const batch = payload(Array.from({ length: 20 }, () => request()));
  assert.equal((await send(batch)).json().usage, 'paused');
  let u = await get('/api/usage');
  assert.match(u.reason, /Spike protection/);
  assert.ok(u.spikeProtection.tripped);
  // Resume: overage collects again, and spike protection stays off until the 1st.
  await srv.app.inject({ method: 'POST', url: '/api/usage/resume' });
  assert.equal((await send(batch)).json().usage, 'overage');
  u = await get('/api/usage');
  assert.equal(u.spikeProtection.resumed, true);
  await srv.app.close();
});

test('Plans set retention; past 7 days only slow or failed executions keep their waterfall', async () => {
  const { srv, send, get, put } = await server();
  await put({ plan: 'pro' });
  const day = 86400000;
  const oldFast = request({ ts: Date.now() - 8 * day });
  const oldFailed = request({ ts: Date.now() - 8 * day, status: 500 });
  const oldSlow = request({ ts: Date.now() - 8 * day, duration: 2500 });
  const expired = request({ ts: Date.now() - 31 * day });
  await send(payload([oldFast, oldFailed, oldSlow, expired]));
  await srv.runRetention();
  const spans = (t: Json) => srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM spans WHERE trace_id = ?', t.traceId)!.n;
  assert.equal(spans(oldFast), 0);
  assert.ok(srv.db.get('SELECT 1 FROM traces WHERE trace_id = ? AND sampled = 0', oldFast.traceId), 'the execution itself stays');
  assert.equal(spans(oldFailed), 5);
  assert.equal(spans(oldSlow), 5);
  assert.ok(!srv.db.get('SELECT 1 FROM traces WHERE trace_id = ?', expired.traceId), 'past 30 days is gone');
  assert.equal((await get('/api/settings')).retentionDays, 30);

  await put({ plan: 'free' });
  assert.equal((await get('/api/settings')).retentionDays, 3);
  await srv.runRetention();
  assert.equal(srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM traces')!.n, 0);
  await srv.app.close();
});

test('Settings are validated; MCP has get_usage and respects plan features', async () => {
  const { srv, put } = await server();
  assert.equal((await put({ plan: 'gold' })).statusCode, 400);
  assert.equal((await put({ thresholds: [10, 20, 30, 40, 50, 60] })).statusCode, 400);
  assert.equal((await put({ budget: -1 })).statusCode, 400);
  const ent = (await put({ plan: 'enterprise', enterprise: { included: 5e9, retentionDays: 400 } })).json();
  assert.equal(ent.included, 5e9);
  assert.equal(ent.plan.retentionDays, 400);

  await put({ plan: 'free' });
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const call = async (name: string) => (await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } } })).json().result;
  const usage = await call('get_usage');
  assert.equal(usage.isError, false);
  assert.equal(JSON.parse(usage.content[0].text).plan.id, 'free');
  const logs = await call('search_logs');
  assert.equal(logs.isError, true);
  assert.match(logs.content[0].text, /Free plan/);
  await srv.app.close();
});

test('OBZERVER_PLAN picks the plan on first start, and upgrades backfill usage', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-usage-')), 'o.db');
  const a = await createServer({ dbFile: file, defaultKey: 'k', alertIntervalMs: 1e9, port: 0, plan: 'scale' });
  assert.equal(a.usage.plan().id, 'scale');
  await a.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: sevenEvents() as never });
  // Lose the counts, as if the data came from before 0.12: the next start rebuilds them from what is stored.
  a.db.run('DELETE FROM usage_daily');
  a.db.run("DELETE FROM settings WHERE k = 'usage_backfill'");
  await a.app.close();
  const b = await createServer({ dbFile: file, defaultKey: 'k', alertIntervalMs: 1e9, port: 0, plan: 'free' });
  assert.equal(b.usage.plan().id, 'scale', 'a stored plan wins over OBZERVER_PLAN');
  assert.equal(b.usage.report().used, 7);
  await b.app.close();
});
