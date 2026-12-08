// 0.26.0: the incident investigation. Three incidents built from rows, each with one real cause, and what the six
// checks conclude: a release that broke a line of code, an outbound service that started failing, and SQL Server
// blocking that the app has nothing to do with (ruled out, not blamed). Then the API and the MCP tool.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { investigation, investigationMarkdown, fixPrompt, FIX_PROMPT_MAX } from '../dist/investigation.js';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();
const start = now - 20 * 60000;

const FRAMES = (line: number) => JSON.stringify([
  { fn: 'PaymentsService.charge', file: '/app/src/pay.ts', rel: 'src/pay.ts', line, inApp: true,
    context: { start: line - 2, lines: ['  const card = await vault.get(user.cardId);', '  const total = cart.total;', '  return stripe.charge(card.token, total.amount);', '}', ''] } },
  { fn: 'Layer.handle', file: '/app/node_modules/express/lib/router/layer.js', rel: 'node_modules/express/lib/router/layer.js', line: 95, inApp: false },
]);

interface Call { version: string; ts: number; failed?: boolean; line?: number; stripe?: { ms: number; error?: boolean }; mssql?: boolean; user?: string }
function call(db: Db, c: Call): void {
  const traceId = (++seq).toString(16).padStart(32, '0');
  const row = Number(db.run(`INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed, user_id, fingerprint, sampled, env, error_class)
    VALUES(?, 'shop', ?, 'shop:1', 'http', 'POST /checkout', ?, ?, ?, ?, ?, ?, 1, 'production', ?)`, traceId, c.version, c.failed ? 500 : 200, 40, c.ts, c.failed ? 1 : 0,
  c.user ?? `u${seq % 40}@acme.io`, c.failed ? 'fp-pay' : null, c.failed ? 'TypeError' : null).lastId);
  const span = (name: string, kind: string, ms: number, extra: { host?: string; system?: string; error?: boolean } = {}) =>
    db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, duration, self, count, error, host, system, operation) VALUES(?, ?, 'shop', ?, ?, ?, ?, ?, 1, ?, ?, ?, 'POST /checkout')`,
      row, traceId, name, kind, c.ts, ms, ms, extra.error ? 1 : 0, extra.host ?? null, extra.system ?? null);
  span('SELECT carts', 'db', 3, { system: c.mssql ? 'mssql' : 'postgres' });
  if (c.stripe) span('POST api.stripe.com', 'http', c.stripe.ms, { host: 'api.stripe.com', error: c.stripe.error });
  if (c.failed) db.run(`INSERT INTO errors(ts, service, version, trace_id, fingerprint, class, message, frames, operation) VALUES(?, 'shop', ?, ?, 'fp-pay', 'TypeError', ?, ?, 'POST /checkout')`,
    c.ts, c.version, traceId, "Cannot read properties of undefined (reading 'amount')", FRAMES(c.line ?? 84));
}
function anomaly(db: Db): number {
  const id = Number(db.run(`INSERT INTO anomalies(key, signal, target, service, name, direction, state, started, opened, last_eval, breaches, value, peak, expected, low, high, basis, group_id)
    VALUES('k', 'errors', 'http', 'shop', 'POST /checkout', 'up', 'open', ?, ?, ?, 3, 0.4, 0.5, 0.01, 0, 0.02, 'week', NULL)`, start, start + 180000, now).lastId);
  db.run('UPDATE anomalies SET group_id = ? WHERE id = ?', id, id);
  db.run("INSERT INTO error_groups(fingerprint, class, message, service, operation, first_seen, last_seen, count, first_version) VALUES('fp-pay', 'TypeError', 'Cannot read properties of undefined', 'shop', 'POST /checkout', ?, ?, 30, '2.0.0')", start, now);
  return id;
}
const hyp = (inv: Json, kind: string) => inv.hypotheses.find((h: Json) => h.kind === kind);

test('a release that broke a line: release and code validated, stripe and the database ruled out', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  // Before: 1.9.0, all fine, stripe answers in 80 ms. During: 2.0.0 started 5 min before; 40% of calls throw from src/pay.ts:84.
  for (let i = 0; i < 60; i++) call(db, { version: '1.9.0', ts: start - 15 * 60000 + i * 10000, stripe: { ms: 80 } });
  for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start + 30000 + i * 10000, failed: i % 5 < 2, stripe: { ms: 82 } });
  // 2.0.0 started serving 5 min before, on OK calls of other routes too.
  db.run("INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed, sampled) VALUES('r', 'shop', '2.0.0', 'http', 'GET /health', 200, 1, ?, 0, 0)", start - 5 * 60000);
  const inv = investigation(db, anomaly(db), now)! as Json;

  assert.equal(hyp(inv, 'release').state, 'validated', hyp(inv, 'release').why);
  assert.match(hyp(inv, 'release').title, /2\.0\.0/);
  assert.equal(hyp(inv, 'dependency').state, 'invalidated', 'stripe answered as usual');
  assert.equal(hyp(inv, 'database').state, 'invalidated');
  assert.equal(inv.suspect.kind, 'frame');
  assert.equal(`${inv.suspect.file}:${inv.suspect.line}`, 'src/pay.ts:84');
  assert.equal(inv.suspect.fn, 'PaymentsService.charge');
  assert.deepEqual(inv.suspect.failing, { n: 24, of: 24 });
  assert.equal(inv.suspect.firstVersion, '2.0.0');
  assert.equal(inv.suspect.confidence, 'high');
  assert.ok(inv.suspect.context.lines.length >= 3);
  assert.equal(hyp(inv, 'code').state, 'validated');
  assert.equal(inv.state, 'explained');
  assert.match(inv.summary, /^Most likely the release 2\.0\.0: .*src\/pay\.ts:84 \(PaymentsService\.charge\)/);
  assert.deepEqual(inv.checks.map((c: Json) => [c.step, c.state]), [[1, 'found'], [2, 'found'], [3, 'clear'], [4, 'clear'], [5, 'clear'], [6, 'found']], 'inside the window every call runs 2.0.0: failing and OK calls look alike');
  // Every fact a hypothesis cites exists.
  const ids = new Set(inv.evidence.facts.map((f: Json) => f.id));
  for (const h of inv.hypotheses) for (const f of h.facts) assert.ok(ids.has(f), `${h.kind} cites ${f}`);

  const md = investigationMarkdown(inv as any, 'https://obz.example');
  assert.match(md, /^# Investigation: /);
  assert.match(md, /`src\/pay\.ts:84` in `PaymentsService\.charge` \(high confidence\)/);
  assert.match(md, /\n {2}84 ▶ +return stripe\.charge\(card\.token, total\.amount\);/, 'the suspect line is marked');
  assert.match(md, /❌ ruled out/);
  assert.match(md, /https:\/\/obz\.example\/errors\/fp-pay/);
  assert.match(md, /get_investigation/);
});

test('an outbound service that started failing: the dependency is the cause, the release is not', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start - 15 * 60000 + i * 10000, stripe: { ms: 80 } });
  for (let i = 0; i < 60; i++) { const bad = i % 5 < 2; call(db, { version: '2.0.0', ts: start + 30000 + i * 10000, failed: bad, line: 86, stripe: { ms: bad ? 3000 : 90, error: bad } }); }
  const inv = investigation(db, anomaly(db), now)! as Json;
  const dep = hyp(inv, 'dependency');
  assert.equal(dep.state, 'validated');
  assert.match(dep.title, /api\.stripe\.com/);
  const d = inv.dependencies[0];
  assert.equal(d.host, 'api.stripe.com');
  assert.deepEqual([d.failed.before, d.failed.during], [0, 0.4]);
  assert.ok(d.msPerCall.during > 10 * d.msPerCall.before);
  assert.equal(hyp(inv, 'release').state, 'inconclusive', 'the same release served it fine before');
  assert.match(hyp(inv, 'release').why, /served these calls fine for 15 min \(60 calls\)/);
  assert.match(inv.summary, /^Most likely an outbound service: api\.stripe\.com/);
  assert.ok(inv.evidence.facts.some((f: Json) => f.kind === 'dependency' && /shop → api\.stripe\.com: 40% of calls failed \(0% before\)/.test(f.text)));
});

test('SQL Server blocking an app does not use is ruled out, and the same blocking counts for one that does', () => {
  for (const mssql of [false, true]) {
    const db = new Db(':memory:');
    bootstrap(db);
    for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start - 15 * 60000 + i * 10000, mssql });
    for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start + 30000 + i * 10000, failed: i % 5 < 2, mssql });
    db.run("INSERT INTO mssql_servers(id, name, host, created) VALUES('s1', 'orders-sql', 'sql1', ?)", now);
    db.run("INSERT INTO mssql_blocking(server, ts, last_seen, head_key, head_session, blocked_max, wait_max_ms, head_statement) VALUES('s1', ?, ?, 'h', 51, 7, 9000, 'UPDATE Orders SET Status = ?')", start + 60000, start + 300000);
    const inv = investigation(db, anomaly(db), now)! as Json;
    const h = hyp(inv, 'database');
    if (!mssql) {
      assert.equal(h.state, 'invalidated', 'postgres app: SQL Server is not its database');
      assert.equal(inv.database.blocking.length, 0);
    } else {
      assert.equal(h.state, 'validated');
      assert.equal(inv.database.blocking[0].server, 'orders-sql');
      assert.ok(inv.evidence.facts.some((f: Json) => f.kind === 'database' && /orders-sql: a blocking chain held up 7 sessions for up to 9 s behind "UPDATE Orders SET Status = \?"/.test(f.text)));
    }
  }
});

test('the investigation over the API and the MCP tool', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0 });
  try {
    const db = srv.db as Db;
    for (let i = 0; i < 60; i++) call(db, { version: '1.9.0', ts: start - 15 * 60000 + i * 10000 });
    for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start + 30000 + i * 10000, failed: i % 5 < 2 });
    const id = anomaly(db);
    const res = await srv.app.inject({ method: 'GET', url: `/api/anomalies/groups/${id}/investigation` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.suspect.file, 'src/pay.ts');
    assert.match(body.markdown, /# Investigation: /);
    assert.match(body.fixPrompt, /^Fix a production bug that Obzerver found/, '0.26.1: Fix with AI');
    assert.equal((await srv.app.inject({ method: 'GET', url: '/api/anomalies/groups/9999/investigation' })).statusCode, 404);

    const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
    const mcp = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_investigation', arguments: { groupId: id } } } });
    assert.equal(mcp.statusCode, 200, mcp.body);
    const out = JSON.parse((mcp.json() as Json).result.content[0].text);
    assert.equal(out.state, 'explained');
    assert.match(out.markdown, /src\/pay\.ts:84/);
    assert.match(out.fixPrompt, /Open src\/pay\.ts and read `PaymentsService\.charge`/);
  } finally { await srv.app.close(); }
});

test('0.26.1 Fix with AI: the prompt says what, where, the evidence, what was ruled out and how to work, and fits a Cursor link', () => {
  const db = new Db(':memory:');
  bootstrap(db);
  for (let i = 0; i < 60; i++) call(db, { version: '1.9.0', ts: start - 15 * 60000 + i * 10000, stripe: { ms: 80 } });
  for (let i = 0; i < 60; i++) call(db, { version: '2.0.0', ts: start + 30000 + i * 10000, failed: i % 5 < 2, stripe: { ms: 82 } });
  db.run("INSERT INTO traces(trace_id, service, version, kind, name, status, duration, ts, failed, sampled) VALUES('r', 'shop', '2.0.0', 'http', 'GET /health', 200, 1, ?, 0, 0)", start - 5 * 60000);
  const inv = investigation(db, anomaly(db), now)!;
  const p = fixPrompt(inv, 'https://obz.example')!;
  assert.match(p, /^Fix a production bug that Obzerver found: /);
  assert.match(p, /What Obzerver concluded: Most likely the release 2\.0\.0/);
  assert.match(p, /Where: `src\/pay\.ts:84` in `PaymentsService\.charge`\. 24 of 24 failing calls \(100%\) threw from here/);
  assert.match(p, /Error: TypeError: Cannot read properties of undefined \(reading 'amount'\)/);
  assert.match(p, /\n {2}84 ▶ +return stripe\.charge\(card\.token, total\.amount\);/);
  assert.match(p, /Ruled out: more traffic, an outbound service, the database\./);
  assert.match(p, /1\. Open src\/pay\.ts and read `PaymentsService\.charge`\. Confirm the code explains the error above before changing anything; if it doesn't, stop and say what you found\./);
  assert.match(p, /3\. Add a test that reproduces it: it fails before the change and passes after\./);
  assert.match(p, /More: https:\/\/obz\.example\/investigations\/\d+ · error group https:\/\/obz\.example\/errors\/fp-pay\. With the Obzerver MCP server: get_investigation/);
  assert.ok(p.length <= FIX_PROMPT_MAX);
  assert.ok(`cursor://anysphere.cursor-deeplink/prompt?text=${encodeURIComponent(p)}`.length < 8000, 'fits a Cursor prompt link');

  // Something else unusual at the same time is named apart, without its facts: the agent fixes one thing.
  const two = fixPrompt({ ...inv, hypotheses: inv.hypotheses.map((h) => (h.kind === 'database' ? { ...h, state: 'validated' as const, facts: ['E99'] } : h)) })!;
  assert.match(two, /Also unusual at the same time, not part of this fix: the database\./);
  assert.doesNotMatch(two, /Ruled out: .*the database/);
  // Too long: facts and source lines go first; where, the error and the steps stay.
  const short = fixPrompt(inv, 'https://obz.example', 1100)!;
  assert.ok(short.length <= 1100, `${short.length}`);
  assert.match(short, /Where: `src\/pay\.ts:84`/);
  assert.match(short, /84 ▶/);
  assert.doesNotMatch(short, /\n {2}82 /, 'only the suspect line is left');
  assert.match(short, /5\. Summarize/);

  // Not specific enough (medium confidence): no prompt, the page offers the investigation instead.
  assert.equal(fixPrompt({ ...inv, suspect: { ...inv.suspect!, confidence: 'medium' } }), null);
  assert.equal(fixPrompt({ ...inv, suspect: null }), null);
});
