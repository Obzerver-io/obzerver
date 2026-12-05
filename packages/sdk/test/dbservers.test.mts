// The database servers an app talks to, and their versions, learned while connecting: pg against a real Postgres
// (set POSTGRES_URL), SQL Server's login acknowledgement through tedious's own token handler, and
// mysql2's handshake on a stand-in connection (there is no MySQL here).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireDatabase } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const PG = process.env.POSTGRES_URL;
const payloads: IngestPayload[] = [];
let collector: http.Server;
let obz: Obzerver;

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { payloads.push(JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString())); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  obz = (require('../dist/index.js') as { default: Obzerver }).default;
  obz.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'db-versions', flushInterval: 60000, runtimeMetricsInterval: 60000 });
});
after(() => collector.close());

/** What the last payload said about the app's databases. */
async function reported(): Promise<WireDatabase[]> {
  const n = payloads.length;
  await obz.job('tick', async () => {})();
  await obz.flush();
  // Every payload sent since (a spooled one from an earlier run can arrive in between).
  return payloads.slice(n).flatMap((p) => p.service.databases ?? []);
}

test('version numbers out of what servers say', () => {
  const { versionNumber } = require('../dist/instrument/dbservers.js') as typeof import('../dist/instrument/dbservers.js');
  assert.equal(versionNumber('16.4 (Ubuntu 16.4-1.pgdg24.04+1)'), '16.4');
  assert.equal(versionNumber('10.11.6-MariaDB-0ubuntu0.24.04.1'), '10.11.6');
  assert.equal(versionNumber('8.0.36'), '8.0.36');
  assert.equal(versionNumber('PostgreSQL'), null);
});

test('pg: the version Postgres sends while connecting', { skip: !PG && 'set POSTGRES_URL to run' }, async () => {
  const { Pool } = require('pg') as typeof import('pg');
  const pool = new Pool({ connectionString: PG, max: 1 });
  await pool.query('SELECT 1');
  await pool.end();
  const pg = (await reported()).find((d) => d.system === 'postgres' && d.host === '127.0.0.1');
  assert.ok(pg, 'reported');
  assert.match(pg.version, /^\d+\.\d+$/);
  assert.match(String(pg.detail), new RegExp(`^${pg.version.replace('.', '\\.')}`));
  assert.equal(pg.db, 'postgres');
});

test('SQL Server: the version in the login acknowledgement', async () => {
  require('tedious'); // the agent wraps its token handler as it loads
  const { Login7TokenHandler } = require('tedious/lib/token/handler.js') as { Login7TokenHandler: new (c: unknown) => { onLoginAck(t: unknown): void } };
  const conn = { config: { server: 'sql.local', options: { database: 'orders', tdsVersion: '7_4' } } };
  new Login7TokenHandler(conn).onLoginAck({ interface: 'SQL_TSQL', tdsVersion: '7_4', progName: 'Microsoft SQL Server', progVersion: { major: 16, minor: 0, buildNumHi: 16, buildNumLow: 39 } });
  const d = (await reported()).find((x) => x.system === 'mssql');
  assert.deepEqual([d?.host, d?.db, d?.version, d?.detail], ['sql.local', 'orders', '16.0.4135', '16.0.4135 (Microsoft SQL Server)']);
});

test('mysql2: the version in the handshake, MySQL or MariaDB', async () => {
  const { patchMysql2 } = require('../dist/instrument/db.js') as typeof import('../dist/instrument/db.js');
  class Connection {
    config = { host: 'maria.local', database: 'shop' };
    _handshakePacket = { serverVersion: '10.11.6-MariaDB-0ubuntu0.24.04.1' };
    query(_sql: string, cb?: () => void) { cb?.(); }
  }
  patchMysql2({ Connection });
  new Connection().query('SELECT 1', () => {});
  const d = (await reported()).find((x) => x.system === 'mysql');
  assert.deepEqual([d?.product, d?.host, d?.version], ['MariaDB', 'maria.local', '10.11.6']);
});
