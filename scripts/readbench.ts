// Dashboard read benchmark: how long each page's data takes, and how much memory it costs, on a large database.
//
//   npm run readbench -- --build-fixture                         # once: a database with ~1M requests
//   npm run readbench                                            # benchmark this build on a copy of it
//   npm run readbench -- --server ../obz-015/packages/server/dist/cli.js --out old.json   # another build
//   npm run readbench -- --compare old.json new.json             # side by side
//
// The fixture is built once and copied for every run, so two builds read exactly the same data. Each page is
// asked with the same fixed window (the fixture's last hour or day), once cold and then --runs times; the
// server's peak memory is reset before each page (Linux clear_refs) and read after it.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const opt = (name: string, def?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const flag = (name: string) => argv.includes(`--${name}`);
const fixture = path.resolve(opt('fixture', path.join(os.tmpdir(), 'obz-readbench', 'fixture.db'))!);
const fixtureMeta = `${fixture}.json`;
type Json = Record<string, any>;

if (flag('help')) {
  console.log(`node scripts/readbench.ts [options]

  --build-fixture             build the fixture database (with --dist: which build writes it; default this one)
  --day-rpm 300 --hour-rpm 10000   its traffic: 24 h at day-rpm, plus the last hour at hour-rpm
  --fixture /tmp/obz-readbench/fixture.db
  --server packages/server/dist/cli.js   the build to benchmark
  --runs 10                   warm runs per page
  --settle 90s                wait this long after start-up before measuring
  --load 40                   then: ingest batches per second while two readers browse (0 to skip)
  --load-for 30s
  --out result.json
  --compare a.json b.json     print two results side by side`);
  process.exit(0);
}

// ---------------------------------------------------------------- compare

if (flag('compare')) {
  const i = argv.indexOf('--compare');
  const [a, b] = [argv[i + 1], argv[i + 2]].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as Json);
  const pad = (s: string, n: number) => s.padEnd(n);
  const num = (v: number | null | undefined, unit = '') => (v == null ? '–' : `${v >= 100 ? Math.round(v) : v.toFixed(1)}${unit}`);
  const gain = (x: number, y: number) => (x && y ? `${(x / y).toFixed(1)}×` : '–');
  console.log(`${pad('page', 34)}${pad(`${a.version} p50`, 22)}${pad(`${b.version} p50`, 22)}${pad('faster', 9)}${pad(`${a.version} mem`, 22)}${pad(`${b.version} mem`, 22)}`);
  for (const p of a.pages as Json[]) {
    const q = (b.pages as Json[]).find((x) => x.name === p.name);
    if (!q) continue;
    if (p.error || q.error) { console.log(`${pad(p.name, 34)}${pad(p.error ? 'fails' : num(p.p50, ' ms'), 22)}${pad(q.error ? 'fails' : num(q.p50, ' ms'), 22)}`); continue; }
    console.log(`${pad(p.name, 34)}${pad(num(p.p50, ' ms'), 22)}${pad(num(q.p50, ' ms'), 22)}${pad(gain(p.p50, q.p50), 9)}${pad(num(p.peakMb, ' MB'), 22)}${pad(num(q.peakMb, ' MB'), 22)}`);
  }
  if (a.load && b.load) {
    console.log(`\nUnder load (${a.load.rate} batches/s):`);
    for (const [k, label] of [['ingestP95', 'ingest p95'], ['readP95', 'page p95'], ['healthP99', '/healthz p99'], ['peakMb', 'peak memory']] as const) {
      console.log(`  ${pad(label, 16)}${pad(num(a.load[k], k === 'peakMb' ? ' MB' : ' ms'), 14)}${pad(num(b.load[k], k === 'peakMb' ? ' MB' : ' ms'), 14)}${k === 'peakMb' ? '' : gain(a.load[k], b.load[k])}`);
    }
  }
  console.log(`\nStartup on the fixture: ${num(a.startupMs, ' ms')} → ${num(b.startupMs, ' ms')}`);
  process.exit(0);
}

// ---------------------------------------------------------------- fixture

if (flag('build-fixture')) {
  const dist = path.resolve(opt('dist', path.join(root, 'packages/server/dist'))!);
  const { Db } = await import(path.join(dist, 'db.js'));
  const { createIngest } = await import(path.join(dist, 'ingest.js'));
  const { generate } = await import(path.join(dist, 'seed.js'));
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  for (const f of [fixture, `${fixture}-wal`, `${fixture}-shm`]) fs.rmSync(f, { force: true });
  const db = new Db(fixture);
  const ingest = createIngest(db);
  const now = Math.floor(Date.now() / 60000) * 60000;
  const release = now - 6 * 3600e3;
  const t0 = Date.now();
  let n = 0;
  const counted = (p: Json) => { n += p.traces?.length || 0; return db.tx(() => ingest(p)); };
  const day = await generate(counted, { hours: 24, rpm: Number(opt('day-rpm', '300')), now: now - 3600e3, release, staging: true });
  process.stdout.write(`24 h: ${day.requests.toLocaleString()} requests… `);
  const hour = await generate(counted, { hours: 1, rpm: Number(opt('hour-rpm', '10000')), now, release, staging: true });
  console.log(`last hour: ${hour.requests.toLocaleString()} requests (${n.toLocaleString()} executions in ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close?.();
  fs.writeFileSync(fixtureMeta, JSON.stringify({ now, executions: n, built: new Date().toISOString() }));
  console.log(`${fixture}: ${(fs.statSync(fixture).size / 1e6).toFixed(0)} MB`);
  process.exit(0);
}

// ---------------------------------------------------------------- benchmark

if (!fs.existsSync(fixtureMeta)) { console.error(`No fixture at ${fixture}: run with --build-fixture first.`); process.exit(1); }
const { now } = JSON.parse(fs.readFileSync(fixtureMeta, 'utf8')) as { now: number };
const cli = path.resolve(opt('server', path.join(root, 'packages/server/dist/cli.js'))!);
const runs = Number(opt('runs', '10'));
const loadRate = Number(opt('load', '40'));
const loadMs = Number((opt('load-for', '30s') as string).replace(/s$/, '')) * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-readbench-run-'));
const dbFile = path.join(dir, 'obzerver.db');
fs.copyFileSync(fixture, dbFile);
const port = 4900 + Math.floor(Math.random() * 300);
const url = `http://127.0.0.1:${port}`;
const key = 'obz_live_readbench';
let log = '';
const start = async (): Promise<ChildProcess> => {
  const p = spawn(process.execPath, [cli, '--db', dbFile, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', OBZERVER_PASSWORD: '', OBZERVER_DEFAULT_KEY: key, OBZERVER_INGEST_RATE: '0', OBZERVER_LOG: 'false', OBZERVER_RETENTION_DAYS: '3650' },
  });
  p.stdout!.on('data', (d) => { log += d; });
  p.stderr!.on('data', (d) => { log += d; });
  const t = performance.now();
  for (;;) {
    try { if ((await fetch(`${url}/healthz`)).ok) return p; } catch { /* starting */ }
    if (performance.now() - t > 600000 || p.exitCode != null) { console.error(`The server didn't start:\n${log.slice(-2000)}`); process.exit(1); }
    await sleep(50);
  }
};
// The first start upgrades the fixture's database if this build needs to (timed); measurements are taken on a
// second start, so a one-off upgrade doesn't count in the memory numbers.
const t0 = performance.now();
let server = await start();
const startupMs = performance.now() - t0;
server.kill('SIGTERM');
await new Promise((r) => server.once('exit', r));
server = await start();
// Let start-up work finish (the first roll-up of the stored hours) before measuring: both builds get the same.
const settleMs = Number((opt('settle', '90s') as string).replace(/s$/, '')) * 1000;
await sleep(settleMs);
const pid = server.pid!;
const version = (await (await fetch(`${url}/api/meta`)).json() as Json).version as string;
console.log(`${version} on ${dbFile} · started in ${(startupMs / 1000).toFixed(1)} s`);

const status = () => fs.readFileSync(`/proc/${pid}/status`, 'utf8');
const kb = (field: string) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(status())?.[1] || 0);
const resetPeak = () => { try { fs.writeFileSync(`/proc/${pid}/clear_refs`, '5'); } catch { /* not Linux */ } };

const hour = `from=${now - 3600e3}&to=${now}`;
const day = `from=${now - 86400e3}&to=${now}`;
const top = ((await (await fetch(`${url}/api/operations?kind=http&${hour}`)).json()) as Json[])[0];
const PAGES: [string, string][] = [
  ['meta', '/api/meta'],
  ['overview · 1 h', `/api/overview?${hour}`],
  ['overview · 24 h', `/api/overview?${day}`],
  ['overview · 1 h · production', `/api/overview?${hour}&env=production`],
  ['requests · 1 h', `/api/operations?kind=http&protocol=http&${hour}`],
  ['requests · 24 h', `/api/operations?kind=http&protocol=http&${day}`],
  ['graphql · 1 h', `/api/operations?kind=http&protocol=graphql&${hour}`],
  ['graphql chart · 1 h', `/api/operations/series?protocol=graphql&${hour}`],
  ['jobs · 1 h', `/api/operations?kind=job&${hour}`],
  ['one route · 1 h', `/api/operation?kind=http&name=${encodeURIComponent(top.name)}&service=${encodeURIComponent(top.service)}&${hour}`],
  ['simple home · 1 h', `/api/simple?${hour}`],
  ['errors · 1 h', `/api/errors?${hour}`],
];
const slide = (u: string, ms: number) => u.replace(/from=(\d+)&to=(\d+)/, (_, f, t) => `from=${Number(f) + ms}&to=${Number(t) + ms}`);
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const r1 = (v: number) => Math.round(v * 10) / 10;

const pages: Json[] = [];
for (const [name, u] of PAGES) {
  resetPeak();
  const base = kb('VmRSS');
  const times: number[] = [];
  let cold = 0;
  let failed: string | null = null;
  for (let i = 0; i <= runs; i++) {
    const s = performance.now();
    // Like the dashboard's Live refresh: each run's window ends 5 s later than the one before.
    const r = await fetch(url + slide(u, i * 5000));
    const text = await r.text();
    if (!r.ok) { failed = `HTTP ${r.status}: ${(JSON.parse(text) as Json).message ?? ''}`; break; }
    const ms = performance.now() - s;
    if (i === 0) cold = ms; else times.push(ms);
  }
  const peak = kb('VmHWM');
  if (failed) { pages.push({ name, error: failed }); console.log(`${name.padEnd(30)} fails: ${failed}`); continue; }
  const row = { name, cold: r1(cold), p50: r1(pct(times, 50)), p95: r1(pct(times, 95)), peakMb: Math.round(peak / 1024), grewMb: Math.round((peak - base) / 1024) };
  pages.push(row);
  console.log(`${name.padEnd(30)} cold ${String(row.cold).padStart(7)} ms   p50 ${String(row.p50).padStart(7)} ms   p95 ${String(row.p95).padStart(7)} ms   peak ${row.peakMb} MB (+${row.grewMb})`);
}

// ---------------------------------------------------------------- under load: ingest while two people browse

let load: Json | null = null;
if (loadRate > 0) {
  const { generate } = await import(path.join(root, 'packages/server/dist/seed.js'));
  const zlib = await import('node:zlib');
  const batches: Buffer[] = [];
  await generate((p: Json) => {
    for (let i = 0; i < p.traces.length; i += 60) {
      const traces = p.traces.slice(i, i + 60).map((t: Json) => ({ ...t, ts: Date.now() - 2000 }));
      batches.push(zlib.gzipSync(JSON.stringify({ ...p, traces, errors: [], logs: [], runtime: [], metrics: [] }), { level: 1 }));
    }
    return { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 };
  }, { hours: 1, rpm: 120, staging: false });
  resetPeak();
  const ingestLat: number[] = [];
  const readLat: number[] = [];
  const healthLat: number[] = [];
  let stop = false;
  let sent = 0;
  let busy = 0;
  const reader = async () => {
    for (let k = 0; !stop; k++) {
      const [, u0] = PAGES[1 + (k % 10)];
      const u = slide(u0, Math.round(performance.now() - start));
      const s = performance.now();
      try { await (await fetch(url + u)).arrayBuffer(); readLat.push(performance.now() - s); } catch { /* counted by absence */ }
    }
  };
  const prober = async () => {
    while (!stop) {
      const s = performance.now();
      try { await (await fetch(`${url}/healthz`)).arrayBuffer(); healthLat.push(performance.now() - s); } catch { /* */ }
      await sleep(250);
    }
  };
  const start = performance.now();
  const bg = [reader(), reader(), prober()];
  const inflight: Promise<void>[] = [];
  while (performance.now() - start < loadMs) {
    const due = start + (sent / loadRate) * 1000;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    const body = batches[sent++ % batches.length];
    const s = performance.now();
    inflight.push(fetch(`${url}/v1/ingest`, { method: 'POST', body, headers: { 'x-obzerver-key': key, 'content-type': 'application/json', 'content-encoding': 'gzip' } })
      .then(async (r) => { await r.arrayBuffer(); if (r.status === 429) busy++; ingestLat.push(performance.now() - s); }, () => undefined));
  }
  await Promise.all(inflight);
  stop = true;
  await Promise.all(bg);
  load = {
    rate: loadRate, seconds: loadMs / 1000, sent, busy, reads: readLat.length,
    ingestP50: r1(pct(ingestLat, 50)), ingestP95: r1(pct(ingestLat, 95)), readP50: r1(pct(readLat, 50)), readP95: r1(pct(readLat, 95)),
    healthP99: r1(pct(healthLat, 99)), peakMb: Math.round(kb('VmHWM') / 1024),
  };
  console.log(`\nUnder load: ${loadRate} batches/s for ${loadMs / 1000} s with two people browsing`);
  console.log(`  ingest p50 ${load.ingestP50} ms · p95 ${load.ingestP95} ms · ${busy} busy · pages read ${readLat.length} · page p95 ${load.readP95} ms · /healthz p99 ${load.healthP99} ms · peak ${load.peakMb} MB`);
}

server.kill('SIGTERM');
await new Promise((r) => server.once('exit', r));
fs.rmSync(dir, { recursive: true, force: true });
const out = opt('out');
if (out) fs.writeFileSync(out, JSON.stringify({ version, startupMs: Math.round(startupMs), runs, pages, load }, null, 2));
