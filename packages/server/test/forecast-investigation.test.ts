// 0.31.4: investigating a forecast before it happens. Each scenario is a Forming forecast with the rows behind it:
// a memory leak in one route since a release, a route that holds the pool's connections, a job that got slower and
// backs its queue up, an AI budget a route spends faster on a dearer model, and negatives where nothing should be found.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import { investigateForecast, forecastFixPrompt, forecastInvestigationMarkdown } from '../dist/forecast-investigation.js';

type Json = Record<string, any>;
const H = 3600000;
const now = Date.now();
const rise = now - 4 * H;
let seq = 0;
const fresh = () => { const db = new Db(':memory:'); bootstrap(db); return db; };
// A small deterministic random, so the routes that don't matter vary without making the tests flaky.
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

function forecast(db: Db, kind: string, o: { service?: string; instance?: string | null; name?: string; detail?: Json } = {}): number {
  const detail = { points: [[rise, 1], [now, 2]], line: [rise, 1, now + 6 * H, 3], basis: 'It rises.', etaLo: now + 5 * H, etaHi: now + 7 * H, start: rise, started: null, ...(o.detail ?? {}) };
  return Number(db.run(`INSERT INTO forecasts(key, kind, service, instance, name, state, started, formed, last_eval, value, limit_value, unit, slope, eta, first_eta, confidence, detail)
    VALUES(?, ?, ?, ?, ?, 'forming', ?, ?, ?, 1, 2, 'x', 1, ?, ?, 0.8, ?)`, `${kind}-${++seq}`, kind, o.service ?? 'shop', o.instance === undefined ? 'shop:1' : o.instance, o.name ?? 'shop:1', rise, rise + H, now, now + 6 * H, now + 6 * H, JSON.stringify(detail)).lastId);
}
function trace(db: Db, r: { name: string; ts: number; version?: string; instance?: string; kind?: string; queue?: string; duration?: number; db?: number; fingerprint?: string }) {
  const id = (++seq).toString(16).padStart(32, '0');
  const row = Number(db.run(`INSERT INTO traces(trace_id, service, version, instance, kind, name, status, duration, ts, failed, fingerprint, sampled, env, queue)
    VALUES(?, 'shop', ?, ?, ?, ?, 200, ?, ?, ?, ?, 1, 'production', ?)`, id, r.version ?? '2.0.0', r.instance ?? 'shop:1', r.kind ?? 'http', r.name, r.duration ?? 40, r.ts, r.fingerprint ? 1 : 0, r.fingerprint ?? null, r.queue ?? null).lastId);
  if (r.db) db.run(`INSERT INTO spans(trace_row, trace_id, service, name, kind, ts, start, duration, self, count, error, system, operation) VALUES(?, ?, 'shop', 'SELECT 1', 'db', ?, 0, ?, ?, 1, 0, 'postgres', ?)`, row, id, r.ts, r.db, r.db, r.name);
}
const started = (version: string, deployedAt: number, previous = '1.9.0') => ({ version, deployedAt, start: rise, since: rise, withRelease: true, previous, previousGrew: false, restarted: false, now });

test('memory: one instance, since 2.0.0, grows with GET /search → a leak in that route, and Fix with AI', () => {
  const db = fresh();
  const MB = 1024 * 1024;
  // Every 15 minutes since the rise: GET /search runs a random number of times and memory grows 3 MB per call;
  // GET /health runs steadily and adds nothing. shop:2 stays flat.
  let mem = 300 * MB;
  for (let t = rise; t < now; t += 15 * 60000) {
    const n = 2 + Math.floor(rnd() * 12);
    for (let i = 0; i < n; i++) trace(db, { name: 'GET /search', ts: t + i * 1000 });
    for (let i = 0; i < 6; i++) trace(db, { name: 'GET /health', ts: t + 60000 + i * 1000 });
    mem += n * 3 * MB;
    for (let k = 0; k < 3; k++) {
      db.run("INSERT INTO runtime(ts, service, instance, rss) VALUES(?, 'shop', 'shop:1', ?)", t + k * 5 * 60000, mem);
      db.run("INSERT INTO runtime(ts, service, instance, rss) VALUES(?, 'shop', 'shop:2', ?)", t + k * 5 * 60000, 300 * MB + (k % 2) * MB);
    }
  }
  const id = forecast(db, 'memory', { detail: { track: 'rss', started: started('2.0.0', rise - 20 * 60000) } });
  const inv = investigateForecast(db, id, now)! as Json;
  const qs = inv.steps.map((s: Json) => `${s.question} → ${s.answer}`).join(' | ');
  assert.equal(inv.steps[0].state, 'clear', qs);
  assert.match(inv.steps[0].answer, /^Only shop:1: it grew \d+ MB while shop:2 stayed flat/);
  assert.match(inv.steps[1].answer, /^2\.0\.0: it began to grow/);
  assert.match(inv.steps[1].answer, /1\.9\.0 didn't/);
  const r = inv.steps.find((s: Json) => s.question === 'Which route does it grow with?');
  assert.equal(r.state, 'found', qs);
  assert.match(r.answer, /^GET \/search: memory grows in the quarter-hours it runs most/);
  assert.equal(inv.conclusion.confidence, 'high');
  assert.match(inv.conclusion.text, /^shop:1 keeps memory each time GET \/search runs, since 2\.0\.0/);
  assert.deepEqual({ kind: inv.target.kind, name: inv.target.name, version: inv.target.version }, { kind: 'route', name: 'GET /search', version: '2.0.0' });
  const p = forecastFixPrompt(inv as any, 'https://obz.example')!;
  assert.match(p, /^Prevent a production problem that Obzerver forecasts/);
  assert.match(p, /Where: the route GET \/search in shop, since release 2\.0\.0/);
  assert.match(p, /a cache with no limit/);
  assert.ok(p.length <= 3600);
  assert.match(forecastInvestigationMarkdown(inv as any), /## Questions/);
  // Every fact a step cites exists.
  const ids = new Set(inv.facts.map((f: Json) => f.id));
  for (const s of inv.steps) for (const f of s.facts) assert.ok(ids.has(f));
});

test('memory, negative: no route follows it and no release → nothing to fix, said plainly', () => {
  const db = fresh();
  const MB = 1024 * 1024;
  let mem = 300 * MB;
  for (let t = rise; t < now; t += 15 * 60000) {
    for (let i = 0; i < 2 + Math.floor(rnd() * 12); i++) trace(db, { name: 'GET /search', ts: t + i * 1000 });
    mem += 10 * MB; // a steady climb, whatever runs
    db.run("INSERT INTO runtime(ts, service, instance, rss) VALUES(?, 'shop', 'shop:1', ?)", t, mem);
  }
  const id = forecast(db, 'memory', { detail: { track: 'rss', started: { ...started('2.0.0', rise - 3 * 24 * H), withRelease: false } } });
  const inv = investigateForecast(db, id, now)! as Json;
  assert.equal(inv.steps[0].state, 'no_data');
  assert.equal(inv.steps[1].state, 'clear');
  assert.match(inv.steps[2].answer, /^None: no route's calls rise and fall/);
  assert.equal(inv.conclusion, null);
  assert.equal(inv.target, null);
  assert.equal(forecastFixPrompt(inv as any), null);
  assert.match(inv.summary, /^No cause found yet/);
  assert.ok(inv.ruledOut.some((r: string) => r.startsWith('a release')));
});

test('pool: GET /reports holds connections longer since 2.0.0', () => {
  const db = fresh();
  for (let i = 0; i < 80; i++) {
    trace(db, { name: 'GET /reports', ts: rise - 3 * H + i * 120000, version: '1.9.0', db: 150 });
    trace(db, { name: 'GET /orders', ts: rise - 3 * H + i * 120000 + 1000, version: '1.9.0', db: 20 });
  }
  for (let i = 0; i < 100; i++) {
    trace(db, { name: 'GET /reports', ts: rise + i * 120000, version: '2.0.0', db: 2400 });
    trace(db, { name: 'GET /orders', ts: rise + i * 120000 + 1000, version: '2.0.0', db: 20 });
  }
  const id = forecast(db, 'pool', { instance: null, name: 'connection wait (postgres)' });
  const inv = investigateForecast(db, id, now)! as Json;
  assert.match(inv.steps[0].answer, /^GET \/reports holds one 2\.4 s per request \(150 ms before it began\): 99% of all connection time/);
  assert.match(inv.steps[1].answer, /^2\.0\.0: 2\.4 s a request, 150 ms on 1\.9\.0/);
  assert.match(inv.conclusion.text, /^GET \/reports holds a database connection 2\.4 s per request \(150 ms before\) since 2\.0\.0/);
  assert.equal(inv.target.version, '2.0.0');
});

test('backlog: the job got slower with 2.0.0 → which job, and Fix with AI on the job', () => {
  const db = fresh();
  for (let i = 0; i < 40; i++) trace(db, { kind: 'job', queue: 'emails', name: 'send-receipt', ts: rise - 3 * H + i * 270000, version: '1.9.0', duration: 400 });
  for (let i = 0; i < 40; i++) trace(db, { kind: 'job', queue: 'emails', name: 'send-receipt', ts: rise + i * 360000, version: '2.0.0', duration: 2600 });
  const id = forecast(db, 'backlog', { instance: null, name: 'emails' });
  const inv = investigateForecast(db, id, now)! as Json;
  assert.match(inv.steps[0].answer, /^Each job is slower: 2\.6 s, 400 ms before it began/);
  assert.match(inv.steps[1].answer, /^send-receipt: 2\.6 s a run/);
  assert.match(inv.steps[2].answer, /^2\.0\.0: 2\.6 s a run, 400 ms on 1\.9\.0/);
  assert.match(inv.conclusion.text, /^send-receipt got slower with 2\.0\.0/);
  assert.equal(inv.target.kind, 'job');
  assert.match(forecastFixPrompt(inv as any)!, /Where: the job send-receipt in shop, since release 2\.0\.0/);
});

test('backlog, negative: same rate, same workers, same speed → none of them', () => {
  const db = fresh();
  for (let i = 0; i < 40; i++) trace(db, { kind: 'job', queue: 'emails', name: 'send-receipt', ts: rise - 4 * H + i * 360000, duration: 400 });
  for (let i = 0; i < 40; i++) trace(db, { kind: 'job', queue: 'emails', name: 'send-receipt', ts: rise + i * 360000, duration: 420 });
  const inv = investigateForecast(db, forecast(db, 'backlog', { instance: null, name: 'emails' }), now)! as Json;
  assert.equal(inv.steps[0].state, 'clear');
  assert.equal(inv.conclusion, null);
});

test('AI budget: POST /chat spends faster, each call costs more, since 2.0.0', () => {
  const db = fresh();
  const call = (ts: number, op: string, cost: number, model: string) => db.run("INSERT INTO llm_calls(ts, service, operation, provider, model, duration, status, cost) VALUES(?, 'shop', ?, 'openai', ?, 900, 200, ?)", ts, op, model, cost);
  for (let t = now - 7 * 24 * H; t < now; t += 20 * 60000) {
    const late = t >= now - 10 * H;
    call(t, 'POST /chat', late ? 0.4 : 0.02, late ? 'gpt-5' : 'gpt-5-mini');
    call(t + 1000, 'POST /summarize', 0.01, 'gpt-5-mini');
  }
  db.run("INSERT INTO trace_versions(service, version, first, last, http_n, http_first, http_last, sampled_n) VALUES('shop', '2.0.0', ?, ?, 10, ?, ?, 10)", now - 10 * H - 30 * 60000, now, now - 10 * H - 30 * 60000, now);
  const id = forecast(db, 'llm_budget', { service: 'LLM', instance: null, name: 'This month', detail: { scope: 'project', who: null, start: now - 3 * 24 * H } });
  const inv = investigateForecast(db, id, now)! as Json;
  const qs = inv.steps.map((s: Json) => `${s.question} → ${s.answer}`).join(' | ');
  assert.match(inv.steps[0].answer, /^The route POST \/chat: \$[\d.]+ an hour in the last day/, qs);
  assert.match(inv.steps[1].answer, /^Each call costs more: \$0\.\d+ a call, \$0\.0\d before\. It moved to gpt-5 \(mostly gpt-5-mini before\)\./, qs);
  assert.match(inv.steps[2].answer, /^Since .* UTC, when 2\.0\.0 came up\./, qs);
  assert.equal(inv.target?.name, 'POST /chat', qs);
  assert.match(inv.conclusion.text, /^The route POST \/chat spends .* each call costing more on gpt-5 since 2\.0\.0/);
  assert.ok(inv.conclusion, qs);
});

test('kinds with no questions yet say so, and a missing forecast is null', () => {
  const db = fresh();
  const inv = investigateForecast(db, forecast(db, 'disk', { service: 'Obzerver', instance: null, name: "Obzerver's disk" }), now)! as Json;
  assert.equal(inv.ran, false);
  assert.match(inv.summary, /^No deeper questions for this kind yet/);
  assert.equal(investigateForecast(db, 999, now), null);
});
