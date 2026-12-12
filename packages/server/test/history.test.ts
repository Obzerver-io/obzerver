// Long-term memory: roll-ups, compaction, baselines, season-aware alerts, and how they reach the API and MCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap, retention, getSetting } from '../dist/db.js';
import { HOUR, DAY, WEEK, histAdd, quantile, rollup, rollHour, compact, baseline, history, band, rebuild } from '../dist/history.js';
import { createServer } from '../dist/server.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

type Json = Record<string, any>;
const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;
const exact = (v: number[], q: number) => { const s = [...v].sort((a, b) => a - b); return s[Math.ceil((q / 100) * s.length) - 1]; };

let seq = 0;
/** Raw request rows, as ingest would have stored them. */
function requests(db: Db, { at, n, ms, failEvery = 0, name = 'POST /checkout', service = 'shop', version = '1.0.0', spread = 50 * 60000 }:
  { at: number; n: number; ms: number | ((i: number) => number); failEvery?: number; name?: string; service?: string; version?: string; spread?: number }) {
  db.tx(() => {
    for (let i = 0; i < n; i++) {
      const d = typeof ms === 'function' ? ms(i) : ms;
      const failed = failEvery && i % failEvery === 0 ? 1 : 0;
      const ts = at + Math.floor((i / Math.max(1, n)) * spread);
      const id = db.run(`INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed) VALUES(?, ?, ?, 'http', ?, ?, ?, ?, ?)`,
        (++seq).toString(16).padStart(32, '0'), service, version, name, failed ? 500 : 200, d, ts, failed).lastId;
      db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, duration, self, count, error, system) VALUES(?, ?, ?, 'GET', 'db', ?, ?, ?, 3, 0, 'redis')`, id, 't', service, ts, 6, 6);
    }
  });
}

test('histograms keep percentiles within ~5% after merging', () => {
  let s = 1;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const values = Array.from({ length: 5000 }, () => Math.exp(3 + rnd() * 4)); // 20ms .. 1s, skewed
  const h = {};
  for (const v of values) histAdd(h, v);
  for (const q of [50, 95, 99]) {
    const want = exact(values, q);
    const got = quantile(h, q)!;
    assert.ok(Math.abs(got - want) / want < 0.06, `p${q}: ${got} vs ${want}`);
  }
});

test('roll-ups summarise raw data, are idempotent, wait for late data, and outlive retention', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = floorHour(Date.now()) + 20 * 60000;
  const h = floorHour(now) - 3 * HOUR;
  const durations = (i: number) => 40 + (i % 50) * 8; // 40..432ms
  requests(db, { at: h, n: 200, ms: durations, failEvery: 20 });
  requests(db, { at: floorHour(now), n: 10, ms: 50 }); // current hour: not finished, not rolled up
  db.run("INSERT INTO errors(ts, service, version, fingerprint, handled) VALUES(?, 'shop', '1.0.0', 'fp1', 0)", h + 1000);
  db.run("INSERT INTO runtime(ts, service, instance, cpu, rss, el_p99, elu) VALUES(?, 'shop', 'i', 30, 1e8, 12, 0.2)", h + 1000);

  rollup(db, now);
  const op = db.get<Json>("SELECT * FROM history WHERE series = 'op' AND t = ?", h)!;
  assert.equal(op.n, 200);
  assert.equal(op.failed, 10);
  const all = Array.from({ length: 200 }, (_, i) => durations(i));
  assert.equal(Math.round(op.sum), all.reduce((a, b) => a + b, 0));
  const p95 = quantile(JSON.parse(op.hist), 95, op.max)!;
  assert.ok(Math.abs(p95 - exact(all, 95)) / exact(all, 95) < 0.06);
  assert.equal(op.version, '1.0.0');
  const dep = db.get<Json>("SELECT * FROM history WHERE series = 'dep' AND t = ?", h)!;
  assert.deepEqual([dep.kind, dep.name, dep.n], ['db', 'redis', 600], 'batched spans count each call');
  assert.equal(db.get<Json>("SELECT n FROM history WHERE series = 'err' AND name = 'fp1'")!.n, 1);
  assert.equal(JSON.parse(db.get<Json>("SELECT x FROM history WHERE series = 'rt'")!.x).cpu, 30);
  assert.equal(db.get<Json>('SELECT COUNT(*) n FROM history WHERE t = ?', floorHour(now))!.n, 0, 'the running hour waits');

  rebuild(db, h, now); // rolling the same hours again replaces them, never double-counts
  assert.equal(db.get<Json>("SELECT n FROM history WHERE series = 'op' AND t = ?", h)!.n, 200);

  retention(db, 0);
  assert.equal(db.get<Json>('SELECT COUNT(*) n FROM traces WHERE ts < ?', h + HOUR)!.n, 0, 'raw data gone');
  const hist = history(db, { kind: 'http', days: 2 }, now) as Json;
  assert.equal(hist.points.reduce((a: number, p: Json) => a + p.calls, 0), 200, 'history still has it');
  assert.equal(hist.versions[0].version, '1.0.0');
});

test('first run backfills from the oldest raw data; compaction merges old hours into days', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = Date.now();
  const day = Math.floor((now - 100 * DAY) / DAY) * DAY; // older than the 90 hourly days
  requests(db, { at: day + 2 * HOUR, n: 50, ms: 100 });
  requests(db, { at: day + 9 * HOUR, n: 50, ms: (i) => (i < 45 ? 100 : 1000) });
  requests(db, { at: now - 500 * DAY, n: 5, ms: 10, name: 'GET /ancient' }); // beyond the 400 kept days
  assert.equal(getSetting(db, 'history_until'), null);
  // Backfill is bounded per call; keep calling like the background job would.
  for (let i = 0; i < 400 && floorHour(Number(getSetting(db, 'history_until')) || 0) < floorHour(now) - HOUR; i++) rollup(db, now, 200);
  assert.ok(db.get<Json>("SELECT COUNT(*) n FROM history WHERE res = 'h' AND t >= ? AND t < ?", day, day + DAY)!.n >= 2);

  for (let i = 0; i < 20; i++) compact(db, { hourlyDays: 90, days: 400 }, now);
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM history WHERE res = 'h' AND t < ?", now - 91 * DAY)!.n, 0);
  const d = db.get<Json>("SELECT * FROM history WHERE res = 'd' AND series = 'op' AND t = ? AND name = 'POST /checkout'", day)!;
  assert.equal(d.n, 100, 'two hours merged into the day');
  assert.ok(quantile(JSON.parse(d.hist), 99, d.max)! > 900, 'the slow tail survives merging');
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM history WHERE name = 'GET /ancient'")!.n, 0, 'older than the kept days: dropped');
});

test('baselines: same hour on earlier weeks, else earlier days, else honestly unknown', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = Date.now();
  const at = floorHour(now) - 2 * HOUR + 15 * 60000;
  const H = floorHour(at);
  assert.equal(baseline(db, { series: 'op', kind: 'http' }, at).basis, null);

  // Same hour on 3 earlier days, quieter; then the same hour on 4 earlier weeks: the 09:00 rush.
  for (let k = 1; k <= 3; k++) requests(db, { at: H - k * DAY, n: 20, ms: 100 });
  rebuild(db, H - 30 * DAY, now);
  let b = baseline(db, { series: 'op', kind: 'http' }, at);
  assert.equal(b.basis, 'day');
  assert.equal(b.callsPerHour!.expected, 20);

  for (let k = 1; k <= 4; k++) requests(db, { at: H - k * WEEK, n: 120, ms: (i) => 160 + (i % 10) * 4 + k });
  rebuild(db, H - 30 * DAY, now);
  b = baseline(db, { series: 'op', kind: 'http', service: 'shop', name: 'POST /checkout' }, at);
  assert.equal(b.basis, 'week');
  assert.equal(b.samples, 4);
  assert.equal(b.callsPerHour!.expected, 120);
  assert.ok(Math.abs(b.p50!.expected - 180) / 180 < 0.08, `p50 ${b.p50!.expected}`);
  assert.ok(b.p95!.low < b.p95!.expected && b.p95!.high > b.p95!.expected);
  assert.match(b.description, /same weekday over the last 4 weeks/);

  // Chart band: one baseline per hour, the expected count scaled to the bucket size.
  const starts = [H, H + 15 * 60000, H + HOUR];
  const pts = band(db, { series: 'op', kind: 'http' }, starts, 15 * 60000)!;
  assert.equal(pts[0].calls!.expected, 30);
  assert.equal(pts[2].basis, null, 'an hour with no history has no band');
});

test('anomaly alerts ignore the jump that happens at this hour every week, and still fire on a new one', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const db = srv.db;
  const now = Date.now();
  const at = floorHour(now) - 4 * HOUR + 40 * 60000;
  const H = floorHour(at);
  // The 3 hours before: fast. This hour: slow, on each of the last 5 weeks, so slow is normal now.
  requests(db, { at: H - 3 * HOUR, n: 600, ms: 100, spread: 3 * HOUR });
  for (let k = 1; k <= 5; k++) requests(db, { at: H - k * WEEK, n: 200, ms: (i) => 760 + (i % 9) * 10 });
  for (let k = 1; k <= 5; k++) requests(db, { at: H - k * WEEK - HOUR, n: 200, ms: 100 });
  requests(db, { at: H + 25 * 60000, n: 120, ms: 800, spread: 15 * 60000 }); // the window being judged
  rollup(db, now, 10000);
  const r = await srv.app.inject({ method: 'POST', url: '/api/alerts', payload: { name: 'Latency anomaly', type: 'p95_latency', params: { mode: 'anomaly', windowMin: 15, threshold: 0, minRequests: 10 }, channels: [{ type: 'inapp' }] } });
  const id = r.json().id;
  const state = () => db.get<Json>('SELECT state FROM alert_rules WHERE id = ?', id)!.state;

  await srv.alerts.evaluate(at);
  assert.equal(state(), 'ok', 'slow at this hour every week: not an anomaly');

  // Turn seasonality off: the same reading fires, because it jumped versus the last 3 hours.
  db.run("UPDATE alert_rules SET params = json_set(params, '$.seasonal', json('false')) WHERE id = ?", id);
  await srv.alerts.evaluate(at);
  assert.equal(state(), 'firing');

  // Seasonal again, at an hour that is usually fast: fires, and says what is usual.
  db.run("UPDATE alert_rules SET params = json_set(params, '$.seasonal', json('true')), state = 'ok' WHERE id = ?", id);
  const H2 = H - HOUR;
  requests(db, { at: H2 - 3 * HOUR, n: 600, ms: 100, spread: 3 * HOUR });
  requests(db, { at: H2 + 25 * 60000, n: 120, ms: 800, spread: 15 * 60000 });
  await srv.alerts.evaluate(H2 + 40 * 60000);
  assert.equal(state(), 'firing');
  const msg = db.get<Json>('SELECT message FROM alert_events WHERE rule_id = ? ORDER BY id DESC LIMIT 1', id)!.message;
  const usual = Number(/usual for this hour: ~([\d.]+)/.exec(msg)?.[1]);
  assert.ok(usual > 80 && usual < 130, msg);
  await srv.app.close();
});

test('the API, the dashboard data and MCP expose what is normal and the long-term history', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0, historyDays: 400, plus: UNLIMITED_PLAN });
  const db = srv.db;
  const now = Date.now();
  const H = floorHour(now) - HOUR;
  for (let k = 1; k <= 3; k++) requests(db, { at: H - k * WEEK, n: 60, ms: 180, version: '1.0.0' });
  requests(db, { at: H - 20 * DAY, n: 30, ms: 900, failEvery: 3, version: '0.9.0', name: 'GET /legacy' });
  requests(db, { at: H, n: 40, ms: 400, version: '1.1.0', spread: 30 * 60000 });
  rollup(db, now, 10000);
  retention(db, 7); // raw data older than 7 days is gone; the roll-ups remain

  const op = (await srv.app.inject({ method: 'GET', url: `/api/operation?name=${encodeURIComponent('POST /checkout')}&service=shop&range=${3 * HOUR}` })).json();
  assert.equal(op.usual.thisHour.basis, null, 'the current hour has no weekly history in this setup');
  const b = (await srv.app.inject({ method: 'GET', url: `/api/baseline?name=${encodeURIComponent('POST /checkout')}&service=shop&at=${H + 1000}` })).json();
  assert.equal(b.thisHour.basis, 'week');
  assert.equal(b.thisHour.p50.expected > 160 && b.thisHour.p50.expected < 200, true);

  const ex = db.get<Json>('SELECT id FROM traces WHERE ts >= ? ORDER BY ts LIMIT 1', H)!.id;
  const e = (await srv.app.inject({ method: 'GET', url: `/api/executions/${ex}` })).json();
  assert.equal(e.usual.basis, 'week');
  assert.ok(e.usual.vsUsualP95 >= 2, 'a 400ms call is about 2× the usual 180ms');
  const prompt = (await srv.app.inject({ method: 'GET', url: `/api/executions/${ex}/prompt` })).json().prompt;
  assert.match(prompt, /Usual for this hour: p95/);

  const ov = (await srv.app.inject({ method: 'GET', url: `/api/overview?range=${6 * HOUR}` })).json();
  assert.ok(Array.isArray(ov.band) && ov.band.some((p: Json) => p.basis === 'week'));

  const settings = (await srv.app.inject({ method: 'GET', url: '/api/settings' })).json();
  assert.equal(settings.history.days, 400);
  assert.equal(settings.history.hourlyDays, 90);
  assert.ok(settings.history.rows > 0);

  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = async (name: string, args: Json) => {
    const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return JSON.parse(r.json().result.content[0].text);
  };
  const tools = (await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json().result.tools.map((t: Json) => t.name);
  assert.ok(tools.includes('get_baseline') && tools.includes('get_history'));
  const mb = await mcp('get_baseline', { name: 'POST /checkout', service: 'shop', at: new Date(H + 1000).toISOString() });
  assert.equal(mb.thisHour.basis, 'week');
  const redis = await mcp('get_baseline', { kind: 'db', name: 'redis', at: new Date(H + 1000).toISOString() });
  assert.equal(redis.thisHour.basis, 'week', 'dependencies have baselines too');
  const mh = await mcp('get_history', { days: 30 });
  const legacy = mh.versions.find((v: Json) => v.version === '0.9.0');
  assert.ok(legacy, 'a release from 20 days ago, long after its raw data was deleted');
  assert.equal(legacy.calls, 30);
  assert.equal(legacy.failureRate, 33.33);
  const errs = await mcp('get_history', { kind: 'errors', days: 30 });
  assert.ok(Array.isArray(errs.points));
  await srv.app.close();
});

test('windows past raw retention are answered from roll-ups plus raw data; changes compare with what is usual', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const db = srv.db;
  const now = Date.now();
  const day = (k: number) => floorHour(now) - k * DAY - 3 * HOUR;
  // Four earlier weeks of the same traffic, then the last day raw.
  for (let k = 1; k <= 28; k++) requests(db, { at: day(k), n: 40, ms: (i) => 100 + (i % 4) * 50 });
  requests(db, { at: day(20), n: 10, ms: 2000, name: 'GET /report', failEvery: 2 });
  rollup(db, now, 100000);
  retention(db, 7);
  // Arriving now, in the hour that is not rolled up yet.
  requests(db, { at: floorHour(now), n: 40, ms: (i) => 100 + (i % 4) * 50, spread: Math.max(0, now - floorHour(now) - 1000) });

  // 30 days: 28 rolled-up days (their raw data deleted) plus raw rows of the current hour.
  const q = `from=${now - 30 * DAY}&to=${now}`;
  const ops = (await srv.app.inject({ method: 'GET', url: `/api/operations?kind=http&${q}` })).json() as Json[];
  const checkout = ops.find((o) => o.name === 'POST /checkout')!;
  assert.equal(checkout.fromHistory, true);
  assert.equal(checkout.calls, 28 * 40 + 40, 'roll-ups and raw data, nothing counted twice');
  assert.deepEqual([checkout.method, checkout.route], ['POST', '/checkout']);
  const report = ops.find((o) => o.name === 'GET /report')!;
  assert.deepEqual([report.calls, report.failureRate], [10, 50]);
  assert.ok(Math.abs(report.p95 - 2000) / 2000 < 0.06);

  const op = (await srv.app.inject({ method: 'GET', url: `/api/operation?name=${encodeURIComponent('GET /report')}&service=shop&${q}` })).json();
  assert.equal(op.stats.calls, 10, 'the route page counts its history too');
  assert.ok(op.fromHistory);

  const ov = (await srv.app.inject({ method: 'GET', url: `/api/overview?${q}` })).json();
  assert.ok(ov.fromHistory);
  assert.equal(ov.kpis.requests, 28 * 40 + 40 + 10);
  assert.equal(ov.series.points.reduce((a: number, p: Json) => a + p.count, 0), ov.kpis.requests);

  // 6 days: the window before it is older than the raw data, so it is not a comparison; the usual is.
  const ov6 = (await srv.app.inject({ method: 'GET', url: `/api/overview?from=${now - 6 * DAY}&to=${now}` })).json();
  assert.equal(ov6.fromHistory, undefined, 'raw data covers these 6 days');
  assert.equal(ov6.kpis.prev, null);
  assert.equal(ov6.kpis.usual.basis, 'week');
  assert.equal(ov6.kpis.usual.requests, 240, 'the same 6 days on earlier weeks');
  await srv.app.close();
});
