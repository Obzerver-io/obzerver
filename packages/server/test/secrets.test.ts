// Secrets in logs, on the server: redacted before storage even when the SDK didn't, grouped by the place in
// the code, a critical issue and an alert the first time (and again if it comes back after a fix).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;

test('a password in a log line is redacted, grouped, alerted on and turned into a critical issue', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const db = srv.db;
  const now = Date.now();
  let seq = 0;
  const trace = (name: string, ts: number) => ({
    traceId: (++seq).toString(16).padStart(32, '0'), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http', name, method: name.split(' ')[0], route: name.split(' ')[1], path: name.split(' ')[1],
    status: 401, ts, duration: 20, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false,
  });
  const send = (body: Json) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.7.0' }, service: { id: 'auth', version: '2.0.0', instance: 'h:1' }, ...body } });
  const settle = () => new Promise((r) => setTimeout(r, 30)); // alerts run right after ingest

  // An old SDK (or redaction turned off): the raw password arrives. The server redacts it before storing.
  const t1 = trace('POST /login', now - 60000);
  let r = await send({ traces: [t1], logs: [{ ts: now - 60000, level: 'warn', message: 'Login failed for maya password: hunter2', logger: 'AuthService', traceId: t1.traceId, spanId: null }] });
  assert.equal(r.statusCode, 200);
  await settle();
  assert.equal(db.get<Json>("SELECT message FROM logs WHERE logger = 'AuthService'")!.message, 'Login failed for maya password: [REDACTED]');

  let list = (await srv.app.inject({ method: 'GET', url: `/api/secrets?from=${now - 3600e3}&to=${now}` })).json();
  assert.equal(list.open, 1);
  const g = list.groups[0];
  assert.deepEqual([g.rule, g.label, g.source, g.service, g.operation, g.logger, g.detectedBy, g.firstVersion, g.inWindow], ['password', 'Password', 'log', 'auth', 'POST /login', 'AuthService', 'server', '2.0.0', 1]);
  assert.equal(g.sample, 'Login failed for maya password: [REDACTED]');

  const issue = db.get<Json>("SELECT * FROM issues WHERE source_type = 'secret'")!;
  assert.equal(issue.severity, 'critical');
  assert.match(issue.title, /^Secret leak: Password in logs of auth \(at POST \/login, logger AuthService\)/);
  assert.equal(g.issueId, issue.id);
  const ev = db.get<Json>("SELECT e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'secret_leak'")!;
  assert.match(ev.message, /Leaked: Password in logs of auth/);
  assert.match(ev.message, /redacted by the server before being stored/);

  // The same place again, now reported by an SDK that already redacted it: same group, no new issue or alert.
  const t2 = trace('POST /login', now - 30000);
  await send({ traces: [t2], secrets: [{ ts: now - 30000, source: 'log', rule: 'password', logger: 'AuthService', level: 'warn', operation: 'POST', traceId: t2.traceId, sample: 'Login failed for omer password: [REDACTED]', count: 4 }] });
  await settle();
  list = (await srv.app.inject({ method: 'GET', url: `/api/secrets?from=${now - 3600e3}&to=${now}` })).json();
  assert.equal(list.groups.length, 1, 'the trace resolves the operation, so it is the same place');
  assert.equal(list.groups[0].count, 5);
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM issues WHERE source_type = 'secret'")!.n, 1);
  assert.equal(db.get<Json>("SELECT COUNT(*) n FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'secret_leak'")!.n, 1);

  // A JWT in an error message: its own place, its own issue.
  await send({ errors: [{ ts: now - 20000, fingerprint: 'f1', class: 'Error', message: 'upstream said token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl invalid', stack: 'Error: x', frames: [], handled: false, operation: 'GET /me', kind: 'http' }] });
  await settle();
  assert.equal(db.get<Json>("SELECT message FROM errors WHERE fingerprint = 'f1'")!.message, 'upstream said token [REDACTED] invalid');
  assert.equal(db.get<Json>("SELECT message FROM error_groups WHERE fingerprint = 'f1'")!.message, 'upstream said token [REDACTED] invalid');

  // Fixed... and back: reopened, the issue reopens, and it alerts again.
  const fp = g.fingerprint;
  await srv.app.inject({ method: 'POST', url: `/api/secrets/${fp}`, payload: { status: 'resolved' } });
  db.run("UPDATE issues SET status = 'resolved' WHERE id = ?", issue.id);
  const later = Date.now() + 1000; // after the fix was marked
  const t3 = trace('POST /login', later);
  await send({ traces: [t3], logs: [{ ts: later, level: 'warn', message: 'retry {"user":"maya","password":"Winter2026!"}', logger: 'AuthService', traceId: t3.traceId, spanId: null }] });
  await settle();
  assert.equal(db.get<Json>('SELECT status FROM secret_groups WHERE fingerprint = ?', fp)!.status, 'open');
  assert.equal(db.get<Json>('SELECT status FROM issues WHERE id = ?', issue.id)!.status, 'open');
  const again = db.all<Json>("SELECT e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'secret_leak' ORDER BY e.id");
  assert.match(again[again.length - 1].message, /^Leaked again after being marked fixed/);

  // Ignored places stay quiet.
  await srv.app.inject({ method: 'POST', url: `/api/secrets/${fp}`, payload: { status: 'ignored' } });
  const before = db.get<Json>('SELECT COUNT(*) n FROM alert_events')!.n;
  await send({ logs: [{ ts: later + 1000, level: 'warn', message: 'password=qwerty123', logger: 'AuthService', traceId: t3.traceId, spanId: null }] });
  await settle();
  assert.equal(db.get<Json>('SELECT COUNT(*) n FROM alert_events')!.n, before);

  // The values are nowhere in the database.
  const dump = JSON.stringify(['logs', 'errors', 'error_groups', 'secret_groups', 'secret_findings', 'issues', 'alert_events'].map((t) => db.all(`SELECT * FROM ${t}`)));
  for (const v of ['hunter2', 'Winter2026!', 'qwerty123', 'c2lnbmF0dXJl']) assert.ok(!dump.includes(v), `${v} must not be stored`);

  const meta = (await srv.app.inject({ method: 'GET', url: '/api/meta' })).json();
  assert.equal(meta.openSecrets, 1, 'the JWT place; the password place is ignored');
  const ov = (await srv.app.inject({ method: 'GET', url: `/api/overview?from=${now - 3600e3}&to=${later + 5000}` })).json();
  assert.equal(ov.secrets.open, 1);

  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const m = (await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_secret_leaks', arguments: { minutes: 120 } } } })).json();
  const leaks = JSON.parse(m.result.content[0].text);
  assert.deepEqual(leaks.map((x: Json) => x.rule).sort(), ['jwt', 'password']);
  await srv.app.close();
});
