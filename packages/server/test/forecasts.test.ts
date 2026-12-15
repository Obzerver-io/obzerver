// 0.30.0: forecasts. A controlled memory leak end to end (forms, notifies, comes true when the instance dies near
// its limit), and what must stay quiet: garbage collection's sawtooth, a restart, a burst of pool waits that went
// away, too little data. Also pool saturation, an SLO's budget running out, CPU capacity over days, dismissing, and
// the accuracy record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { HOUR, DAY } from '../dist/history.js';
import { measure, runForecasts, forecasts, dismiss, accuracy, theilSen, spearman, rangeWords, diskTrend, FORM_AFTER, GONE_AFTER, LIKELY } from '../dist/forecasts.js';
import { createAlerts } from '../dist/alerts.js';
import { saveSlo } from '../dist/slos.js';
import { createServer } from '../dist/server.js';

const MB = 1048576;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function fresh(): Db { const db = new Db(':memory:'); bootstrap(db); return db; }

/** Runtime samples every 15 s from `from` to `to`; `mem(t)` in MB (RSS and heap), with a 1-minute GC sawtooth of `saw` MB. */
function runtime(db: Db, { from, to, instance = 'shop-1', service = 'shop', mem, saw = 30, memLimit = 1024 * MB, heapLimit = 4096 * MB, cpu = () => 20, cores = 2 }:
  { from: number; to: number; instance?: string; service?: string; mem: (t: number) => number; saw?: number; memLimit?: number | null; heapLimit?: number | null; cpu?: (t: number) => number; cores?: number }) {
  db.tx(() => {
    for (let t = from; t <= to; t += 15000) {
      const phase = (t % 60000) / 60000;
      const v = (mem(t) + saw * phase) * MB;
      db.run('INSERT INTO runtime(ts, service, instance, cpu, rss, heap_used, heap_limit, mem_limit, cores, cpu_limit, elu) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        t, service, instance, cpu(t), v, v * 0.6, heapLimit, memLimit, cores, cores, 10);
    }
  });
}

function poolWaits(db: Db, list: Array<{ ts: number; ms: number }>, name = 'pg pool') {
  db.tx(() => { for (const w of list) db.run("INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, duration, self, count, error, system, pool_size) VALUES(0, 't', 'shop', ?, 'pool', ?, ?, ?, 1, 0, 'postgres', 10)", name, w.ts, w.ms, w.ms); });
}

/** Runs every 5 minutes from `from` to `to`; returns every transition. */
function runs(db: Db, from: number, to: number) { const out = []; for (let t = from; t <= to; t += 5 * 60000) out.push(...runForecasts(db, t)); return out; }

test('statistics: Theil–Sen ignores outliers, Spearman sees a steady rise', () => {
  const pts: Array<[number, number]> = Array.from({ length: 20 }, (_, i) => [i, 2 * i + 1]);
  pts[5][1] = 500; pts[12][1] = -300;
  const { slope, intercept } = theilSen(pts);
  assert.ok(Math.abs(slope - 2) < 0.01 && Math.abs(intercept - 1) < 0.5, `${slope} ${intercept}`);
  assert.ok(spearman(Array.from({ length: 10 }, (_, i) => [i, i * i] as [number, number])) > 0.99);
  assert.ok(Math.abs(spearman(Array.from({ length: 10 }, (_, i) => [i, i % 2] as [number, number]))) < 0.3);
});

test('a memory leak: forecast with when and how sure, forms, notifies once, comes true when the instance dies near its limit', async () => {
  const db = fresh();
  db.run("UPDATE alert_rules SET channels = '[{\"type\":\"inapp\"}]' WHERE type = 'forecast'");
  const alerts = createAlerts(db);
  // The floor climbs 80 MB an hour from 200 MB toward a 1 GB container: ~440 MB now, 95% (973 MB) in ~6 hours.
  const leak = (t: number) => 200 + ((t - (NOW - 3 * HOUR)) / HOUR) * 80;
  runtime(db, { from: NOW - 3 * HOUR, to: NOW, mem: leak });
  const { found } = measure(db, NOW);
  assert.equal(found.length, 1);
  const c = found[0];
  assert.equal(c.kind, 'memory');
  assert.equal(c.instance, 'shop-1');
  assert.equal(c.extra?.track, 'container');
  assert.ok(Math.abs(c.slope - 80) < 5, `slope ${c.slope}`);
  const hours = (c.eta - NOW) / HOUR;
  assert.ok(hours > 5 && hours < 7, `eta in ${hours} h`);
  assert.ok(c.confidence >= LIKELY, `confidence ${c.confidence}`);
  // 0.30.2: a range that holds the estimate and the real crossing (the floor + sawtooth reaching 95% of 1 GB).
  const truth = NOW - 3 * HOUR + ((0.95 * 1024 - 200 - 30) / 80) * HOUR;
  assert.ok(c.etaLo <= c.eta && c.etaHi != null && c.etaHi >= c.eta, `${c.etaLo} ${c.eta} ${c.etaHi}`);
  assert.ok(truth >= c.etaLo - 20 * 60000 && truth <= c.etaHi! + 20 * 60000, `truth ${(truth - NOW) / HOUR} h in ${(c.etaLo - NOW) / HOUR}–${(c.etaHi! - NOW) / HOUR}`);
  assert.match(c.basis, /80 MB an hour/);

  // First run: pending (not shown); after FORM_AFTER runs it forms and the alert fires once.
  let t = NOW + 60000;
  const tr: Array<{ kind: string; forecast: { notified: number } }> = [];
  for (let i = 0; i < FORM_AFTER + 2; i++, t += 5 * 60000) {
    runtime(db, { from: t - 5 * 60000 + 15000, to: t, mem: leak });
    for (const x of runForecasts(db, t)) { tr.push(x); await alerts.onForecast(x); }
  }
  assert.ok(tr.some((x) => x.kind === 'formed'));
  const shown = forecasts(db, {}, t);
  assert.equal(shown.forming.length, 1);
  const f = shown.forming[0];
  assert.match(f.title, /shop \(shop-1\) will run out of memory in \d+(–\d+)? h/);
  assert.ok(f.likely && f.points.length >= 30 && f.line);
  const fired = db.all<{ state: string; message: string }>("SELECT e.state, e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'forecast'");
  assert.equal(fired.length, 1, 'notified once, not every run');
  assert.equal(fired[0].state, 'firing');
  assert.match(fired[0].message, /will run out of memory/);

  // It keeps climbing until 96% of the limit, then the instance is gone: it came true.
  const end = NOW + ((0.96 * 1024 - 200 - 30) / 80) * HOUR - 3 * HOUR;
  runtime(db, { from: t + 15000, to: end, mem: leak });
  let ended: Array<{ kind: string }> = [];
  for (let u = t + 5 * 60000; u <= end + 20 * 60000; u += 5 * 60000) for (const x of runForecasts(db, u)) { ended.push(x); await alerts.onForecast(x); }
  ended = ended.filter((x) => x.kind === 'ended');
  assert.equal(ended.length, 1);
  const done = db.get<{ state: string; outcome: string }>('SELECT state, outcome FROM forecasts WHERE id = ?', f.id)!;
  assert.equal(done.state, 'came_true');
  assert.match(done.outcome, /limit/);
  const resolved = db.all<{ state: string; message: string }>("SELECT e.state, e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'forecast' AND e.state = 'resolved'");
  assert.equal(resolved.length, 1);
  assert.match(resolved[0].message, /It happened/);
  const acc = accuracy(db, 30, end + DAY);
  assert.equal(acc.cameTrue, 1);
  assert.equal(acc.hitRate, 100);
  assert.equal(acc.inRange, 100);
  assert.ok(acc.warnedAheadMs! > 4 * HOUR, `warned ${acc.warnedAheadMs! / HOUR} h ahead`);
});

test('quiet: garbage collection sawtooth with a flat floor', () => {
  const db = fresh();
  // Big sawtooth (300 MB → 500 MB every minute) but the floor doesn't move: not a leak.
  runtime(db, { from: NOW - 3 * HOUR, to: NOW, mem: () => 300, saw: 200 });
  // And a slow sawtooth: climbs for 10 minutes, falls back.
  runtime(db, { from: NOW - 3 * HOUR, to: NOW, instance: 'shop-2', mem: (t) => 300 + ((t % (10 * 60000)) / 60000) * 30, saw: 5 });
  assert.deepEqual(measure(db, NOW).found, []);
});

test('quiet: a restart starts the line again; a leak restarted early went away', () => {
  const db = fresh();
  // Leaked until 50 minutes ago, restarted, flat since.
  const restart = NOW - 50 * 60000;
  runtime(db, { from: NOW - 3 * HOUR, to: NOW, mem: (t) => (t < restart ? 200 + ((t - (NOW - 3 * HOUR)) / HOUR) * 150 : 180) });
  const r = measure(db, NOW);
  assert.deepEqual(r.found, []);
  assert.ok(r.coverage.waiting.some((w) => w.kind === 'memory' && /needs 1 hour/.test(w.why)), JSON.stringify(r.coverage.waiting));

  // A forming leak that is restarted at half its limit (a deploy): went away, not came true.
  const db2 = fresh();
  const leak = (t: number) => 200 + ((t - (NOW - 3 * HOUR)) / HOUR) * 60;
  runtime(db2, { from: NOW - 3 * HOUR, to: NOW, mem: leak });
  runs(db2, NOW - 10 * 60000, NOW);
  assert.equal(forecasts(db2, {}, NOW).forming.length, 1);
  runtime(db2, { from: NOW + 15000, to: NOW + HOUR, mem: () => 190 });
  runs(db2, NOW + 5 * 60000, NOW + (GONE_AFTER + 1) * 5 * 60000);
  const f = db2.get<{ state: string; outcome: string }>('SELECT state, outcome FROM forecasts')!;
  assert.equal(f.state, 'went_away');
  assert.equal(accuracy(db2, 30, NOW + DAY).hitRate, 0);
});

test('quiet: too little data says so instead of guessing; no memory limit says so', () => {
  const db = fresh();
  runtime(db, { from: NOW - 20 * 60000, to: NOW, mem: (t) => 200 + ((t - NOW) / 60000) * 5 });
  runtime(db, { from: NOW - 3 * HOUR, to: NOW, instance: 'old-sdk', mem: (t) => 200 + ((t - NOW) / HOUR) * 100, memLimit: null, heapLimit: null });
  const r = measure(db, NOW);
  assert.deepEqual(r.found, []);
  assert.equal(r.coverage.watched.memory, 2);
  const why = Object.fromEntries(r.coverage.waiting.map((w) => [w.what, w.why]));
  assert.match(why['shop (shop-1)'], /min of steady memory data so far; needs 1 hour/);
  assert.match(why['shop (old-sdk)'], /no memory limit known/);
});

test('connection pool: growing waits are forecast; a burst that went away is not', () => {
  const db = fresh();
  // Waits get more frequent and longer over 3 hours: p95 ~100 ms → ~460 ms, toward 1 s.
  const list: Array<{ ts: number; ms: number }> = [];
  for (let i = 0; i < 180; i++) {
    const ts = NOW - 3 * HOUR + i * 60000;
    const n = 1 + Math.floor(i / 30);
    for (let k = 0; k < n; k++) list.push({ ts: ts + k * 1000, ms: 80 + i * 2 + k * 3 });
  }
  poolWaits(db, list);
  const { found } = measure(db, NOW);
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'pool');
  assert.ok(found[0].eta > NOW && found[0].eta - NOW < 24 * HOUR, `${(found[0].eta - NOW) / HOUR} h`);
  assert.match(found[0].basis, /pass 1 second/);

  const db2 = fresh();
  // A burst of waits an hour and a half ago (a traffic spike), quiet since.
  const burst: Array<{ ts: number; ms: number }> = [];
  for (let i = 0; i < 60; i++) for (let k = 0; k < 3; k++) burst.push({ ts: NOW - 150 * 60000 + i * 60000 + k * 1000, ms: 50 + i * 10 });
  poolWaits(db2, burst);
  assert.deepEqual(measure(db2, NOW).found, []);
});

test('SLO: the budget running out at the current burn', () => {
  const db = fresh();
  const id = saveSlo(db, { name: 'Checkout works', kind: 'http', service: 'shop', operation: 'POST /checkout', target: 99, windowDays: 7 });
  let seq = 0;
  db.tx(() => {
    // 6 days at 0.2% failures, then the last day at 2.5%: burning 2.5× with ~40% of the budget left.
    for (let t = NOW - 7 * DAY + 60000; t <= NOW; t += 40000) {
      const bad = t > NOW - DAY ? (seq % 40 === 0) : (seq % 500 === 0);
      db.run("INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed) VALUES(?, 'shop', '1', 'http', 'POST /checkout', ?, 50, ?, ?)",
        (++seq).toString(16).padStart(32, '0'), bad ? 500 : 200, t, bad ? 1 : 0);
    }
  });
  const { found } = measure(db, NOW);
  const s = found.find((c) => c.kind === 'slo');
  assert.ok(s, JSON.stringify(found));
  assert.equal(s.name, 'Checkout works');
  assert.equal(s.extra?.sloId, id);
  const days = (s.eta - NOW) / DAY;
  assert.ok(days > 0.3 && days < 3, `runs out in ${days} days`);
  assert.match(s.basis, /error budget is left/);
});

test('capacity: busiest hours rising day after day toward 90% CPU', () => {
  const db = fresh();
  const start = Math.floor(NOW / DAY) * DAY - 6 * DAY;
  // 2 CPUs; the busiest hours go 40% → 70% over 6 days (+6 points a day).
  runtime(db, { from: start, to: NOW, mem: () => 200, saw: 0, cores: 2, cpu: (t) => { const d = (t - start) / DAY; const h = new Date(t).getUTCHours(); return 2 * (h >= 9 && h < 18 ? 40 + 6 * Math.floor(d) : 15); } });
  const c = measure(db, NOW).found.find((x) => x.kind === 'capacity');
  assert.ok(c, 'capacity forecast');
  const days = (c.eta - NOW) / DAY;
  assert.ok(days > 1 && days < 6, `reaches 90% in ${days} days`);
  // Flat days: nothing.
  const db2 = fresh();
  runtime(db2, { from: start, to: NOW, mem: () => 200, saw: 0, cpu: () => 70 });
  assert.equal(measure(db2, NOW).found.filter((x) => x.kind === 'capacity').length, 0);
});

test('dismissing: ended for 24 hours, not made again in that time', () => {
  const db = fresh();
  const leak = (t: number) => 200 + ((t - (NOW - 3 * HOUR)) / HOUR) * 80;
  runtime(db, { from: NOW - 3 * HOUR, to: NOW + HOUR, mem: leak });
  runs(db, NOW - 10 * 60000, NOW);
  const f = forecasts(db, {}, NOW).forming[0];
  assert.ok(dismiss(db, f.id, 'Dana', NOW));
  runs(db, NOW + 5 * 60000, NOW + 30 * 60000);
  assert.equal(forecasts(db, {}, NOW + 30 * 60000).forming.length, 0);
  const ended = forecasts(db, {}, NOW + 30 * 60000).ended;
  assert.equal(ended[0].state, 'dismissed');
  assert.match(ended[0].outcome ?? '', /Dana/);
  assert.equal(accuracy(db, 30, NOW + DAY).dismissed, 1);
});

test('over the API, MCP and Simple mode: forming, dismissing, the heads-up', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, forecastIntervalMs: 1e9, port: 0 } as never);
  const db = srv.db as Db;
  const now = Date.now();
  // Requests, so Simple mode has an app to talk about.
  db.tx(() => { for (let i = 0; i < 60; i++) db.run("INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed) VALUES(?, 'shop', '1', 'http', 'GET /', 200, 20, ?, 0)", `t${i}`.padStart(32, '0'), now - i * 30000); });
  runtime(db, { from: now - 3 * HOUR, to: now, mem: (t) => 200 + ((t - (now - 3 * HOUR)) / HOUR) * 80 });
  const req = async (method: string, url: string) => { const r = await srv.app.inject({ method: method as 'GET', url }); return { status: r.statusCode, json: r.json() as Record<string, any> }; };
  for (let i = 0; i < FORM_AFTER; i++) assert.equal((await req('POST', '/api/forecasts/run')).status, 200);
  const list = (await req('GET', '/api/forecasts')).json;
  assert.equal(list.forming.length, 1);
  assert.equal(list.historyDays, 7);
  assert.equal(list.coverage.watched.memory, 1);
  const f = list.forming[0];
  // Simple mode: a heads-up, and (likely, due within a day) on the to-do list; not counted as broken.
  const simple = (await req('GET', `/api/simple?from=${now - DAY}&to=${now}`)).json;
  assert.equal(simple.ahead.length, 1);
  assert.match(simple.ahead[0].title, /run out of memory/);
  assert.ok(simple.todo.some((t: { id: string }) => t.id === `forecast:${f.id}`));
  assert.match(simple.summary, /Heads up: shop/);
  // MCP: list_forecasts.
  const token = (await req('POST', '/api/settings/mcp-token')).json.token as string;
  const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_forecasts', arguments: {} } } });
  const text = (r.json() as Record<string, any>).result.content[0].text as string;
  const out = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  assert.equal(out.forming.length, 1);
  assert.equal(out.forming[0].confidence, 'likely');
  assert.match(out.forming[0].why, /MB an hour/);
  // The built-in forecast alert notified (in the app) once.
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'forecast' AND e.state = 'firing'")!.n, 1);
  // Dismiss: gone from forming, in ended, and the alert says it is over.
  assert.equal((await req('POST', `/api/forecasts/${f.id}/dismiss`)).status, 200);
  assert.equal((await req('POST', `/api/forecasts/${f.id}/dismiss`)).status, 404);
  const after = (await req('GET', '/api/forecasts')).json;
  assert.equal(after.forming.length, 0);
  assert.equal(after.ended[0].state, 'dismissed');
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'forecast' AND e.state = 'resolved'")!.n, 1);
  // Plus's history isn't here without Plus.
  assert.equal((await req('GET', '/api/forecasts/history')).status, 404);
  await srv.app.close();
});

test('when, as a range: rounded outward, "or later", "now"', () => {
  assert.equal(rangeWords(3.2 * HOUR, 3.9 * HOUR), '3–4 h');
  assert.equal(rangeWords(20 * 60000, 45 * 60000), '20–45 min');
  assert.equal(rangeWords(40 * 60000, 2 * HOUR), '40 min to 2 h');
  assert.equal(rangeWords(2.2 * DAY, 3.4 * DAY), '2–4 days');
  assert.equal(rangeWords(3 * HOUR, null), '3 h or later');
  assert.equal(rangeWords(-1, 0), 'now');
});

test('where it started: with the release that brought it (the version before didn\'t grow), or not with one', () => {
  const db = fresh();
  const deploy = NOW - 150 * 60000;
  const version = (v: string, instance: string, from: number, to: number) => db.tx(() => { for (let t = from; t <= to; t += 60000) db.run("INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed) VALUES(?, 'shop', ?, ?, 'http', 'GET /', 200, 10, ?, 0)", `${instance}${t}`.padStart(32, '0'), v, instance, t); });
  // 1.0.0 ran 12 hours, flat; 1.1.0 was deployed 2.5 hours ago on a new instance, which has leaked since it started.
  version('1.0.0', 'shop-0', NOW - 12 * HOUR, deploy - 60000);
  runtime(db, { from: NOW - 12 * HOUR, to: deploy - 15000, instance: 'shop-0', mem: () => 210 });
  version('1.1.0', 'shop-1', deploy, NOW);
  runtime(db, { from: deploy, to: NOW, instance: 'shop-1', mem: (t) => 200 + ((t - deploy) / HOUR) * 90 });
  db.run("INSERT OR REPLACE INTO trace_versions(service, version, first, last, http_n, http_first, http_last) SELECT service, version, MIN(ts), MAX(ts), COUNT(*), MIN(ts), MAX(ts) FROM traces GROUP BY service, version");
  runs(db, NOW - 10 * 60000, NOW);
  const f = forecasts(db, {}, NOW).forming[0];
  assert.ok(f, 'forming');
  assert.equal(f.release?.version, '1.1.0');
  assert.equal(f.release?.withRelease, true);
  assert.equal(f.release?.previousGrew, false);
  assert.match(f.releaseText ?? '', /right after 1\.1\.0 was deployed; 1\.0\.0 didn't/);

  // The same leak on a version that has run for two days: not with a release.
  const db2 = fresh();
  db2.tx(() => { for (let t = NOW - 2 * DAY; t <= NOW; t += 10 * 60000) db2.run("INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed) VALUES(?, 'shop', '1.0.0', 'shop-1', 'http', 'GET /', 200, 10, ?, 0)", `${t}`.padStart(32, '0'), t); });
  db2.run("INSERT OR REPLACE INTO trace_versions(service, version, first, last, http_n, http_first, http_last) SELECT service, version, MIN(ts), MAX(ts), COUNT(*), MIN(ts), MAX(ts) FROM traces GROUP BY service, version");
  runtime(db2, { from: NOW - 13 * HOUR, to: NOW - 3 * HOUR, mem: () => 200 });
  runtime(db2, { from: NOW - 3 * HOUR + 15000, to: NOW, mem: (t) => 200 + ((t - (NOW - 3 * HOUR)) / HOUR) * 80 });
  runs(db2, NOW - 10 * 60000, NOW);
  const g = forecasts(db2, {}, NOW).forming[0];
  assert.ok(g, 'forming');
  assert.equal(g.release?.withRelease, false);
  assert.match(g.releaseText ?? '', /^Not with a release/);
});

test('job backlog: a queue whose wait keeps growing; quiet for a burst that cleared and for scheduled jobs', () => {
  const db = fresh();
  const jobs = (d: Db, list: Array<{ ts: number; waitMin: number; queue?: string }>) => d.tx(() => { for (const [i, j] of list.entries()) d.run("INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed, queue, queue_wait) VALUES(?, 'worker', '1', 'job', 'generate-invoice', 200, 50, ?, 0, ?, ?)", `j${i}-${j.ts}`.padStart(32, '0'), j.ts, j.queue ?? 'invoices', j.waitMin * 60000); });
  // 3 hours of jobs, 2 a minute, waiting 1 minute at first and 2 minutes more each hour (7 min now): 15 in ~4 h.
  const grow: Array<{ ts: number; waitMin: number }> = [];
  for (let t = NOW - 3 * HOUR; t <= NOW; t += 30000) grow.push({ ts: t, waitMin: 1 + ((t - (NOW - 3 * HOUR)) / HOUR) * 2 });
  jobs(db, grow);
  const c = measure(db, NOW).found.find((x) => x.kind === 'backlog');
  assert.ok(c, 'backlog forecast');
  assert.equal(c.name, 'invoices');
  const h = (c.eta - NOW) / HOUR;
  assert.ok(h > 3 && h < 5, `${h} h`);
  assert.match(c.basis, /wait over 15 minutes/);

  // A burst an hour and a half ago (waits up to 12 minutes), cleared since; and cron jobs whose "wait" grows.
  const db2 = fresh();
  const burst: Array<{ ts: number; waitMin: number; queue?: string }> = [];
  for (let t = NOW - 3 * HOUR; t <= NOW; t += 30000) {
    const m = (t - (NOW - 3 * HOUR)) / 60000;
    burst.push({ ts: t, waitMin: m < 60 ? 1 + m * 0.18 : 1 });
    burst.push({ ts: t + 1, waitMin: 1 + m * 0.1, queue: 'cron' });
  }
  jobs(db2, burst);
  assert.deepEqual(measure(db2, NOW).found.filter((x) => x.kind === 'backlog'), []);
});

test('LLM budget: passed before the month ends at the current pace; quiet when it would last the month, or without a budget', () => {
  const day1 = Date.UTC(2026, 11, 1);
  const now = Date.UTC(2026, 11, 14, 12);
  const calls = (d: Db, perDay: (t: number) => number, tenant?: string) => d.tx(() => {
    for (let t = day1; t <= now; t += 600000) d.run("INSERT INTO llm_calls(ts, service, provider, model, operation, input_tokens, output_tokens, cost, tenant_id, trace_id) VALUES(?, 'ai', 'openai', 'gpt-4.1', 'chat', 100, 100, ?, ?, 't')", t, perDay(t) / 144, tenant ?? null);
  });
  const db = fresh();
  calls(db, () => 10, 'acme');
  // $135 spent by now at $10 a day; a $170 budget is used up in ~3.5 days (Dec 18), before the month ends.
  db.run("INSERT OR REPLACE INTO settings(k, v) VALUES('llm_budget', ?)", JSON.stringify({ monthly: 170, perTenant: 150, perUser: null }));
  const found = measure(db, now).found.filter((x) => x.kind === 'llm_budget');
  const project = found.find((x) => x.name === "This month's LLM budget");
  assert.ok(project, JSON.stringify(found.map((x) => x.name)));
  const days = (project.eta - now) / DAY;
  assert.ok(days > 3 && days < 4, `${days} days`);
  assert.ok(project.confidence >= LIKELY, `${project.confidence}`);
  assert.match(project.basis, /\$13\d of this month's \$170 is spent/);
  const tenant = found.find((x) => x.name === 'Tenant acme');
  assert.ok(tenant && (tenant.eta - now) / DAY < 2, 'tenant acme passes its $150 in ~1.5 days');
  // A $400 budget lasts the month at this pace: nothing.
  db.run("INSERT OR REPLACE INTO settings(k, v) VALUES('llm_budget', ?)", JSON.stringify({ monthly: 400 }));
  assert.equal(measure(db, now).found.filter((x) => x.kind === 'llm_budget').length, 0);
  // No budget: nothing watched.
  const db2 = fresh();
  calls(db2, () => 10);
  const r = measure(db2, now);
  assert.equal(r.coverage.watched.llm_budget, 0);
});

test('.NET thread pool: a queue that keeps building up; quiet when it empties again', () => {
  const db = fresh();
  const tp = (d: Db, q: (t: number) => number, instance = 'reports-1') => d.tx(() => { for (let t = NOW - 3 * HOUR; t <= NOW; t += 15000) d.run("INSERT INTO runtime(ts, service, instance, cpu, tp_queue, tp_threads, platform) VALUES(?, 'reports', ?, 20, ?, 12, 'dotnet')", t, instance, q(t)); });
  // 2 waiting at first, 15 more each hour (47 now): 100 in ~3.5 h.
  tp(db, (t) => 2 + ((t - (NOW - 3 * HOUR)) / HOUR) * 15);
  const c = measure(db, NOW).found.find((x) => x.kind === 'threadpool');
  assert.ok(c, 'thread pool forecast');
  const h = (c.eta - NOW) / HOUR;
  assert.ok(h > 3 && h < 4.5, `${h} h`);
  assert.match(c.basis, /wait for a thread now/);
  // Busy-hour bursts that empty again (a sawtooth around 0–20), or an empty queue: nothing.
  const db2 = fresh();
  tp(db2, (t) => ((t / 60000) % 30) * 0.7);
  tp(db2, () => 0, 'reports-2');
  assert.equal(measure(db2, NOW).found.filter((x) => x.kind === 'threadpool').length, 0);
});

test('growing errors: an error that doubles every few hours; quiet when steady, or new (that is "new error")', () => {
  const db = fresh();
  const err = (d: Db, fp: string, perHour: (h: number) => number, firstSeen: number) => d.tx(() => {
    d.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, status) VALUES(?, 'TypeError', 'x', 'shop', 'POST /checkout', ?, ?, 0, 'open')", fp, firstSeen, NOW - 60000);
    for (let h = 0; h < 12; h++) { const start = NOW - 12 * HOUR + h * HOUR; const n = Math.round(perHour(h)); for (let i = 0; i < n; i++) { const ts = start + ((i + 0.5) / n) * HOUR; if (ts <= NOW) d.run("INSERT INTO errors(ts, service, fingerprint, class, message) VALUES(?, 'shop', ?, 'TypeError', 'x')", ts, fp); } }
  });
  // 2 an hour 12 hours ago, doubling every 4 hours: ~16 an hour now, 100 an hour in ~10 h.
  err(db, 'grow', (h) => 2 * 2 ** (h / 4), NOW - 2 * DAY);
  err(db, 'steady', () => 10, NOW - 2 * DAY);
  err(db, 'brand-new', (h) => (h >= 10 ? 5 * 2 ** (h - 10) : 0), NOW - HOUR);
  const found = measure(db, NOW).found.filter((x) => x.kind === 'errors');
  assert.equal(found.length, 1, JSON.stringify(found.map((x) => x.extra?.fingerprint)));
  assert.equal(found[0].extra?.fingerprint, 'grow');
  assert.equal(found[0].name, 'TypeError in POST /checkout');
  assert.ok(Math.abs((found[0].extra?.doublingHours as number) - 4) < 1, `doubling ${found[0].extra?.doublingHours} h`);
  const h = (found[0].eta - NOW) / HOUR;
  assert.ok(h > 6 && h < 16, `${h} h`);
});

test("Obzerver's disk: free space shrinking toward full; quiet when steady or with too few samples", () => {
  const GB = 1024 ** 3;
  const samples = (perDay: number) => Array.from({ length: 4 * 24 }, (_, i) => [NOW - (4 * 24 - 1 - i) * 15 * 60000, (20 - perDay * ((4 * 24 - 1 - i) * 15 * 60000) / DAY * -1) * GB] as [number, number]);
  // 100 GB disk, 20 GB free now, 3 GB less each day: down to 2 GB (2%) in 6 days.
  const shrink = Array.from({ length: 96 }, (_, i) => { const t = NOW - (95 - i) * 15 * 60000; return [t, (20 + 3 * ((NOW - t) / DAY)) * GB] as [number, number]; });
  const r = diskTrend(shrink, 100 * GB, NOW);
  assert.ok(r.c, r.why);
  const days = (r.c.eta - NOW) / DAY;
  assert.ok(days > 5.5 && days < 6.5, `${days} days`);
  assert.equal(r.c.limit, 2);
  assert.equal(diskTrend(samples(0), 100 * GB, NOW).c, undefined);
  assert.match(diskTrend(shrink.slice(-6), 100 * GB, NOW).why ?? '', /needs 6 hours/);
});

test('growing errors: a jump with a release that then holds steady is not growth', () => {
  const db = fresh();
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, status) VALUES('step', 'TypeError', 'x', 'shop', 'POST /cart', ?, ?, 0, 'open')", NOW - 8 * HOUR, NOW - 60000);
  // Nothing for 4 hours, then ~30 an hour from the release on, easing off a little.
  db.tx(() => { for (let h = 4; h < 12; h++) { const n = 34 - h; for (let i = 0; i < n; i++) db.run("INSERT INTO errors(ts, service, fingerprint, class, message) VALUES(?, 'shop', 'step', 'TypeError', 'x')", NOW - 12 * HOUR + h * HOUR + ((i + 0.5) / n) * HOUR); } });
  assert.equal(measure(db, NOW).found.filter((x) => x.kind === 'errors').length, 0);
});
