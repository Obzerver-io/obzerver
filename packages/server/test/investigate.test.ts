// Investigation: what stands out (unusual calls vs normal ones, per dimension), "did a release fix this?" with
// each verdict, the evidence bundle of an anomaly group (steps per request, releases, new errors, samples), and
// the API and MCP tools that serve them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { compareSets, errorStandsOut, releaseFix, releaseFixes, evidence, anomalyStandsOut } from '../dist/investigate.js';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();

function tr(db: Db, o: { service?: string; name?: string; version: string; instance?: string; user?: string | null; failed?: boolean; fp?: string | null; ts: number; ms?: number; status?: number; sampled?: boolean }): number {
  return Number(db.run(`INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed, user_id, fingerprint, sampled, env)
    VALUES(?, ?, ?, ?, 'http', ?, ?, ?, ?, ?, ?, ?, ?, 'production')`, (++seq).toString(16).padStart(32, '0'), o.service ?? 'shop', o.version, o.instance ?? 'shop:1', o.name ?? 'POST /checkout',
  o.status ?? (o.failed ? 500 : 200), o.ms ?? 20, o.ts, o.failed ? 1 : 0, o.user ?? null, o.fp ?? null, o.sampled ? 1 : 0).lastId);
}
function err(db: Db, fp: string, version: string, ts: number) {
  db.run("INSERT INTO errors(ts, service, version, fingerprint, class, message, operation, trace_id) VALUES(?, 'shop', ?, ?, 'TypeError', 'boom', 'POST /checkout', ?)", ts, version, fp, `t${++seq}`);
}

test('what stands out: a release that only the failing calls run', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version) VALUES('fp1', 'TypeError', 'boom', 'shop', 'POST /checkout', ?, ?, 40, '1.5.0')", now - 3600e3, now);
  for (let i = 0; i < 40; i++) tr(db, { version: '1.5.0', instance: `shop:${i % 3}`, user: `u${i}@acme.io`, failed: true, fp: 'fp1', ts: now - 60000 - i * 1000 });
  for (let i = 0; i < 300; i++) tr(db, { version: i % 5 === 0 ? '1.5.0' : '1.4.0', instance: `shop:${i % 3}`, user: `u${i}@${i % 2 ? 'acme.io' : 'globex.com'}`, ts: now - 60000 - i * 1000 });
  const s = errorStandsOut(db, { from: now - 3600e3, to: now }, 'fp1')!;
  assert.equal(s.issueCount, 40);
  assert.equal(s.comparisonCount, 300);
  assert.equal(s.findings[0].label, 'Release');
  assert.equal(s.findings[0].value, '1.5.0');
  assert.equal(s.findings[0].strength, 'strong');
  assert.deepEqual([s.findings[0].issue, s.findings[0].comparison], [{ n: 40, of: 40 }, { n: 60, of: 300 }]);
  assert.equal(s.plain, 'It only happens on version 1.5.0: roll back or fix that release.');
  const checked = Object.fromEntries(s.checked.map((c) => [c.label, c.note]));
  assert.match(checked.Instance, /spread like the normal calls/);
  assert.match(checked.Environment, /every call has the same: production/);
  assert.ok(s.findings.some((f) => f.label === 'Tenant' && f.value === 'acme.io' && f.strength === 'notable'), 'all failing users are acme.io, half of the normal ones');

  // No user at all: said so, not hidden.
  const noUser = compareSets(db, { issue: { where: "fingerprint = 'fp1' AND 0", args: [] }, comparison: { where: '1', args: [] }, issueLabel: 'x', comparisonLabel: 'y', dims: ['user'] });
  assert.equal(noUser.issueCount, 0);
});

test('did a release fix this: fixed, too early, better, still happening, nothing to compare', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const t0 = now - 5 * 3600e3;
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version) VALUES('fp', 'TypeError', 'boom', 'shop', 'POST /checkout', ?, ?, 50, '1.5.0')", t0, now);
  // Before: 1.5.0 fails 20% of 250 checkouts.
  for (let i = 0; i < 250; i++) { tr(db, { version: '1.5.0', ts: t0 + i * 10000, failed: i % 5 === 0, fp: i % 5 === 0 ? 'fp' : null }); if (i % 5 === 0) err(db, 'fp', '1.5.0', t0 + i * 10000); }
  // 1.5.1: 60 checkouts, none fails (12 expected) → fixed.
  for (let i = 0; i < 60; i++) tr(db, { version: '1.5.1', ts: now - 3600e3 + i * 1000 });
  // 1.5.2: 8 checkouts, none fails (1.6 expected) → too early.
  for (let i = 0; i < 8; i++) tr(db, { version: '1.5.2', ts: now - 1800e3 + i * 1000 });
  // 1.5.3: 100 checkouts, 2 fail (20 expected) → better.
  for (let i = 0; i < 100; i++) { tr(db, { version: '1.5.3', ts: now - 1200e3 + i * 1000, failed: i < 2 }); if (i < 2) err(db, 'fp', '1.5.3', now - 1200e3 + i * 1000); }
  // 1.5.4: 50 checkouts, 10 fail → still happening.
  for (let i = 0; i < 50; i++) { tr(db, { version: '1.5.4', ts: now - 600e3 + i * 1000, failed: i < 10 }); if (i < 10) err(db, 'fp', '1.5.4', now - 600e3 + i * 1000); }

  const v = (x: string) => releaseFix(db, 'fp', x)!;
  assert.equal(v('1.5.1').verdict, 'fixed');
  assert.match(v('1.5.1').reason, /^Not once in 60 requests to POST \/checkout on 1\.5\.1; about 12 were expected at the old rate \(20%\)\.$/);
  assert.equal(v('1.5.2').verdict, 'too_early');
  assert.ok((v('1.5.2').needMore ?? 0) > 0);
  assert.equal(v('1.5.3').verdict, 'better');
  assert.equal(v('1.5.4').verdict, 'not_fixed');
  assert.match(v('1.5.4').reason, /Still happening on 1\.5\.4: 10 times in 50 requests/);
  assert.deepEqual(releaseFixes(db, 'fp').map((f) => f.version), ['1.5.4', '1.5.3', '1.5.2', '1.5.1'], 'newest first, the first version left out');
  assert.equal(releaseFix(db, 'fp', '9.9.9'), null, 'a release that never served traffic');

  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count) VALUES('fresh', 'E', 'm', 'shop', 'POST /checkout', ?, ?, 1)", now - 60000, now);
  err(db, 'fresh', '1.5.4', now - 60000);
  assert.equal(releaseFix(db, 'fresh', '1.5.4')!.verdict, 'not_enough_data');
});

test('evidence: steps that got slower per request, releases, new errors, samples, what stands out', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  const start = now - 20 * 60000;
  // Before: GET /orders makes 1 query of 2 ms. During (1.5.0): 20 queries of 2 ms, and waits 150 ms for a connection.
  const span = (row: number, name: string, kind: string, self: number, count: number, ts: number) =>
    db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, duration, self, count, error, operation) VALUES(?, 't', 'shop', ?, ?, ?, ?, ?, ?, 0, 'GET /orders')`, row, name, kind, ts, self, self, count);
  for (let i = 0; i < 30; i++) {
    const a = tr(db, { name: 'GET /orders', version: '1.4.0', ts: start - 10 * 60000 + i * 1000, ms: 10, sampled: true });
    span(a, 'SELECT order_items', 'db', 2, 1, start - 10 * 60000 + i * 1000);
    const b = tr(db, { name: 'GET /orders', version: '1.5.0', ts: start + 60000 + i * 1000, ms: 200 + i, sampled: true, user: i < 28 ? 'bot@x.io' : `u${i}@y.io` });
    span(b, 'SELECT order_items', 'db', 40, 20, start + 60000 + i * 1000);
    span(b, 'connection wait (postgres)', 'pool', 150, 1, start + 60000 + i * 1000);
  }
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version) VALUES('nf', 'TimeoutError', 'pool timeout', 'shop', 'GET /orders', ?, ?, 3, '1.5.0')", start + 120000, now);
  const id = Number(db.run(`INSERT INTO anomalies(key, signal, target, service, name, direction, state, started, opened, last_eval, breaches, value, peak, expected, low, high, basis, group_id)
    VALUES('k', 'latency', 'http', 'shop', 'GET /orders', 'up', 'open', ?, ?, ?, 3, 220, 229, 10, 5, 15, 'week', NULL)`, start, start + 180000, now).lastId);
  db.run('UPDATE anomalies SET group_id = ? WHERE id = ?', id, id);

  const e = evidence(db, id, now)!;
  assert.equal(e.group.members.length, 1);
  const steps = e.steps[0];
  assert.equal(steps.route, 'GET /orders');
  assert.deepEqual(steps.requests, { before: 30, during: 30 });
  assert.equal(steps.changes[0].name, 'connection wait (postgres)', 'the biggest addition first');
  const q = steps.changes.find((c) => c.name === 'SELECT order_items')!;
  assert.deepEqual([q.before.perRequest, q.during.perRequest], [1, 20], 'an N+1: 1 → 20 calls per request');
  assert.ok(e.facts.some((f) => f.kind === 'step' && /"SELECT order_items" \(db\) takes 40 ms per request, was 2 ms, 1 → 20 calls per request/.test(f.text)));
  assert.ok(e.facts.some((f) => f.kind === 'release' && /shop 1\.5\.0 started serving \d+ min after this began/.test(f.text)));
  assert.ok(e.facts.some((f) => f.kind === 'new_error' && f.link === '/errors/nf'));
  assert.ok(e.facts.some((f) => f.kind === 'sample' && /^\/executions\/\d+$/.test(f.link!)));
  assert.deepEqual(e.facts.map((f) => f.id).slice(0, 3), ['E1', 'E2', 'E3']);
  // Calls slower than the normal range's top, against the rest of the route's calls.
  const so = anomalyStandsOut(db, db.get<Json>('SELECT * FROM anomalies WHERE id = ?', id) as any, now)!;
  assert.equal(so.issueLabel, 'calls slower than 15 ms');
});

test('investigation over the API and MCP', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0 });
  const db = srv.db as Db;
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version) VALUES('fp', 'TypeError', 'boom', 'shop', 'POST /checkout', ?, ?, 50, '1.5.0')", now - 5 * 3600e3, now);
  for (let i = 0; i < 100; i++) { tr(db, { version: '1.5.0', ts: now - 5 * 3600e3 + i * 10000, failed: i % 5 === 0, fp: i % 5 === 0 ? 'fp' : null }); if (i % 5 === 0) err(db, 'fp', '1.5.0', now - 5 * 3600e3 + i * 10000); }
  for (let i = 0; i < 40; i++) tr(db, { version: '1.5.1', ts: now - 600e3 + i * 1000 });
  const get = async (url: string) => (await srv.app.inject({ url })).json() as Json;
  assert.equal((await get('/api/errors/fp/fixes'))[0].verdict, 'fixed');
  assert.deepEqual((await get(`/api/errors/fixes?from=${now - 86400e3}&to=${now}`)).fp.version, '1.5.1');
  assert.equal((await get(`/api/errors/fp/standsout?from=${now - 86400e3}&to=${now}`)).findings[0].value, '1.5.0');
  assert.equal((await srv.app.inject({ url: '/api/anomalies/groups/999/evidence' })).statusCode, 404);
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = async (name: string, args: Json) => {
    const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return JSON.parse((r.json() as Json).result.content[0].text);
  };
  const tools = ((await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json() as Json).result.tools.map((t: Json) => t.name);
  for (const t of ['list_anomalies', 'investigate_anomaly', 'what_stands_out', 'did_release_fix']) assert.ok(tools.includes(t), t);
  assert.equal((await mcp('did_release_fix', { fingerprint: 'fp', version: '1.5.1' })).verdict, 'fixed');
  assert.equal((await mcp('what_stands_out', { fingerprint: 'fp' })).findings[0].label, 'Release');
  assert.deepEqual(await mcp('list_anomalies', {}), []);
  await srv.app.close();
});
