// 0.31.2: the investigation goes deeper when the seven checks leave no clear cause. Four incidents built from rows:
// an N+1 query a release brought in, a release that is ruled out because the version before fails alike, a SQL Server
// blocking chain traced back to the route that holds the locks, and a negative one where nothing deeper is there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { investigation, investigationMarkdown } from '../dist/investigation.js';
import { MAX_STEPS, doubleRuns } from '../dist/deeper.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();
const start = now - 20 * 60000;

interface Req { route?: string; version: string; ts: number; failed?: boolean; duration?: number; kind?: string; instance?: string; tenant?: string; user?: string; spans?: Array<{ name: string; kind?: string; ms: number; count?: number; session?: number; system?: string }> }
function req(db: Db, r: Req): number {
  const traceId = (++seq).toString(16).padStart(32, '0');
  const route = r.route ?? 'GET /orders/:id';
  const row = Number(db.run(`INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed, fingerprint, sampled, env, tenant_id, user_id)
    VALUES(?, 'shop', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'production', ?, ?)`, traceId, r.version, r.instance ?? 'shop:1', r.kind ?? 'http', route, r.failed ? 500 : 200, r.duration ?? 40, r.ts, r.failed ? 1 : 0, r.failed ? 'fp-x' : null, r.tenant ?? null, r.user ?? null).lastId);
  for (const s of r.spans ?? [])
    db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, start, duration, self, count, error, system, operation, session_id) VALUES(?, ?, 'shop', ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?)`,
      row, traceId, s.name, s.kind ?? 'db', r.ts, s.ms, s.ms, s.count ?? 1, s.system ?? 'postgres', route, s.session ?? null);
  return row;
}
function anomaly(db: Db, signal: 'errors' | 'latency', route = 'GET /orders/:id'): number {
  const id = Number(db.run(`INSERT INTO anomalies(key, signal, target, service, name, direction, state, started, opened, last_eval, breaches, value, peak, expected, low, high, basis, group_id)
    VALUES('k', ?, 'http', 'shop', ?, 'up', 'open', ?, ?, ?, 3, 0.4, 0.5, 0.01, 0, 0.02, 'week', NULL)`, signal, route, start, start + 180000, now).lastId);
  db.run('UPDATE anomalies SET group_id = ? WHERE id = ?', id, id);
  return id;
}
const fresh = () => { const db = new Db(':memory:'); bootstrap(db); return db; };
const hyp = (inv: Json, kind: string) => inv.hypotheses.find((h: Json) => h.kind === kind);

test('an N+1 query a release brought in: more calls per request, since 1.5.0', () => {
  const db = fresh();
  const q = 'SELECT * FROM order_items WHERE order_id = ?';
  // Before: 1.4.0, one query per request. 1.5.0 started 3 min before the anomaly: the same query 20 times per request.
  for (let i = 0; i < 110; i++) req(db, { version: '1.4.0', ts: start - 40 * 60000 + i * 20000, duration: 30, spans: [{ name: q, ms: 3 }] });
  for (let i = 0; i < 50; i++) req(db, { version: '1.5.0', ts: start - 3 * 60000 + i * 25000, duration: 90, spans: [{ name: q, ms: 60, count: 20 }] });
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  const d = inv.deeper;
  assert.equal(d.ran, true, d.why);
  const qs = d.steps.map((s: Json) => s.question);
  assert.ok(qs.some((x: string) => /more calls, or slower calls\?$/.test(x)), qs.join(' | '));
  const more = d.steps.find((s: Json) => /more calls, or slower calls/.test(s.question));
  assert.equal(more.state, 'found');
  assert.match(more.answer, /^More calls: 20 per request now, [1-4](\.\d)? before/);
  const since = d.steps.find((s: Json) => s.question === 'Since which release?');
  assert.equal(since.after, more.id, 'the release question follows the answer that asked it');
  assert.match(since.answer, /^1\.5\.0: 20 calls per request on it, 1 on 1\.4\.0/);
  assert.equal(d.conclusion.confidence, 'high');
  assert.match(d.conclusion.text, /^An N\+1 query that 1\.5\.0 brought in/);
  assert.match(inv.summary, /^Most likely: an N\+1 query that 1\.5\.0 brought in/);
  assert.equal(inv.state, 'explained');
  // Every fact a step cites exists, and the Markdown carries the path.
  const ids = new Set(inv.evidence.facts.map((f: Json) => f.id));
  for (const s of d.steps) for (const f of s.facts) assert.ok(ids.has(f), `${s.id} cites ${f}`);
  const md = investigationMarkdown(inv as any);
  assert.match(md, /## Went deeper/);
  assert.match(md, /\*\*Since which release\?\*\* 1\.5\.0/);
  assert.match(md, /Conclusion \(high confidence\): An N\+1 query/);
});

test('a release ruled out: the version before fails just as often during the same minutes', () => {
  const db = fresh();
  for (let i = 0; i < 60; i++) req(db, { version: '2.0.0', ts: start - 30 * 60000 + i * 20000 });
  // 2.1.0 starts rolling out 5 min before; during it, both versions serve and both fail about 40%.
  for (let i = 0; i < 80; i++) req(db, { version: i % 2 ? '2.1.0' : '2.0.0', ts: start - 5 * 60000 + i * 15000 + (i % 2 ? 0 : 1), failed: i >= 20 && i % 5 < 2 });
  const inv = investigation(db, anomaly(db, 'errors'), now)! as Json;
  const st = inv.deeper.steps.find((s: Json) => /^Is 2\.0\.0, which served alongside 2\.1\.0, affected too\?$/.test(s.question));
  assert.ok(st, inv.deeper.steps.map((s: Json) => s.question).join(' | '));
  assert.equal(st.state, 'clear');
  assert.match(st.answer, /^Yes: .* Both versions are hit alike, so the release did not cause it\.$/);
  assert.ok(inv.deeper.ruledOut.includes('the release 2.1.0'));
  assert.equal(hyp(inv, 'release').state, 'invalidated', 'the release hypothesis follows the deeper answer');
  assert.ok(hyp(inv, 'release').facts.includes(st.facts[0]));
});

test('SQL Server lock waits → the session that held the locks → its request → that route runs 4× as often', () => {
  const db = fresh();
  db.run("INSERT INTO mssql_servers(id, name, host, created) VALUES('s1', 'orders-sql', 'sql1', ?)", now);
  const q = 'SELECT * FROM Orders WHERE Id = ?';
  // The slow route waits on SQL Server; reports/export runs 4x more often during it and its UPDATE holds the locks.
  for (let i = 0; i < 40; i++) req(db, { version: '3.0.0', ts: start - 20 * 60000 + i * 30000, spans: [{ name: q, ms: 4, system: 'mssql' }] });
  for (let i = 0; i < 40; i++) req(db, { version: '3.0.0', ts: start + 20000 + i * 25000, duration: 900, spans: [{ name: q, ms: 800, system: 'mssql' }] });
  for (let i = 0; i < 5; i++) req(db, { route: 'POST /reports/export', version: '3.0.0', ts: start - 18 * 60000 + i * 200000, spans: [{ name: 'UPDATE Orders SET Exported = 1', ms: 50, system: 'mssql' }] });
  const headAt = start + 120000;
  for (let i = 0; i < 20; i++) req(db, { route: 'POST /reports/export', version: '3.0.0', ts: i === 3 ? headAt : start + 10000 + i * 50000, spans: [{ name: 'UPDATE Orders SET Exported = 1', ms: 4000, system: 'mssql', session: i === 3 ? 58 : 60 + i }] });
  for (let m = 0; m < 20; m++) {
    db.run("INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, 's1', '', 0, 0, 0, 60000)", start - 20 * 60000 + m * 60000);
    db.run("INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, 's1', 'LCK_M_U', 200, 0, 1, 60000)", start - 20 * 60000 + m * 60000);
    db.run("INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, 's1', '', 0, 0, 0, 60000)", start + 30000 + m * 60000);
    db.run("INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, 's1', 'LCK_M_U', 41000, 0, 30, 60000)", start + 30000 + m * 60000);
  }
  db.run(`INSERT INTO mssql_blocking(server, ts, last_seen, head_key, head_session, head_req_start, head_program, blocked_max, wait_max_ms, wait_total_ms, head_statement)
    VALUES('s1', ?, ?, 'h', 58, ?, 'shop', 7, 9000, 50000, 'UPDATE Orders SET Exported = 1')`, headAt + 500, start + 300000, headAt);
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  const by = (re: RegExp) => inv.deeper.steps.find((s: Json) => re.test(s.question));
  assert.match(by(/^Which kind of SQL Server wait grew\?$/).answer, /^Lock waits: 41 s per minute during it, 200 ms before\.$/);
  assert.match(by(/^Who held the locks\?$/).answer, /^Session 58, running "UPDATE Orders SET Exported = 1", held up 7 sessions\.$/);
  const which = by(/^Which request was it\?$/);
  assert.equal(which.answer, 'POST /reports/export (shop).');
  assert.match(which.link, /^\/executions\/\d+$/);
  assert.match(by(/^Did POST \/reports\/export change\?$/).answer, /^It runs 4× as often/);
  assert.equal(inv.deeper.conclusion.confidence, 'high');
  assert.match(inv.deeper.conclusion.text, /^POST \/reports\/export holds locks that block the others, and it runs 4× as often/);
  // The path: each question follows the one that asked it.
  const chain = ['Which kind of SQL Server wait grew?', 'Who held the locks?', 'Which request was it?', 'Did POST /reports/export change?'].map((q) => inv.deeper.steps.find((s: Json) => s.question === q));
  for (let i = 1; i < chain.length; i++) assert.equal(chain[i].after, chain[i - 1].id);
  assert.ok(inv.deeper.steps.length <= MAX_STEPS);
});

test('negative: errors with no release, no database and no pattern to follow find nothing deeper, and say so', () => {
  const db = fresh();
  for (let i = 0; i < 60; i++) req(db, { version: '1.0.0', ts: start - 30 * 60000 + i * 30000 });
  for (let i = 0; i < 38; i++) req(db, { version: '1.0.0', ts: start + 10000 + i * 30000, failed: i % 4 === 0 });
  const inv = investigation(db, anomaly(db, 'errors'), now)! as Json;
  assert.equal(inv.deeper.ran, true);
  assert.equal(inv.deeper.conclusion, null, 'no cause invented');
  assert.equal(inv.deeper.steps.filter((s: Json) => s.state === 'found').length, 0);
  assert.match(inv.deeper.why, /no finding had a deeper question to follow|followed the strongest finding/);
  assert.doesNotMatch(inv.summary, /^Most likely/);
});

// ---- 0.31.3: five more paths.
const concl = (inv: Json) => inv.deeper.conclusion?.text ?? `(none: ${inv.deeper.why}; ${inv.deeper.steps.map((s: Json) => s.question + ' → ' + s.answer).join(' | ')})`;

test('pool waits: GET /reports holds the connections longer', () => {
  const db = fresh();
  for (let i = 0; i < 110; i++) {
    const ts = start - 40 * 60000 + i * 20000;
    req(db, { version: '1.4.0', ts, duration: 30, spans: [{ name: 'connection wait (postgres)', kind: 'pool', ms: 2 }, { name: 'SELECT * FROM orders WHERE id = ?', ms: 4 }] });
    req(db, { route: 'GET /reports', version: '1.4.0', ts: ts + 5000, duration: 220, spans: [{ name: 'SELECT * FROM report_rows', ms: 200 }] });
  }
  for (let i = 0; i < 60; i++) {
    const ts = start + i * 18000;
    req(db, { version: '1.4.0', ts, duration: 900, spans: [{ name: 'connection wait (postgres)', kind: 'pool', ms: 850 }, { name: 'SELECT * FROM orders WHERE id = ?', ms: 4 }] });
    req(db, { route: 'GET /reports', version: '1.4.0', ts: ts + 5000, duration: 4300, spans: [{ name: 'SELECT * FROM report_rows', ms: 4200 }] });
  }
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  const st = inv.deeper.steps.find((s: Json) => /who holds the connections\?$/.test(s.question));
  assert.ok(st, concl(inv));
  assert.equal(st.state, 'found');
  assert.match(st.answer, /^GET \/reports holds one 4\.2 ?s per request \(200 ?ms before\)/);
  assert.match(concl(inv), /^GET \/reports holds a database connection 4\.2 ?s per request/);
  assert.equal(inv.deeper.conclusion.confidence, 'high');
});

test('one tenant floods the system: acme, mostly POST /export, from one user', () => {
  const db = fresh();
  for (let i = 0; i < 120; i++) req(db, { version: '1.4.0', ts: start - 40 * 60000 + i * 18000, tenant: i % 20 === 0 ? 'acme' : `t${i % 7}`, user: `u${i % 9}` });
  for (let i = 0; i < 100; i++) req(db, { version: '1.4.0', ts: start + i * 6000, duration: 400, tenant: `t${i % 7}`, user: `u${i % 9}` });
  for (let i = 0; i < 300; i++) req(db, { route: 'POST /export', version: '1.4.0', ts: start + i * 2000, duration: 400, tenant: 'acme', user: i % 10 ? 'bot@acme.io' : 'dana@acme.io' });
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  assert.match(concl(inv), /^The tenant acme floods the system: 7\d% of the calls \([\d.]+% before\), mostly POST \/export, nearly all from bot@acme\.io/);
  const on = inv.deeper.steps.find((s: Json) => s.question === 'On what?');
  assert.ok(on.after, 'follows the flooding answer');
});

test('a scheduled job runs once per instance after a scale-up', () => {
  const db = fresh();
  for (let h = 0; h < 6; h++) req(db, { route: 'nightly-sync', kind: 'job', version: '1.4.0', ts: start - (6 - h) * 3600000, duration: 60000 });
  for (let i = 0; i < 110; i++) req(db, { version: '1.4.0', ts: start - 40 * 60000 + i * 20000 });
  req(db, { version: '1.4.0', instance: 'shop:2', ts: start - 4 * 60000 });
  req(db, { route: 'nightly-sync', kind: 'job', version: '1.4.0', ts: start + 60000, duration: 60000 });
  req(db, { route: 'nightly-sync', kind: 'job', version: '1.4.0', instance: 'shop:2', ts: start + 61000, duration: 60000 });
  for (let i = 0; i < 50; i++) req(db, { version: '1.4.0', ts: start + i * 20000, duration: 600 });
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  assert.match(concl(inv), /^nightly-sync runs once per instance: 2 runs at \d\d:\d\d UTC since shop:2 came up/);
  const s = inv.deeper.steps.find((x: Json) => x.question === 'Since when?');
  assert.match(s.answer, /when shop:2 first appeared/);
});

function llm(db: Db, op: string, ts: number, duration: number, tokens: number, status = 200) {
  db.run(`INSERT INTO llm_calls(ts, service, operation, provider, model, duration, status, input_tokens) VALUES(?, 'shop', ?, 'openai', 'gpt-5', ?, ?, ?)`, ts, op, duration, status, tokens);
}
test('a slower LLM provider: only this route, because it sends more text', () => {
  const db = fresh();
  for (let i = 0; i < 110; i++) { const ts = start - 40 * 60000 + i * 20000; req(db, { version: '1.4.0', ts }); llm(db, 'GET /orders/:id', ts, 900, 1200); llm(db, 'POST /chat', ts, 800, 1000); }
  for (let i = 0; i < 50; i++) { const ts = start + i * 20000; req(db, { version: '1.4.0', ts, duration: 4200 }); llm(db, 'GET /orders/:id', ts, 4000, 9000); llm(db, 'POST /chat', ts, 820, 1000); }
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  const s = inv.deeper.steps.find((x: Json) => x.question === 'Slower everywhere, or only here?');
  assert.ok(s, concl(inv));
  assert.match(s.answer, /^Only here: other routes still get openai in 8\d\d ?ms\. This route sends more text: 9000 input tokens a call, 1\d{3} before\./);
  assert.match(concl(inv), /^GET \/orders\/:id sends openai more text/);
});
test('a slower LLM provider everywhere: the provider, not the code', () => {
  const db = fresh();
  for (let i = 0; i < 110; i++) { const ts = start - 40 * 60000 + i * 20000; req(db, { version: '1.4.0', ts }); llm(db, 'GET /orders/:id', ts, 900, 1200); llm(db, 'POST /chat', ts, 800, 1000); }
  for (let i = 0; i < 50; i++) { const ts = start + i * 20000; req(db, { version: '1.4.0', ts, duration: 4200 }); llm(db, 'GET /orders/:id', ts, 4000, 1200, i % 5 ? 200 : 429); llm(db, 'POST /chat', ts, 3900, 1000); }
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  assert.match(concl(inv), /^openai got slower for every route: 4(\.0)? ?s a call, 9\d\d ?ms before/);
  assert.match(inv.deeper.steps[0].answer, /10 hit its rate limit/);
});

test('a starved .NET thread pool since 2.0.0', () => {
  const db = fresh();
  for (let i = 0; i < 110; i++) req(db, { version: '1.9.0', ts: start - 40 * 60000 + i * 20000 });
  for (let i = 0; i < 70; i++) req(db, { version: '2.0.0', ts: start - 5 * 60000 + i * 20000, duration: 2000 });
  for (let t = start - 40 * 60000; t <= now; t += 15000)
    db.run("INSERT INTO runtime(ts, service, instance, tp_queue, tp_threads) VALUES(?, 'shop', 'shop:1', ?, ?)", t, t < start - 4 * 60000 ? 1 : 45, t < start - 4 * 60000 ? 12 : 60);
  const inv = investigation(db, anomaly(db, 'latency'), now)! as Json;
  assert.match(concl(inv), /^The \.NET thread pool is starved: \d+ work items wait for a thread since 2\.0\.0/);
});

type Run = { name: string; service: string; instance: string | null; ts: number };

// 0.32.8: finding jobs that ran twice compared every run with every other one, on the event loop. The one-pass
// version must find exactly the same ones.
test('jobs that ran twice: one pass finds what comparing every pair does', () => {
  const everyPair = (rows: Run[]) => {
    const out: Array<{ name: string; service: string; ts: number; instances: string[] }> = [];
    for (let i = 0; i < rows.length; i++) {
      const same = rows.filter((r, j) => j > i && r.name === rows[i].name && r.ts - rows[i].ts <= 60000 && r.instance && r.instance !== rows[i].instance);
      if (same.length && !out.some((o) => o.name === rows[i].name && Math.abs(o.ts - rows[i].ts) <= 60000)) out.push({ name: rows[i].name, service: rows[i].service, ts: rows[i].ts, instances: [rows[i].instance ?? '?', ...same.map((r) => r.instance!)] });
    }
    return out;
  };
  // A fixed random stream, so a failure repeats.
  let s = 328;
  const rnd = (n: number) => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return (s >>> 8) % n; };
  let found = 0;
  for (let k = 0; k < 3000; k++) {
    const rows = Array.from({ length: rnd(40) }, (): Run => ({ name: `job-${rnd(4)}`, service: 'shop', instance: [null, 'a', 'a', 'b', 'c'][rnd(5)], ts: rnd([100000, 1000000, 4000000][k % 3]) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.ts - b.ts));
    const want = everyPair(rows);
    found += want.length;
    assert.deepEqual(doubleRuns(rows), want, `case ${k}`);
  }
  assert.ok(found > 1000, `enough doubles to mean something (${found})`);
});

test('jobs that ran twice: a busy queue does not hold up the server', () => {
  // 100,000 runs: well under a second in one pass, most of a minute when every pair is compared.
  for (const instances of [['a'], ['a', 'b']]) {
    const rows = Array.from({ length: 100000 }, (_, i): Run => ({ name: 'send-email', service: 'shop', instance: instances[i % instances.length], ts: i * 3 }));
    const t0 = performance.now();
    const out = doubleRuns(rows);
    const took = performance.now() - t0;
    assert.equal(out.length > 0, instances.length > 1);
    assert.ok(took < 2000, `took ${Math.round(took)} ms`);
  }
});
