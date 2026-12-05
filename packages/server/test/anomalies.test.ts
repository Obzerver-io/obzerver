// Anomaly detection without rules: seasonal baselines from the hourly roll-ups, load-aware latency, the signals
// (latency, errors, traffic up and down, 429s, query regressions, connection-pool waits), the open/close
// hysteresis, the plain-language views and the anomaly alert rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { HOUR, WEEK, rollHour } from '../dist/history.js';
import { detect, measure, anomalies, view, OPEN_AFTER, CLOSE_AFTER } from '../dist/anomalies.js';
import { createAlerts } from '../dist/alerts.js';

type Json = Record<string, any>;
const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;
let seq = 0;

function reqs(db: Db, { at, n, ms, name, status = () => 200, spread = 50 * 60000, service = 'shop', user }:
  { at: number; n: number; ms: number | ((i: number) => number); name: string; status?: (i: number) => number; spread?: number; service?: string; user?: (i: number) => string }) {
  db.tx(() => {
    for (let i = 0; i < n; i++) {
      const st = status(i);
      const ts = at + Math.floor((i / Math.max(1, n)) * spread);
      db.run(`INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed, user_id) VALUES(?, ?, '2.0.0', 'http', ?, ?, ?, ?, ?, ?)`,
        (++seq).toString(16).padStart(32, '0'), service, name, st, typeof ms === 'function' ? ms(i) : ms, ts, st >= 500 ? 1 : 0, user ? user(i) : null);
    }
  });
}
function spans(db: Db, { at, n, kind, name, ms, statement = null, spread = 50 * 60000, waiting = null, operation = null }:
  { at: number; n: number; kind: string; name: string; ms: number; statement?: string | null; spread?: number; waiting?: number | null; operation?: string | null }) {
  db.tx(() => {
    for (let i = 0; i < n; i++) {
      const ts = at + Math.floor((i / Math.max(1, n)) * spread);
      db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, duration, self, count, error, system, statement, pool_waiting, operation) VALUES(0, 't', 'shop', ?, ?, ?, ?, ?, 1, 0, 'postgres', ?, ?, ?)`,
        name, kind, ts, ms, ms, statement, waiting, operation);
    }
  });
}

const SQL = 'SELECT * FROM orders WHERE id = $1';

/** Eight past weeks at this hour, rolled up, then the raw rows removed (only the roll-ups remain, as after retention). */
function history(db: Db, h: number) {
  for (let i = 1; i <= 8; i++) {
    const at = h - i * WEEK;
    reqs(db, { at, n: 400, ms: (k) => 80 + (k % 10) * 3, name: 'POST /checkout' });
    reqs(db, { at, n: 400, ms: 90, name: 'GET /fine' });
    reqs(db, { at, n: 400, ms: 90, name: 'POST /pay', status: (k) => (k % 100 === 0 ? 500 : 200) });
    reqs(db, { at, n: 400, ms: 90, name: 'POST /login', status: (k) => (k % 400 === 0 ? 429 : 200) });
    reqs(db, { at, n: 400, ms: 90, name: 'GET /feed' });
    // Busy weeks are slower: latency must be judged against hours of similar traffic.
    reqs(db, i <= 3 ? { at, n: 2000, ms: (k) => 480 + (k % 10) * 4, name: 'GET /peak' } : { at, n: 400, ms: 100, name: 'GET /peak' });
    spans(db, { at, n: 300, kind: 'db', name: 'SELECT orders', ms: 5, statement: SQL });
    rollHour(db, at);
  }
  db.run('DELETE FROM traces'); db.run('DELETE FROM spans');
}

/** The current 15 minutes: what each route does now. */
function current(db: Db, now: number) {
  const at = now - 13 * 60000;
  const spread = 11 * 60000;
  reqs(db, { at, n: 100, ms: (k) => 560 + (k % 10) * 10, name: 'POST /checkout', spread });
  reqs(db, { at, n: 100, ms: 90, name: 'GET /fine', spread });
  reqs(db, { at, n: 100, ms: 90, name: 'POST /pay', status: (k) => (k % 5 === 0 ? 500 : 200), spread });
  reqs(db, { at, n: 100, ms: 90, name: 'POST /login', status: (k) => (k % 3 === 0 ? 429 : 200), spread, user: (k) => `u${k % 4}` });
  reqs(db, { at, n: 5, ms: 90, name: 'GET /feed', spread });
  reqs(db, { at, n: 500, ms: (k) => 480 + (k % 10) * 4, name: 'GET /peak', spread });
  // POST /checkout runs the query that regressed and waits on the pool: the three are linked.
  spans(db, { at, n: 40, kind: 'db', name: 'SELECT orders', ms: 42, statement: SQL, spread, operation: 'POST /checkout' });
  spans(db, { at, n: 25, kind: 'pool', name: 'connection wait (postgres)', ms: 180, spread, waiting: 7, operation: 'POST /checkout' });
}

test('anomalies: every signal, judged against its own hour and load', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = floorHour(Date.now()) + 40 * 60000;
  history(db, floorHour(now));
  current(db, now);

  const found = measure(db, now - 60000);
  const by = (signal: string, name: string) => found.find((m: Json) => m.signal === signal && m.name === name);
  const lat = by('latency', 'POST /checkout')!;
  assert.ok(lat, 'slower checkout');
  assert.equal(lat.basis, 'week');
  assert.ok(lat.value > 550 && lat.expected < 120, `${lat.value} vs ${lat.expected}`);
  assert.ok(by('errors', 'POST /pay')!.value >= 19);
  assert.ok(by('rate_limited', 'POST /login'), '429s jumped');
  const feed = found.find((m: Json) => m.signal === 'traffic' && m.name === 'GET /feed')!;
  assert.equal(feed.direction, 'down', 'a busy route went quiet');
  assert.ok(by('query_latency', SQL), 'query regression');
  const pool = by('pool_wait', 'connection wait (postgres)')!;
  assert.equal(pool.basis, 'none', 'no history of waits: a fixed bar');
  assert.equal(pool.detail.maxQueued, 7);
  assert.equal(found.some((m: Json) => m.name === 'GET /fine'), false, 'a normal route is not flagged');
  assert.equal(found.some((m: Json) => m.name === 'GET /peak' && m.signal === 'latency'), false, 'slow at peak traffic is normal: compared with busy hours');
});

test('anomalies: open after 3 runs in a row, close after 5 normal ones, alert on both', async () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = floorHour(Date.now()) + 40 * 60000;
  history(db, floorHour(now));
  current(db, now);
  const SIG = ['latency', 'query_latency', 'pool_wait'];
  db.run("UPDATE alert_rules SET params = ? WHERE type = 'anomaly'", JSON.stringify({ signals: SIG }));
  // A second rule, one notification per anomaly instead of per group.
  db.run("INSERT INTO alert_rules(name, type, params, channels, created) VALUES('Each', 'anomaly', ?, '[{\"type\":\"inapp\"}]', 0)", JSON.stringify({ signals: SIG, grouped: false }));
  const alerts = createAlerts(db);

  for (let i = 0; i < OPEN_AFTER - 1; i++) assert.deepEqual(detect(db, now + i * 60000), [], 'still pending');
  assert.equal(anomalies(db, { from: now - HOUR, to: now }).length, 0, 'pending ones are not shown');
  const opened = detect(db, now + (OPEN_AFTER - 1) * 60000);
  assert.ok(opened.length >= 6, `opened ${opened.length}`);
  for (const t of opened) await alerts.onAnomaly(t);
  const events = (name: string) => db.all<Json>("SELECT e.state, e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'anomaly' AND r.name = ?", name);
  assert.equal(events('Each').length, 3, 'only the signals the rule asks for');
  assert.ok(events('Each').every((e) => e.state === 'firing'));
  assert.match(events('Each').map((e) => e.message).join('\n'), /POST \/checkout is slower than usual \(shop\): Latency \(p95\) .* normal/);
  assert.equal(events('Anomalies').length, 1, 'grouped: the route, the query it runs and the pool it waits on are announced once');

  const open = anomalies(db, { from: now - HOUR, to: now + HOUR }, { state: 'open' });
  const checkout = open.find((a: Json) => a.signal === 'latency')!;
  assert.match(checkout.plain, /POST \/checkout is much slower than usual for a \w+day at this hour: \d+ ms for the slowest requests, normally about \d+ ms\./);
  assert.equal(checkout.version, '2.0.0');
  assert.ok((checkout.ratio ?? 0) >= 5);
  const login = open.find((a: Json) => a.signal === 'rate_limited')!;
  assert.match(login.plain, /too many requests/);

  // A breach that doesn't hold is forgotten.
  db.run("INSERT INTO anomalies(key, signal, target, service, name, direction, state, started, last_eval, breaches, value, peak, expected, low, high, basis) VALUES('x', 'latency', 'http', 'shop', 'GET /blip', 'up', 'pending', 0, 0, 1, 1, 1, 1, 0, 1, 'week')");

  db.run('DELETE FROM traces'); db.run('DELETE FROM spans');
  let closed: ReturnType<typeof detect> = [];
  for (let i = 0; i < CLOSE_AFTER; i++) closed = closed.concat(detect(db, now + (OPEN_AFTER + i) * 60000));
  assert.equal(closed.length, opened.length, 'all closed after 5 normal runs');
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM anomalies WHERE key = 'x'")!.n, 0);
  for (const t of closed) await alerts.onAnomaly(t);
  const resolved = (name: string) => events(name).filter((e) => e.state === 'resolved');
  assert.equal(resolved('Each').length, 3);
  assert.match(resolved('Each')[0].message, /^Back to normal:/);
  assert.equal(resolved('Anomalies').length, 1, 'grouped: back to normal once, when the whole group is over');
  assert.match(resolved('Anomalies')[0].message, /^Back to normal: all 3 anomalies that happened together in shop/);
  assert.ok(db.all<Json>("SELECT state FROM alert_rules WHERE type = 'anomaly'").every((r) => r.state === 'ok'));
  const all = anomalies(db, { from: now - HOUR, to: now + HOUR });
  assert.ok(all.every((a: Json) => a.state === 'closed' && a.ended));
});

test('anomalies: a new install compares with the last day, more loosely', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = floorHour(Date.now()) + 40 * 60000;
  for (let i = 1; i <= 8; i++) { reqs(db, { at: floorHour(now) - i * HOUR, n: 400, ms: 100, name: 'GET /new' }); rollHour(db, floorHour(now) - i * HOUR); }
  db.run('DELETE FROM traces');
  reqs(db, { at: now - 13 * 60000, n: 100, ms: 140, name: 'GET /new', spread: 11 * 60000 });
  assert.equal(measure(db, now - 60000).length, 0, '+40% is within the widened range');
  db.run('DELETE FROM traces');
  reqs(db, { at: now - 13 * 60000, n: 100, ms: 900, name: 'GET /new', spread: 11 * 60000 });
  const m = measure(db, now - 60000);
  assert.equal(m[0].basis, 'recent');
  assert.match(view({ ...m[0], id: 1, key: 'k', state: 'open', started: now, opened: now, ended: null, last_eval: now, breaches: 3, normals: 0, peak: m[0].value, detail: '{}' } as Json as any).basisText, /last day/);
});
