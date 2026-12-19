import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { investigation, investigationMarkdown } from '../dist/investigation.js';
import { MAX_STEPS } from '../dist/deeper.js';
import { keepLooking, verifyConclusion } from '../dist/keep-looking.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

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


// 0.31.5: "Let AI keep looking". A fake OpenAI-compatible model picks the checks; the checks run on the data.
function fakeModel(script: (body: Json, n: number) => Json) {
  const seen: Json[] = [];
  const srv = http.createServer((rq, res) => {
    let raw = ''; rq.on('data', (c) => { raw += c; }).on('end', () => {
      const body = JSON.parse(raw) as Json; seen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(script(body, seen.length)));
    });
  });
  return { srv, seen, listen: () => new Promise<string>((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`))) };
}
const call = (name: string, args: Json, id = `c${Math.random().toString(36).slice(2, 8)}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (...calls: Json[]) => ({ choices: [{ message: { content: null, tool_calls: calls } }], usage: { prompt_tokens: 1000, completion_tokens: 50 } });
const lastTool = (body: Json) => [...body.messages].reverse().find((m: Json) => m.role === 'tool')?.content as string;

/**
 * GET /orders/:id slows down on every instance, with no release, no step, no dependency, no load change: the rules
 * end with no cause. What changed: a new job, reindex-search, began running long in the same service.
 */
function newJobHogs() {
  const db = fresh();
  for (let i = 0; i < 110; i++) req(db, { version: '1.4.0', ts: start - 40 * 60000 + i * 20000, instance: i % 2 ? 'shop:2' : 'shop:1' });
  for (let i = 0; i < 60; i++) req(db, { version: '1.4.0', ts: start + i * 18000, instance: i % 2 ? 'shop:2' : 'shop:1', duration: 700 });
  for (let i = 0; i < 12; i++) req(db, { route: 'reindex-search', kind: 'job', version: '1.4.0', ts: start + 30000 + i * 90000, duration: 45000 });
  return { db, inv: investigation(db, anomaly(db, 'latency'), now)! as Json };
}

test('AI keeps looking: it picks checks, the jobs check finds reindex-search, and its conclusion is verified', async () => {
  const { db, inv } = newJobHogs();
  assert.equal(inv.deeper.conclusion, null, inv.summary);
  assert.notEqual(inv.state, 'explained', inv.summary);
  const m = fakeModel((body, n) => n === 1
    ? reply(call('split_by', { service: 'shop', by: 'instance', route: 'GET /orders/:id', why: 'Nothing in the route changed; maybe one machine.' }))
    : n === 2 ? reply(call('jobs', { service: 'shop', why: 'Every instance is slow alike: something else in the service?' }))
    : reply(call('conclude', { text: 'reindex-search began running during the incident: 12 runs, 45 s each, none before.', cites: ['A2'] })));
  const base = await m.listen();
  try {
    const look = await keepLooking(db, { provider: 'openai', apiKey: '', model: 'fake-1', baseUrl: base, source: 'settings' }, inv as any, { now });
    assert.equal(look.steps.length, 2);
    assert.deepEqual(look.steps.map((s) => [s.check, s.state]), [['split_by', 'clear'], ['jobs', 'found']]);
    assert.match(look.steps[0].answer, /^None stands out: shop:\d 700 ms, 0% errors; shop:\d 700 ms, 0% errors\.$/);
    assert.match(look.steps[0].question, /^Is one instance worse than the rest in GET \/orders\/:id\?$/);
    assert.equal(look.steps[0].why, 'Nothing in the route changed; maybe one machine.');
    assert.equal(look.steps[1].answer, 'reindex-search: 12 runs, 45 s each, none before, 0 failed.');
    assert.deepEqual(look.conclusion, { text: 'reindex-search began running during the incident: 12 runs, 45 s each, none before.', cites: ['A2'] });
    assert.equal(look.stopped, 'concluded');
    assert.deepEqual(look.tokens, { input: 3000, output: 150 });
    // What the model saw: the rules' results and the data notice; the check's answer came back as A1.
    assert.match(m.seen[0].messages[1].content, /What the rules found:/);
    assert.match(lastTool(m.seen[2]), /^\[A2\] \(found\) reindex-search: 12 runs/);
  } finally { m.srv.close(); }
});

test('AI keeps looking: a conclusion with numbers the checks never showed is not accepted', async () => {
  const { db, inv } = newJobHogs();
  const m = fakeModel((body, n) => n === 1 ? reply(call('split_by', { service: 'shop', by: 'instance', why: 'one machine?' }))
    : n === 2 ? reply(call('conclude', { text: 'shop:2 is 25 times slower since 2.1.0.', cites: ['A1'] }))
    : reply(call('nothing_found', { reason: 'Could not back it.' })));
  const base = await m.listen();
  try {
    const look = await keepLooking(db, { provider: 'openai', apiKey: '', model: 'fake-1', baseUrl: base, source: 'settings' }, inv as any, { now });
    assert.equal(look.conclusion, null);
    assert.equal(look.rejected?.text, 'shop:2 is 25 times slower since 2.1.0.');
    assert.match(look.rejected!.reason, /^25, 2\.1\.0 are not in the results it cites$/);
    assert.match(lastTool(m.seen[2]), /^Not accepted: /);
    assert.equal(look.stopped, 'nothing_found');
  } finally { m.srv.close(); }
});

test('AI keeps looking: unknown checks are refused, and it stops at the check limit', async () => {
  const { db, inv } = newJobHogs();
  const m = fakeModel(() => reply(call('run_sql', { q: 'DROP TABLE traces' }), call('runtime', { service: 'shop', why: 'again' })));
  const base = await m.listen();
  try {
    const look = await keepLooking(db, { provider: 'openai', apiKey: '', model: 'fake-1', baseUrl: base, source: 'settings' }, inv as any, { now });
    assert.equal(look.steps.length, 6);
    assert.ok(look.steps.every((s) => s.check === 'runtime' && s.state === 'no_data'));
    assert.equal(look.stopped, 'checks');
    assert.ok(m.seen[1].messages.some((x: Json) => x.role === 'tool' && /^No such check: run_sql$/.test(x.content)));
    assert.ok(db.get<{ n: number }>('SELECT COUNT(*) n FROM traces')!.n > 0);
  } finally { m.srv.close(); }
});

test('AI keeps looking: a provider error stops it and says so', async () => {
  const { db, inv } = newJobHogs();
  const look = await keepLooking(db, { provider: 'openai', apiKey: '', model: 'fake-1', baseUrl: 'http://127.0.0.1:9', source: 'settings' }, inv as any, { now });
  assert.equal(look.stopped, 'error');
  assert.match(look.error!, /Could not reach the AI provider/);
});

test('verifyConclusion: cites, findings and numbers', () => {
  const known = new Map<string, { state: any; text: string }>([['A1', { state: 'found', text: 'shop:2: average 900 ms' }], ['A2', { state: 'clear', text: 'No: 40 ms' }]]);
  assert.equal(verifyConclusion('shop:2 takes 900 ms.', ['A1'], known), null);
  assert.equal(verifyConclusion('shop:2 takes 900 ms.', ['A9'], known), 'it cites no check that ran');
  assert.equal(verifyConclusion('It is 40 ms.', ['A2'], known), 'none of the checks it cites found anything');
  assert.equal(verifyConclusion('shop:2 takes 950 ms.', ['A1'], known), '950 is not in the results it cites');
});
