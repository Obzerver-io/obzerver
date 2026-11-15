// Auto-instrumented background jobs: BullMQ workers, node-cron and cron.
// Libraries are loaded with ESM `import()` after init, which also exercises the
// routing of dual-package ESM imports to the patched CommonJS copy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireError } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
const errors: WireError[] = [];
let collector: http.Server;
let sdk: Obzerver;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REDIS = process.env.REDIS_URL || 'redis://127.0.0.1:6380';

function redisReachable(url: string): Promise<boolean> {
  const u = new URL(url);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port || 6379), u.hostname);
    s.setTimeout(500);
    s.once('connect', () => { s.end(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      traces.push(...(body.traces || []));
      errors.push(...(body.errors || []));
      res.end('{}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, r));
  const { default: s } = require('../dist/index.js') as { default: Obzerver };
  sdk = s.init({ endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'jobs-test', flushInterval: 60000, runtimeMetricsInterval: 60000 });
});

after(() => { collector.close(); });

test('node-cron ticks are jobs (ESM import)', async () => {
  const cron = await import('node-cron');
  let runs = 0;
  const task = cron.schedule('* * * * * *', async function reportTick() {
    runs++;
    await sleep(5);
    if (runs === 2) throw new Error('tick failed');
  }, { name: 'report-tick' });
  await sleep(2600);
  await task.stop();
  await sdk.flush();
  const got = traces.filter((t) => t.name === 'report-tick');
  assert.ok(got.length >= 2, `expected 2+ runs, got ${got.length}`);
  assert.ok(got.every((t) => t.kind === 'job' && t.queue === 'cron'));
  assert.ok(got.some((t) => t.failed && t.errorMessage === 'tick failed'));
  assert.ok(errors.some((e) => e.message === 'tick failed' && !e.handled));
});

test('cron (kelektiv) onTick runs are jobs', async () => {
  const { CronJob } = await import('cron');
  let runs = 0;
  const job = CronJob.from({ cronTime: '* * * * * *', name: 'cleanup-carts', start: true, onTick: async () => { runs++; await sleep(3); } });
  await sleep(1600);
  await job.stop();
  await sdk.flush();
  assert.ok(runs >= 1);
  const got = traces.filter((t) => t.name === 'cleanup-carts');
  assert.equal(got.length, runs);
  assert.ok(got.every((t) => t.kind === 'job' && !t.failed && t.queue === 'cron'));
});

test('BullMQ worker runs are jobs with queue wait and attempts', async (t) => {
  if (!(await redisReachable(REDIS))) { t.skip(`no Redis at ${REDIS}`); return; }
  const { Queue, Worker } = await import('bullmq');
  const u = new URL(REDIS);
  const connection = { host: u.hostname, port: Number(u.port || 6379) };
  const qname = `obz-test-${process.pid}`;
  const queue = new Queue(qname, { connection });
  let n = 0;
  // A manual bullmq() wrapper inside the auto-instrumented worker must not create a second trace.
  const worker = new Worker(qname, sdk.bullmq(async (job: { name: string; data: { fail?: boolean } }) => {
    n++;
    await sleep(10);
    if (job.data.fail) throw new Error('smtp down');
    return 'ok';
  }), { connection });
  await queue.add('send-email', {});
  await queue.add('send-email', { fail: true }, { attempts: 1 });
  for (let i = 0; i < 50 && n < 2; i++) await sleep(100);
  await sleep(200);
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await sdk.flush();
  const got = traces.filter((x) => x.name === 'send-email');
  assert.equal(got.length, 2, 'one trace per run, no duplicates from the manual wrapper');
  assert.ok(got.every((x) => x.kind === 'job' && x.queue === qname && x.attempt === 1 && typeof x.queueWait === 'number'));
  assert.equal(got.filter((x) => x.failed).length, 1);
});
