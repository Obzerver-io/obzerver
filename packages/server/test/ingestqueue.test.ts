// Under load: batches written together (group commit), "busy, retry later" past capacity, savepoints so one
// bad batch is undone alone, and WAL checkpoints in a worker thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../dist/db.js';
import { IngestQueue } from '../dist/ingestqueue.js';
import { createServer } from '../dist/server.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-q-')), 'o.db');

test('transactions nest as savepoints: a failure inside undoes only its own writes', () => {
  const db = new Db(':memory:');
  db.exec('CREATE TABLE t (n INTEGER)');
  db.tx(() => {
    db.run('INSERT INTO t VALUES (1)');
    assert.throws(() => db.tx(() => { db.run('INSERT INTO t VALUES (2)'); throw new Error('bad batch'); }));
    db.tx(() => db.run('INSERT INTO t VALUES (3)'));
  });
  assert.deepEqual(db.all<{ n: number }>('SELECT n FROM t ORDER BY n').map((r) => r.n), [1, 3]);
  assert.throws(() => db.tx(() => { db.run('INSERT INTO t VALUES (4)'); throw new Error('outer'); }));
  assert.equal(db.get<{ c: number }>('SELECT COUNT(*) c FROM t')!.c, 2);
});

test('queued batches are written in one transaction; a failing one is rejected alone', async () => {
  const db = new Db(':memory:');
  db.exec('CREATE TABLE t (n INTEGER)');
  let txs = 0;
  const q = new IngestQueue({ runInTx: (_slug, fn) => { txs++; db.tx(fn); } });
  const all = Array.from({ length: 20 }, (_, i) => q.submit('p', () => db.tx(() => { db.run('INSERT INTO t VALUES (?)', i); if (i === 7) throw new Error('nope'); return i; })));
  const out = await Promise.allSettled(all);
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 19);
  assert.match(String((out[7] as PromiseRejectedResult).reason), /nope/);
  assert.equal(txs, 1, 'one commit for the whole group');
  assert.equal(db.get<{ c: number }>('SELECT COUNT(*) c FROM t')!.c, 19);
  assert.equal(q.written, 19);
  q.close();
});

test('past capacity the queue says how long to wait, with a longer wait for a longer backlog', () => {
  const q = new IngestQueue({ runInTx: () => {}, maxQueued: 4 });
  assert.equal(q.shouldShed(), 0);
  for (let i = 0; i < 4; i++) void q.submit('p', () => i);
  const wait = q.shouldShed();
  assert.ok(wait >= 2 && wait <= 30, String(wait));
  assert.equal(q.shed, 1);
  q.close();
});

test('the ingest route answers "busy, retry later" before reading the body, and keeps every batch it accepts', async () => {
  const srv = await createServer({ dbFile: tmp(), defaultKey: 'k', alertIntervalMs: 1e9, port: 0, ingestQueue: 1 });
  const batch = (i: number) => ({
    sdk: { name: 't', version: '0' }, service: { id: 'api', instance: 'a' },
    traces: [{ traceId: `t${i}`.padStart(32, '0'), spanId: '1'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /x', method: 'GET', route: '/x', path: '/x', status: 200, ts: Date.now(), duration: 5, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false }],
  });
  // A batch is waiting to be written (the queue holds 1): the next one is told to come back later.
  const waiting = srv.ingestQueue.submit('default', () => 0);
  const busy = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: batch(1) as never });
  assert.equal(busy.statusCode, 429);
  assert.equal(busy.json().busy, true);
  assert.ok(Number(busy.headers['retry-after']) >= 2);
  await waiting;
  // Once it is written, batches are taken again; every accepted one is stored.
  const ok = await Promise.all([2, 3, 4].map((i) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: batch(i) as never })));
  const accepted = ok.filter((r) => r.statusCode === 200).length;
  assert.ok(accepted >= 1);
  assert.equal(srv.db.get<{ c: number }>('SELECT COUNT(*) c FROM traces')!.c, accepted);
  const health = (await srv.app.inject({ url: '/healthz' })).json();
  assert.equal(health.ingest.shed, 1 + ok.filter((r) => r.statusCode === 429).length);
  await srv.app.close();
});

test('WAL checkpoints run in a worker thread (and come back to the writer when turned off)', async () => {
  const a = new Db(tmp());
  assert.equal(a.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint, 0);
  a.exec('CREATE TABLE big (s TEXT)');
  a.tx(() => { for (let i = 0; i < 3000; i++) a.run('INSERT INTO big VALUES (?)', 'x'.repeat(500)); });
  await new Promise((r) => setTimeout(r, 1600));
  // Everything in the log has been copied into the database file by the worker.
  const cp = a.get<{ log: number; checkpointed: number }>('PRAGMA wal_checkpoint(PASSIVE)')!;
  assert.ok(cp.log > 0 && cp.checkpointed === cp.log, JSON.stringify(cp));
  a.close();
  process.env.OBZERVER_BACKGROUND_CHECKPOINT = 'false';
  const b = new Db(tmp());
  assert.equal(b.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')!.wal_autocheckpoint, 1000);
  b.close();
  delete process.env.OBZERVER_BACKGROUND_CHECKPOINT;
});
