// 0.32.9: anomaly detection and an anomaly's investigation run in the read worker, not on the server's event loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { generate } from '../dist/seed.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

test('detecting anomalies goes to the read worker when the database is a file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-anom-'));
  const srv = await createServer({ dbFile: path.join(dir, 'o.db'), defaultKey: 'k_test', alertIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN, readThreads: 1 });
  try {
    await generate(srv.ingest, { hours: 2, rpm: 20, flat: true });
    const health = async () => (await srv.app.inject({ url: '/healthz' })).json() as { reads: { threads: number; done: number } };
    const before = (await health()).reads.done;
    const r = await srv.app.inject({ method: 'POST', url: '/api/anomalies/detect' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().ok, true);
    const after = await health();
    assert.ok(after.reads.threads >= 1, 'a worker thread is running');
    assert.ok(after.reads.done > before, 'the detection ran there');
    // It wrote through its own connection: the main one sees the result.
    const list = await srv.app.inject({ url: '/api/anomalies' });
    assert.equal(list.statusCode, 200, list.body);
  } finally {
    await srv.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
