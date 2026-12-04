// Connection-pool waits. pg's Pool against a real Postgres (set POSTGRES_URL): a pool of one connection, four
// queries at once inside one request; three wait, and each wait is a "pool" span with the pool's state. mysql2's
// pool is checked against a stand-in with the same internals (no MySQL here).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const PG = process.env.POSTGRES_URL;
const traces: WireTrace[] = [];
let collector: http.Server;
let collectorUrl = '';

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { traces.push(...((JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload).traces || [])); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  obzerver.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'pool-svc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
});
after(() => collector.close());

test('pg Pool: queries that wait for a connection get a pool span', { skip: !PG && 'set POSTGRES_URL to run' }, async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const { Pool } = require('pg') as typeof import('pg');
  const pool = new Pool({ connectionString: PG, max: 1 });
  await pool.query('SELECT 1'); // the one connection, opened outside the request

  await obzerver.job('busy-pool', async () => {
    await Promise.all(Array.from({ length: 4 }, () => pool.query('SELECT pg_sleep(0.03)')));
  })();
  await obzerver.job('idle-pool', async () => { await pool.query('SELECT 1'); })();
  // A client taken by hand waits the same way.
  await obzerver.job('manual-client', async () => {
    const held = await pool.connect();
    const waiting = pool.connect();
    setTimeout(() => held.release(), 30);
    (await waiting).release();
  })();
  await pool.end();
  await obzerver.flush();

  const busy = traces.find((t) => t.name === 'busy-pool')!;
  const waits = (busy.spans ?? []).filter((s: WireSpan) => s.kind === 'pool');
  assert.equal(waits.length, 3, 'the first query took the idle connection; three waited');
  for (const s of waits) {
    assert.equal(s.name, 'connection wait (postgres)');
    assert.equal(s.attrs?.reason, 'queued');
    assert.equal(s.attrs?.size, 1);
    assert.equal(s.attrs?.inUse, 1);
  }
  assert.deepEqual(waits.map((s: WireSpan) => s.attrs?.waiting).sort(), [0, 1, 2], 'how many were already waiting');
  assert.ok(Math.max(...waits.map((s: WireSpan) => s.duration)) >= 80, 'the last one waited for three queries');
  assert.equal((traces.find((t) => t.name === 'idle-pool')!.spans ?? []).filter((s: WireSpan) => s.kind === 'pool').length, 0, 'an idle connection: nothing recorded');
  const manual = (traces.find((t) => t.name === 'manual-client')!.spans ?? []).filter((s: WireSpan) => s.kind === 'pool');
  assert.equal(manual.length, 1);
  assert.ok(manual[0].duration >= 25);
});

test('mysql2 Pool: getConnection waits are recorded (a stand-in with mysql2\'s pool internals)', async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const { patchMysql2Pool } = require('../dist/instrument/pools.js') as typeof import('../dist/instrument/pools.js');
  type Cb = (err: unknown, conn?: { release(): void }) => void;
  class Pool {
    config = { connectionLimit: 1 };
    _allConnections: object[] = [{}];
    _freeConnections: object[] = [{}];
    _connectionQueue: Cb[] = [];
    getConnection(cb: Cb) {
      const conn = { release: () => { const next = this._connectionQueue.shift(); if (next) setTimeout(() => next(null, conn), 0); else this._freeConnections.push({}); } };
      if (this._freeConnections.length) { this._freeConnections.pop(); return cb(null, conn); }
      this._connectionQueue.push(cb);
    }
  }
  assert.equal(patchMysql2Pool({ Pool }), true);
  assert.equal(patchMysql2Pool({ Pool }), false, 'once');
  const pool = new Pool();
  await obzerver.job('mysql-pool', async () => {
    const take = () => new Promise<{ release(): void }>((r) => pool.getConnection((_e, c) => r(c!)));
    const first = await take();
    const second = take();
    setTimeout(() => first.release(), 25);
    (await second).release();
  })();
  await obzerver.flush();
  const waits = (traces.find((t) => t.name === 'mysql-pool')!.spans ?? []).filter((s: WireSpan) => s.kind === 'pool');
  assert.equal(waits.length, 1);
  assert.equal(waits[0].name, 'connection wait (mysql)');
  assert.deepEqual([waits[0].attrs?.reason, waits[0].attrs?.size, waits[0].attrs?.inUse, waits[0].attrs?.waiting], ['queued', 1, 1, 0]);
  assert.ok(waits[0].duration >= 20);
});
