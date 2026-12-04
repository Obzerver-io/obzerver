// Anomalies that happen together: runtime signals (CPU, event loop), links with evidence (a route runs the query
// that regressed, waited on the saturated pool, calls another app), groups in the order things started, merges,
// and the plain sentence for Simple mode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { HOUR, WEEK, rollHour } from '../dist/history.js';
import { detect } from '../dist/anomalies.js';
import { anomalyGroups } from '../dist/correlate.js';

type Json = Record<string, any>;
const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;
let seq = 0;
const id = () => (++seq).toString(16).padStart(16, '0');

function req(db: Db, service: string, name: string, ts: number, ms: number, parentSpan: string | null = null): number {
  return Number(db.run(`INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed, parent_span_id) VALUES(?, ?, '1.0.0', 'http', ?, 200, ?, ?, 0, ?)`,
    `${id()}${id()}`, service, name, ms, ts, parentSpan).lastId);
}
function span(db: Db, row: number, service: string, op: string, kind: string, name: string, ts: number, ms: number, statement: string | null = null, spanId: string | null = null) {
  db.run(`INSERT INTO spans(trace_row, trace_id, span_id, service, name, kind, ts, duration, self, count, error, system, statement, operation) VALUES(?, 't', ?, ?, ?, ?, ?, ?, ?, 1, 0, 'postgres', ?, ?)`,
    row, spanId, service, name, kind, ts, ms, ms, statement, op);
}
function runtime(db: Db, service: string, ts: number, cpu: number, el: number) {
  db.run('INSERT INTO runtime(ts, service, instance, cpu, rss, el_p99, elu) VALUES(?, ?, ?, ?, ?, ?, 0.2)', ts, service, `${service}:1`, cpu, 200 * 1048576, el);
}

const SQL = 'SELECT * FROM carts WHERE id = $1';

/** Eight weeks of normal at this hour: three apps, web calling api; shop runs a query and a pool. */
function history(db: Db, h: number) {
  for (let i = 1; i <= 8; i++) {
    const at = h - i * WEEK;
    for (let k = 0; k < 300; k++) {
      const ts = at + k * 10000;
      const r = req(db, 'shop', 'GET /cart', ts, 20);
      span(db, r, 'shop', 'GET /cart', 'db', 'SELECT carts', ts, 4, SQL);
      if (k % 10 === 0) span(db, r, 'shop', 'GET /cart', 'pool', 'connection wait (postgres)', ts, 2);
      req(db, 'shop', 'GET /other', ts, 20);
      const sid = id();
      const w = req(db, 'web', 'GET /page', ts, 60);
      span(db, w, 'web', 'GET /page', 'http', 'GET api', ts, 30, null, sid);
      req(db, 'api', 'GET /data', ts, 25, sid);
      req(db, 'lone', 'GET /x', ts, 15);
    }
    for (let k = 0; k < 240; k++) for (const svc of ['billing', 'shop']) runtime(db, svc, at + k * 15000, 20, 12);
    rollHour(db, at);
  }
  for (const t of ['traces', 'spans', 'runtime']) db.run(`DELETE FROM ${t}`);
}

/** Now: shop's pool saturates and its query regresses, so GET /cart slows; api slows, so web slows; billing's CPU
 *  and event loop jump; lone slows on its own. */
function incident(db: Db, now: number) {
  for (let k = 0; k < 100; k++) {
    const ts = now - 13 * 60000 + k * 6000;
    const r = req(db, 'shop', 'GET /cart', ts, 400);
    span(db, r, 'shop', 'GET /cart', 'pool', 'connection wait (postgres)', ts, 250);
    span(db, r, 'shop', 'GET /cart', 'db', 'SELECT carts', ts, 60, SQL);
    req(db, 'shop', 'GET /other', ts, 20);
    const sid = id();
    const w = req(db, 'web', 'GET /page', ts, 700);
    span(db, w, 'web', 'GET /page', 'http', 'GET api', ts, 650, null, sid);
    req(db, 'api', 'GET /data', ts, 640, sid);
    req(db, 'lone', 'GET /x', ts, 300);
  }
  for (let k = 0; k < 52; k++) runtime(db, 'billing', now - 13 * 60000 + k * 15000, 85, 140);
  for (let k = 0; k < 52; k++) runtime(db, 'shop', now - 13 * 60000 + k * 15000, 21, 12);
}

test('correlation: runtime signals, evidence links, groups in the order they started', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = floorHour(Date.now()) + 40 * 60000;
  history(db, floorHour(now));
  incident(db, now);
  for (let i = 0; i < 3; i++) detect(db, now + i * 60000);

  const groups = anomalyGroups(db, { from: now - HOUR, to: now + HOUR }) as Json[];
  const find = (pred: (m: Json) => boolean) => groups.find((g) => g.members.some(pred))!;
  const sig = (g: Json) => g.members.map((m: Json) => `${m.signal}:${m.name}`).sort();

  const shop = find((m) => m.service === 'shop');
  assert.deepEqual(sig(shop), ['latency:GET /cart', 'pool_wait:connection wait (postgres)', `query_latency:${SQL}`]);
  assert.deepEqual(shop.services, ['shop']);
  const cart = shop.members.find((m: Json) => m.signal === 'latency');
  const whys = cart.links.length ? cart.links.map((l: Json) => l.why) : shop.members.flatMap((m: Json) => m.links.map((l: Json) => l.why));
  assert.ok(whys.some((w: string) => /GET \/cart waited for a connection \d+× in the window/.test(w)), whys.join(' | '));
  assert.ok(whys.some((w: string) => /GET \/cart runs this query \(\d+× in the window\)/.test(w)), whys.join(' | '));
  // Started together: the deeper layer (pool, query) is listed before the route it slows.
  assert.notEqual(shop.members[0].signal, 'latency');
  assert.match(shop.plain, /^3 things became unusual together in shop\. First, .*; then .*GET \/cart got slower/);

  const calls = find((m) => m.service === 'web');
  assert.deepEqual(sig(calls), ['latency:GET /data', 'latency:GET /page'], 'apps that call each other');
  assert.deepEqual([...calls.services].sort(), ['api', 'web']);
  assert.ok(calls.members.flatMap((m: Json) => m.links).some((l: Json) => l.kind === 'calls' && /web's GET \/page calls api's GET \/data \(\d+× in the window\)/.test(l.why)));

  const billing = find((m) => m.service === 'billing');
  assert.deepEqual(sig(billing), ['cpu:billing', 'event_loop:billing'], 'CPU and event loop, the same app');
  assert.match(billing.plain, /billing uses more CPU|billing's event loop is slow/);
  const cpu = billing.members.find((m: Json) => m.signal === 'cpu');
  assert.equal(cpu.link, '/profiler?service=billing');
  assert.ok(cpu.value >= 80 && cpu.expected <= 25);

  const lone = find((m) => m.service === 'lone');
  assert.equal(lone.members.length, 1, 'nothing ties it to the others');
  assert.equal(lone.title, 'GET /x is slower than usual');
  assert.equal(groups.length, 4);
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM anomalies WHERE service = 'shop' AND state = 'open'")!.n, 3);
  assert.ok(!groups.some((g) => g.members.some((m: Json) => m.service === 'shop' && m.signal === 'cpu')), 'shop\'s CPU is normal');
});

test('correlation: an anomaly that links two groups merges them', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const now = Date.now();
  const add = (service: string, name: string, target: string, signal: string, started: number) => Number(db.run(`INSERT INTO anomalies(key, signal, target, service, name, direction, state, started, opened, last_eval, value, peak, expected, low, high, basis)
    VALUES(?, ?, ?, ?, ?, 'up', 'open', ?, ?, ?, 10, 10, 1, 0, 2, 'week')`, `${signal}:${service}:${name}`, signal, target, service, name, started, started, now).lastId);
  const a = add('a', 'GET /a', 'http', 'latency', now - 600000);
  db.run('UPDATE anomalies SET group_id = id WHERE id = ?', a);
  const b = add('b', 'GET /b', 'http', 'latency', now - 500000);
  db.run('UPDATE anomalies SET group_id = id WHERE id = ?', b);
  // c is in a and in b: same app as each.
  const cA = add('a', 'a', 'service', 'cpu', now - 400000);
  const cB = add('b', 'b', 'service', 'cpu', now - 400000);
  db.run("UPDATE anomalies SET state = 'pending' WHERE id IN (?, ?)", cA, cB);
  db.run("UPDATE anomalies SET state = 'open' WHERE id = ?", cA);
  return import('../dist/correlate.js').then(({ assignGroup }) => {
    assignGroup(db, db.get<Json>('SELECT * FROM anomalies WHERE id = ?', cA) as any, now);
    assert.equal(db.get<Json>('SELECT group_id g FROM anomalies WHERE id = ?', cA)!.g, a);
    // A link across both: a route of a calls a route of b.
    const sid = 'feedfacefeedface';
    const ra = req(db, 'a', 'GET /a', now - 300000, 10);
    span(db, ra, 'a', 'GET /a', 'http', 'GET b', now - 300000, 5, null, sid);
    req(db, 'b', 'GET /b', now - 300000, 5, sid);
    db.run("UPDATE anomalies SET state = 'open' WHERE id = ?", cB);
    assignGroup(db, db.get<Json>('SELECT * FROM anomalies WHERE id = ?', b) as any, now);
    const gs = db.all<Json>('SELECT id, group_id g FROM anomalies ORDER BY id');
    assert.ok(gs.filter((r) => r.id !== cB).every((r) => r.g === a), JSON.stringify(gs));
  });
});
