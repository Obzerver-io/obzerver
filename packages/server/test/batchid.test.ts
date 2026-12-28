// 0.32.9: a batch the SDK sends again after a timeout (the collector had stored it) is stored and counted once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { Db, retention, batchStored, noteBatch, BATCH_IDS_KEPT_MS } from '../dist/db.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

const batch = (batchId: string | undefined, n: number, at: number): IngestPayload => ({
  sdk: { name: '@obzerver/node', version: '0.32.9' }, batchId,
  service: { id: 'api', version: '1.0.0', instance: 'h:1' },
  traces: Array.from({ length: n }, (_, i) => ({
    traceId: `${batchId ?? 'none'}${i}`.padEnd(32, '0').slice(0, 32), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /x', method: 'GET', route: '/x', path: '/x',
    status: 200, ts: at + i, duration: 5, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true,
  })) as IngestPayload['traces'],
  logs: [{ ts: at, level: 'info', message: 'hello', logger: null, traceId: null, spanId: null }],
});

test('a batch sent again with the same id is stored and metered once', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k_test', alertIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
  const post = async (p: IngestPayload) => { const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', payload: p as never, headers: { 'x-obzerver-key': 'k_test' } }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const now = Date.now() - 60000;
  const used = async () => ((await srv.app.inject({ url: '/api/usage' })).json() as { used: number }).used;
  const first = await post(batch('AbCdEfGh12345678', 3, now));
  assert.equal(first.accepted.traces, 3);
  assert.equal(first.duplicate, undefined);
  const metered = await used();
  assert.ok(metered >= 3, `metered: ${metered}`);
  const again = await post(batch('AbCdEfGh12345678', 3, now));
  assert.equal(again.duplicate, true, 'recognised');
  assert.equal(again.accepted.traces, 0);
  assert.equal(await used(), metered, 'not metered again');
  await post(batch('ZyXwVuTs87654321', 2, now + 10));
  await post(batch(undefined, 1, now + 20)); // an older SDK, without ids: stored every time
  await post(batch(undefined, 1, now + 30));
  const range = `?range=${3600e3}`;
  const ops = (await srv.app.inject({ url: `/api/operations${range}` })).json() as Array<{ name: string; calls: number }>;
  assert.equal(ops.find((o) => o.name === 'GET /x')?.calls, 3 + 2 + 1 + 1, 'the repeat added nothing');
  const logs = (await srv.app.inject({ url: `/api/logs${range}` })).json() as { logs: unknown[] };
  assert.equal(logs.logs.length, 4);
  await srv.app.close();
});

test('ids are remembered a day, and only well-formed ones', () => {
  const db = new Db(':memory:');
  const t0 = Date.now() - BATCH_IDS_KEPT_MS - 60000;
  noteBatch(db, 'OldOldOld1234567', t0);
  noteBatch(db, 'NewNewNew1234567');
  noteBatch(db, 'bad id with spaces');
  noteBatch(db, 42);
  assert.equal(batchStored(db, 'OldOldOld1234567'), true);
  assert.equal(batchStored(db, 'bad id with spaces'), false);
  retention(db, 30);
  assert.equal(batchStored(db, 'OldOldOld1234567'), false, 'forgotten after a day');
  assert.equal(batchStored(db, 'NewNewNew1234567'), true);
});
