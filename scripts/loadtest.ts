// Load test for the Obzerver collector: can it take a flood of events and stay correct?
//
//   npm run loadtest                                  # its own server on a temp database, stepped ramp
//   npm run loadtest -- --stages 20,50,100,200 --step 30
//   npm run loadtest -- --soak 2h --rate 30           # one long, steady stage (memory and disk over time)
//   npm run loadtest -- --url https://obz.example.com --key obz_live_… [--read-key obz_read_…]
//
// Traffic is the demo shop's (requests with spans, errors, logs, jobs, GraphQL), cut into SDK-sized gzip
// batches from many simulated apps, sent open-loop at each stage's rate. While it runs, the dashboard is read
// the way people use it, /healthz is probed (event-loop health) and the server's memory is sampled. At the end,
// it checks that every event the server accepted is counted, and reports the highest rate it sustained.
//
// The generator shares the machine with the server when it starts its own: for numbers past a few hundred
// batches a second, run it against a server on another box (--url).
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { IngestPayload, WireTrace, WireError, WireLog } from '../packages/sdk/src/protocol.ts';

const root = path.resolve(import.meta.dirname, '..');
const gzip = promisify(zlib.gzip);
type Json = Record<string, any>;

// ---------------------------------------------------------------- options

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, def?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const duration = (s: string): number => {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s.trim());
  if (!m) throw new Error(`Not a duration: ${s}`);
  return Number(m[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 's'] ?? 1000);
};
if (flag('help') || flag('h')) {
  console.log(`node scripts/loadtest.ts [options]

  --stages 10,25,50,100,200   batches per second for each stage (default)
  --step 20s                  how long each stage runs
  --soak 2h --rate 20         one long stage at a steady rate instead of the ramp
  --apps 24                   simulated apps (each its own service and instance)
  --batch 60                  traces per batch (the SDK sends what arrived in its 5 s flush interval)
  --readers 2                 people reading the dashboard at the same time (0 for none)
  --keep-db                   keep its own server's database afterwards (its path is printed)
  --p95 250                   ingest p95 budget in ms: a stage over it doesn't count as sustained
  --max-inflight 400          requests in flight before new sends are skipped (counted: the server fell behind)
  --no-gzip                   send plain JSON (the SDK gzips)
  --url http://host:4319      test a running server instead of starting one
  --key obz_live_…            its ingest key (raise OBZERVER_INGEST_RATE there, or the per-key limit is what you test)
  --read-key obz_read_…       optional: lets the dashboard reads and the final count check run against --url
  --server path/to/cli.js     which build to start (default: this repo's packages/server/dist/cli.js)
  --out report.json           also write the report as JSON`);
  process.exit(0);
}
const soak = opt('soak');
const stages = soak ? [Number(opt('rate', '20'))] : (opt('stages', '10,25,50,100,200') as string).split(',').map(Number).filter((n) => n > 0);
const stepMs = soak ? duration(soak) : duration(opt('step', '20s') as string);
const apps = Math.max(1, Number(opt('apps', '24')));
const perBatch = Math.max(1, Number(opt('batch', '60')));
const readers = Math.max(0, Number(opt('readers', '2')));
const p95Budget = Number(opt('p95', '250'));
const maxInflight = Number(opt('max-inflight', '400'));
const useGzip = !flag('no-gzip');
const outFile = opt('out');
let url = opt('url');
let key = opt('key');
const readKey = opt('read-key');

// ---------------------------------------------------------------- the server under test

let server: ChildProcess | null = null;
let dbFile: string | null = null;
if (!url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-load-'));
  dbFile = path.join(dir, 'obzerver.db');
  const port = 4600 + Math.floor(Math.random() * 300);
  url = `http://127.0.0.1:${port}`;
  key = 'obz_live_loadtest';
  server = spawn(process.execPath, [...(process.env.OBZ_PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.OBZ_PROF}`] : []), path.resolve(opt('server', path.join(root, 'packages/server/dist/cli.js'))!), '--db', dbFile, '--port', String(port)], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    // No per-key rate limit: the point is the collector, not the limiter.
    env: { ...process.env, HOST: '127.0.0.1', OBZERVER_PASSWORD: '', OBZERVER_DEFAULT_KEY: key, OBZERVER_INGEST_RATE: '0', OBZERVER_LOG: 'false' },
  });
  let log = '';
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  server.on('exit', (code) => { if (code && !finished) { console.error(`\nThe server exited (${code}):\n${log.slice(-2000)}`); process.exit(1); } });
  const until = Date.now() + 30000;
  for (;;) {
    try { if ((await fetch(`${url}/healthz`)).ok) break; } catch { /* starting */ }
    if (Date.now() > until) { console.error(`The server didn't start:\n${log.slice(-2000)}`); process.exit(1); }
    await sleep(200);
  }
}
if (!key) { console.error('--url needs --key (an ingest key)'); process.exit(1); }
const canRead = !!server || !!readKey;
const readHeaders: Record<string, string> = readKey ? { 'x-obzerver-key': readKey } : {};
let finished = false;

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------- traffic

const { generate } = await import(path.join(root, 'packages/server/dist/seed.js')) as typeof import('../packages/server/dist/seed.js');
const { countEvents, total } = await import(path.join(root, 'packages/server/dist/usage.js')) as typeof import('../packages/server/dist/usage.js');

interface Pool { service: string; version: string; traces: WireTrace[]; errors: Map<string, WireError[]>; logs: Map<string, WireLog[]>; next: number }
const pools = new Map<string, Pool>();
process.stdout.write('Preparing traffic… ');
await generate((p: IngestPayload) => {
  const svc = p.service.id;
  const pool: Pool = pools.get(svc) ?? { service: svc, version: p.service.version || '1.0.0', traces: [], errors: new Map(), logs: new Map(), next: 0 };
  pools.set(svc, pool);
  pool.traces.push(...(p.traces || []));
  for (const e of p.errors || []) if (e.traceId) pool.errors.set(e.traceId, [...(pool.errors.get(e.traceId) || []), e]);
  for (const l of p.logs || []) if (l.traceId) pool.logs.set(l.traceId, [...(pool.logs.get(l.traceId) || []), l]);
  return { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 };
}, { hours: 3, rpm: 60, staging: false });
const services = [...pools.values()].filter((p) => p.traces.length > 0);
console.log(`${services.reduce((n, p) => n + p.traces.length, 0).toLocaleString()} executions from ${services.map((p) => p.service).join(', ')}`);

const hex = (n: number) => randomBytes(n).toString('hex');

/** One SDK-sized batch from app `i`: fresh trace ids, timestamps moved to now. */
function batchFor(i: number): IngestPayload {
  const pool = services[i % services.length];
  const now = Date.now();
  const traces: WireTrace[] = [];
  const errors: WireError[] = [];
  const logs: WireLog[] = [];
  for (let k = 0; k < perBatch; k++) {
    const t = pool.traces[pool.next++ % pool.traces.length];
    const traceId = hex(16);
    const ts = now - Math.floor(Math.random() * 5000) - Math.ceil(t.duration);
    const shift = ts - t.ts;
    traces.push({ ...t, traceId, ts });
    for (const e of pool.errors.get(t.traceId) || []) errors.push({ ...e, traceId, ts: e.ts + shift });
    for (const l of pool.logs.get(t.traceId) || []) logs.push({ ...l, traceId, ts: l.ts + shift });
  }
  const service = `${pool.service}-${Math.floor(i / services.length)}`;
  return {
    sdk: { name: '@obzerver/node', version: 'loadtest' },
    service: { id: service, version: pool.version, instance: `${service}:${i}`, environment: 'loadtest' },
    traces, errors, logs,
    runtime: [{ ts: now, cpu: 20 + Math.random() * 30, rss: 2e8, heapUsed: 9e7, heapTotal: 1.5e8, eventLoopP99: 12 }],
  } as unknown as IngestPayload;
}

// ---------------------------------------------------------------- measurements

const pct = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
interface Stage {
  target: number; ms: number; sent: number; ok: number; s429: number; busy: number; retried: number; s5xx: number; other: number; timeouts: number; skipped: number;
  events: number; bytes: number; lat: number[]; reads: number[]; readErrors: number; health: number[]; rss: number[];
}
const newStage = (target: number): Stage => ({ target, ms: 0, sent: 0, ok: 0, s429: 0, busy: 0, retried: 0, s5xx: 0, other: 0, timeouts: 0, skipped: 0, events: 0, bytes: 0, lat: [], reads: [], readErrors: 0, health: [], rss: [] });
const results: Stage[] = [];
let acceptedEvents = 0;
let timedOutEvents = 0;
let inflight = 0;
/** Batches the server said it was too busy for: sent again after Retry-After, the way the SDK does. */
const retries: { body: Buffer; events: number; due: number }[] = [];

async function send(i: number, st: Stage, again?: { body: Buffer; events: number }): Promise<void> {
  let body: Buffer;
  let events: number;
  if (again) ({ body, events } = again);
  else {
    const p = batchFor(i);
    const json = JSON.stringify(p);
    body = useGzip ? await gzip(json, { level: 1 }) : Buffer.from(json);
    events = total(countEvents(p));
  }
  if (again) st.retried++;
  st.bytes += body.length;
  const t0 = performance.now();
  try {
    const r = await fetch(`${url}/v1/ingest`, {
      method: 'POST', body, signal: AbortSignal.timeout(30000),
      headers: { 'x-obzerver-key': key!, 'content-type': 'application/json', ...(useGzip ? { 'content-encoding': 'gzip' } : {}) },
    });
    const text = await r.text();
    st.lat.push(performance.now() - t0);
    if (r.status === 200) { st.ok++; st.events += events; acceptedEvents += events; }
    else if (r.status === 429 && /"busy"\s*:\s*true/.test(text)) {
      st.busy++;
      retries.push({ body, events, due: Date.now() + (Number(r.headers.get('retry-after')) || 5) * 1000 });
    } else if (r.status === 429) st.s429++;
    else if (r.status >= 500) st.s5xx++;
    else st.other++;
  } catch { st.timeouts++; timedOutEvents += events; }
}

/** Send the batches whose Retry-After has passed. */
function sendDueRetries(st: Stage): void {
  const now = Date.now();
  for (let k = retries.length - 1; k >= 0; k--) {
    if (retries[k].due > now || inflight >= maxInflight) continue;
    const r = retries.splice(k, 1)[0];
    inflight++;
    void send(0, st, r).finally(() => { inflight--; });
  }
}

/** Read latency per dashboard API, over the whole run. */
const readsByPath = new Map<string, number[]>();
const READS = ['/api/overview?range=3600000', '/api/operations?kind=http&range=3600000', '/api/errors?range=3600000', '/api/logs?range=900000', '/api/services?range=3600000', '/api/meta'];
async function reader(st: () => Stage, stop: () => boolean): Promise<void> {
  let k = Math.floor(Math.random() * READS.length);
  while (!stop()) {
    const t0 = performance.now();
    try {
      const pathQ = READS[k++ % READS.length];
      const r = await fetch(`${url}${pathQ}`, { headers: readHeaders, signal: AbortSignal.timeout(30000) });
      await r.arrayBuffer();
      const took = performance.now() - t0;
      if (r.ok) { st().reads.push(took); const p = pathQ.split('?')[0]; readsByPath.set(p, [...(readsByPath.get(p) || []), took]); } else st().readErrors++;
    } catch { st().readErrors++; }
    await sleep(400);
  }
}
async function prober(st: () => Stage, stop: () => boolean): Promise<void> {
  while (!stop()) {
    const t0 = performance.now();
    try { await (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(10000) })).arrayBuffer(); st().health.push(performance.now() - t0); } catch { st().health.push(10000); }
    if (server?.pid) { try { st().rss.push(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)]).toString().trim()) * 1024); } catch { /* gone */ } }
    await sleep(500);
  }
}

// ---------------------------------------------------------------- run

const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
const ms = (n: number) => (n >= 1000 ? `${fmt(n / 1000, 2)} s` : `${fmt(n, n < 10 ? 1 : 0)} ms`);
const mb = (n: number) => `${fmt(n / 1048576)} MB`;
console.log(`Target ${url} · ${apps} apps · ${perBatch} executions per batch · ${useGzip ? 'gzip' : 'plain JSON'} · ${readers} dashboard reader${readers === 1 ? '' : 's'}`);
console.log(soak ? `Soak: ${fmt(stages[0])} batches/s for ${ms(stepMs)}` : `Stages: ${stages.join(', ')} batches/s, ${ms(stepMs)} each`);

let current = newStage(stages[0]);
let stopAll = false;
const bg = [...Array.from({ length: readers }, () => (canRead ? reader(() => current, () => stopAll) : Promise.resolve())), prober(() => current, () => stopAll)];
let app = 0;

for (const target of stages) {
  current = newStage(target);
  const st = current;
  const start = performance.now();
  let due = 0;
  let lastPrint = start;
  while (performance.now() - start < stepMs) {
    const elapsed = performance.now() - start;
    const want = Math.floor((elapsed / 1000) * target);
    sendDueRetries(st);
    for (; due < want; due++) {
      if (inflight >= maxInflight) { st.skipped++; continue; }
      inflight++;
      st.sent++;
      void send(app++ % apps, st).finally(() => { inflight--; });
    }
    if (performance.now() - lastPrint > 5000) {
      lastPrint = performance.now();
      process.stdout.write(`\r  ${fmt(target)}/s · ${fmt(elapsed / 1000)}s · ok ${fmt(st.ok)} · p95 ${ms(pct(st.lat, 95))} · in flight ${inflight}${st.busy ? ` · busy ${st.busy}` : ''}${st.s5xx + st.timeouts ? ` · ERRORS ${st.s5xx + st.timeouts}` : ''}      `);
    }
    await sleep(5);
  }
  // Let this stage's requests finish before the next one starts, so each stage is measured on its own.
  const drainUntil = performance.now() + 30000;
  while (inflight > 0 && performance.now() < drainUntil) await sleep(20);
  st.ms = performance.now() - start;
  results.push(st);
  process.stdout.write('\r' + ' '.repeat(140) + '\r');
  console.log(`  ${fmt(target).padStart(5)}/s  ${verdict(st).ok ? 'ok  ' : 'FAIL'}  ${fmt(st.ok / (st.ms / 1000), 1)} batches/s · ${fmt(st.events / (st.ms / 1000))} events/s · p95 ${ms(pct(st.lat, 95))}${verdict(st).why ? ` · ${verdict(st).why}` : ''}`);
}
// Deliver what the server pushed back on, like SDKs would after the burst (up to two minutes).
if (retries.length) {
  const drain = newStage(0);
  const until = Date.now() + 120000;
  process.stdout.write(`  Sending ${retries.length} batches again that the server was too busy for… `);
  while ((retries.length || inflight) && Date.now() < until) { sendDueRetries(drain); await sleep(50); }
  console.log(retries.length ? `${retries.length} still waiting.` : `done (${drain.ok} accepted${drain.busy ? `, ${drain.busy} more pushbacks` : ''}).`);
}
const undelivered = retries.reduce((n, r) => n + r.events, 0);
stopAll = true;
await Promise.all(bg);

function verdict(st: Stage): { ok: boolean; why: string } {
  const achieved = st.ok / (st.ms / 1000);
  const why: string[] = [];
  if (st.s5xx) why.push(`${st.s5xx} server errors`);
  if (st.timeouts) why.push(`${st.timeouts} timeouts`);
  if (st.s429) why.push(`${st.s429} rate-limited`);
  if (st.busy) why.push(`${st.busy} "busy, retry later"`);
  if (st.skipped) why.push(`${st.skipped} not sent (server fell behind)`);
  if (pct(st.lat, 95) > p95Budget) why.push(`p95 over ${p95Budget} ms`);
  if (achieved < st.target * 0.95) why.push(`only ${fmt(achieved, 1)}/s of ${st.target}/s`);
  return { ok: why.length === 0, why: why.join(', ') };
}

// ---------------------------------------------------------------- correctness: is everything that was accepted there?

let counted: number | null = null;
if (canRead) {
  await sleep(1500);
  try {
    const u = await (await fetch(`${url}/api/usage`, { headers: readHeaders })).json() as Json;
    // On a server that had data before the test, compare the loadtest services only.
    const mine = (u.byProject as Json[]).flatMap((p) => p.apps as Json[]).filter((a) => a.env === 'loadtest');
    counted = mine.reduce((n, a) => n + a.billed, 0);
  } catch { counted = null; }
}

// ---------------------------------------------------------------- report

const best = [...results].reverse().find((s) => verdict(s).ok);
const bestEvents = best ? best.events / (best.ms / 1000) : 0;
const dbSize = dbFile ? ['', '-wal', '-shm'].reduce((n, x) => { try { return n + fs.statSync(dbFile + x).size; } catch { return n; } }, 0) : null;
const sentEvents = acceptedEvents;

console.log('\nStage    sent/s  ok/s    events/s   p50       p95       p99       busy  429  5xx  timeout  skipped  read p95   healthz p99  server RSS');
for (const s of results) {
  const secs = s.ms / 1000;
  console.log([
    `${fmt(s.target)}/s`.padEnd(8), fmt(s.sent / secs, 1).padStart(7), fmt(s.ok / secs, 1).padStart(6), fmt(s.events / secs).padStart(10),
    ms(pct(s.lat, 50)).padStart(9), ms(pct(s.lat, 95)).padStart(9), ms(pct(s.lat, 99)).padStart(9),
    String(s.busy).padStart(5), String(s.s429).padStart(4), String(s.s5xx).padStart(4), String(s.timeouts).padStart(8), String(s.skipped).padStart(8),
    (s.reads.length ? ms(pct(s.reads, 95)) : '—').padStart(9), ms(pct(s.health, 99)).padStart(12), (s.rss.length ? mb(Math.max(...s.rss)) : '—').padStart(11),
  ].join(' '));
}
console.log('');
if (best) console.log(`Sustained: ${fmt(best.ok / (best.ms / 1000), 1)} batches/s ≈ ${fmt(bestEvents)} events/s ≈ ${fmt((bestEvents * 86400) / 1e6, 1)}M events/day, with ingest p95 ${ms(pct(best.lat, 95))}.`);
else console.log(`No stage met the bar (no errors, p95 ≤ ${p95Budget} ms, ≥ 95% of the target rate). Start lower: --stages 2,5,10`);
const failedAt = results.find((s) => !verdict(s).ok);
if (failedAt) console.log(`Limit: at ${failedAt.target} batches/s: ${verdict(failedAt).why}.`);
const pushed = results.reduce((n, s) => n + s.busy, 0);
if (pushed) console.log(`Overload: the server answered "busy, retry later" ${fmt(pushed)} times instead of queueing without limit${undelivered ? `; ${fmt(undelivered)} events were still waiting to be sent again at the end` : '; every one of those batches was delivered on retry'}.`);
// Accepted events must all be there. A request that timed out on our side may still have been written.
const correct = counted !== null && counted >= sentEvents && counted <= sentEvents + timedOutEvents;
if (counted !== null) {
  console.log(`Correctness: the server counts ${fmt(counted)} events; it accepted ${fmt(sentEvents)}${timedOutEvents ? ` (+ up to ${fmt(timedOutEvents)} from requests that timed out on our side)` : ''}. ${correct ? 'Nothing lost.' : counted < sentEvents ? `${fmt(sentEvents - counted)} MISSING.` : `${fmt(counted - sentEvents - timedOutEvents)} more than sent.`}`);
}
if (readsByPath.size) {
  const rows = [...readsByPath].map(([p, xs]) => [p, pct(xs, 50), pct(xs, 95)] as const).sort((a, b) => b[2] - a[2]);
  console.log(`Dashboard reads (p50 / p95): ${rows.map(([p, a, b]) => `${p} ${ms(a)} / ${ms(b)}`).join(' · ')}`);
}
const rss = results.flatMap((s) => s.rss);
if (rss.length) console.log(`Server memory: ${mb(rss[0])} at the start, ${mb(Math.max(...rss))} at the peak, ${mb(rss[rss.length - 1])} at the end.`);
if (dbSize !== null) console.log(`Database: ${mb(dbSize)} after ${fmt(sentEvents)} events (${fmt(dbSize / Math.max(1, sentEvents))} bytes per event).`);

if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify({
    url: server ? 'local' : url, apps, perBatch, gzip: useGzip, readers, p95Budget,
    stages: results.map((s) => ({
      target: s.target, seconds: s.ms / 1000, sent: s.sent, ok: s.ok, events: s.events, busy: s.busy, retried: s.retried, rateLimited: s.s429, serverErrors: s.s5xx, timeouts: s.timeouts, skipped: s.skipped,
      latency: { p50: pct(s.lat, 50), p95: pct(s.lat, 95), p99: pct(s.lat, 99) }, readP95: pct(s.reads, 95), healthP99: pct(s.health, 99),
      rssPeak: s.rss.length ? Math.max(...s.rss) : null, sustained: verdict(s).ok, why: verdict(s).why || null,
    })),
    sustained: best ? { batchesPerSecond: best.ok / (best.ms / 1000), eventsPerSecond: bestEvents, eventsPerDay: bestEvents * 86400 } : null,
    correctness: counted === null ? null : { accepted: sentEvents, counted, timedOutEvents, undelivered, ok: correct },
    databaseBytes: dbSize,
  }, null, 2));
  console.log(`Report: ${outFile}`);
}

finished = true;
server?.kill('SIGTERM');
if (dbFile && !flag('keep-db')) setTimeout(() => fs.rmSync(path.dirname(dbFile!), { recursive: true, force: true }), 500);
if (dbFile && flag('keep-db')) console.log(`Kept the database: ${dbFile}`);
setTimeout(() => process.exit(results.some((s) => s.s5xx) || (counted !== null && !correct) ? 1 : 0), 800);
