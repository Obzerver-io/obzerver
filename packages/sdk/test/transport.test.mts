// Transport: what the SDK does when the collector says slow down (429) or no (401/403).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { Transport } from '../dist/transport.js';

async function collector(answers: Array<{ status: number; headers?: Record<string, string>; body?: string; hang?: number }>) {
  const hits: number[] = [];
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const a = answers[Math.min(hits.length, answers.length - 1)];
      hits.push(Date.now());
      try { bodies.push(JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString())); } catch { bodies.push(null); }
      // hang: answer only after this long (past the SDK's timeout: it gives up although the batch arrived).
      const send = () => { if (!res.destroyed) res.writeHead(a.status, a.headers).end(a.body ?? '{}'); };
      if (a.hang) setTimeout(send, a.hang); else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, bodies, close: () => { server.closeAllConnections(); server.close(); } };
}

const meta = { sdk: { name: '@obzerver/node', version: 'test' }, service: { id: 'svc', version: null, instance: 'i' } } as any;
const log = (out: string[]) => (m: string) => out.push(m);

test('429: keeps the batch, waits for Retry-After, then sends it', async () => {
  const c = await collector([{ status: 429, headers: { 'retry-after': '1' } }, { status: 200 }]);
  const logs: string[] = [];
  const t = new Transport({ endpoint: c.url, appKey: 'k', flushInterval: 60000 }, log(logs));
  t.meta = meta;
  t.push('logs', { ts: Date.now(), level: 'info', message: 'hello' } as any);
  await t.flush();
  assert.equal(c.hits.length, 1);
  assert.equal(t.size(), 1, 'the batch is kept');
  await t.flush();
  assert.equal(c.hits.length, 1, 'no retry before Retry-After');
  await new Promise((r) => setTimeout(r, 1100));
  await t.flush();
  assert.equal(c.hits.length, 2);
  assert.equal(t.size(), 0);
  assert.deepEqual(logs, [], 'being rate limited is not an error worth logging');
  await t.close(); c.close();
});

test('403 (wrong environment for the key) is reported once and the data dropped', async () => {
  const c = await collector([{ status: 403, body: JSON.stringify({ error: 'This key only accepts the "production" environment' }) }]);
  const logs: string[] = [];
  const t = new Transport({ endpoint: c.url, appKey: 'k', flushInterval: 60000 }, log(logs));
  t.meta = meta;
  for (let i = 0; i < 3; i++) { t.push('logs', { ts: Date.now(), level: 'info', message: `m${i}` } as any); await t.flush(); }
  assert.equal(c.hits.length, 3);
  assert.equal(t.size(), 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /403.*production/);
  await t.close(); c.close();
});

test('429 past the plan limit: the batch is dropped (not queued), reported once, and sending waits', async () => {
  const body = JSON.stringify({ error: "This month's events are past 2× the Free plan's allowance.", usage: 'refused' });
  const c = await collector([{ status: 429, headers: { 'retry-after': '1' }, body }, { status: 200 }]);
  const logs: string[] = [];
  const t = new Transport({ endpoint: c.url, appKey: 'k', flushInterval: 60000 }, log(logs));
  t.meta = meta;
  t.push('logs', { ts: Date.now(), level: 'info', message: 'one' } as any);
  t.push('traces', { traceId: 'x' } as any);
  await t.flush();
  assert.equal(c.hits.length, 1);
  assert.equal(t.size(), 0, 'dropped, not queued');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Free plan/);
  t.push('logs', { ts: Date.now(), level: 'info', message: 'two' } as any);
  await t.flush();
  assert.equal(c.hits.length, 1, 'waits for Retry-After');
  await t.close(); c.close();
});

test('a batch that got no answer is sent again unchanged, with the same batch id', async () => {
  // The first answer comes after the SDK has given up (the collector did get it); the second is fine.
  const c = await collector([{ status: 200, hang: 10500 }, { status: 200 }, { status: 200 }]);
  const logs: string[] = [];
  const t = new Transport({ endpoint: c.url, appKey: 'k', flushInterval: 60000 }, log(logs));
  t.meta = meta;
  t.push('logs', { ts: 1, level: 'info', message: 'first' } as any);
  await t.flush();
  assert.equal(t.size(), 1, 'kept until confirmed');
  t.push('logs', { ts: 2, level: 'info', message: 'later' } as any);
  await t.flush();
  assert.equal(c.hits.length, 3, 'the first batch again, then the new one');
  assert.equal(c.bodies[0].batchId, c.bodies[1].batchId, 'same id when sent again');
  assert.deepEqual(c.bodies[1].logs.map((l: any) => l.message), ['first'], 'unchanged: what came in since goes in its own batch');
  assert.notEqual(c.bodies[2].batchId, c.bodies[1].batchId);
  assert.deepEqual(c.bodies[2].logs.map((l: any) => l.message), ['later']);
  assert.match(c.bodies[0].batchId, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(t.size(), 0);
  await t.close(); c.close();
});

test('a batch refused for being busy keeps its id too', async () => {
  const c = await collector([{ status: 429, headers: { 'retry-after': '1' } }, { status: 200 }]);
  const t = new Transport({ endpoint: c.url, appKey: 'k', flushInterval: 60000 }, () => {});
  t.meta = meta;
  t.push('logs', { ts: 1, level: 'info', message: 'one' } as any);
  await t.flush();
  t.push('logs', { ts: 2, level: 'info', message: 'two' } as any);
  await new Promise((r) => setTimeout(r, 1100));
  await t.flush();
  assert.equal(c.bodies[0].batchId, c.bodies[1].batchId);
  assert.deepEqual(c.bodies[1].logs.map((l: any) => l.message), ['one']);
  assert.deepEqual(c.bodies[2].logs.map((l: any) => l.message), ['two']);
  await t.close(); c.close();
});
