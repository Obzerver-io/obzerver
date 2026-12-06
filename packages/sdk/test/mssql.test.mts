// SQL Server through tedious and mssql. There is no SQL Server here, so the real packages run with tedious's network
// layer stood in for: Connection.connect logs straight in, and makeRequest completes each request 20 ms later with
// 3 rows, the way tedious does (request.callback). Everything above it (mssql's pool, requests, parameters,
// prepared statements, stored procedures, tedious's execSql/execute validation) is the real code.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const payloads: IngestPayload[] = [];
const traces: WireTrace[] = [];
let collector: http.Server;

type Req = { callback(err: unknown, rows?: number): void; sqlTextOrProcedure?: string; emit(ev: string, ...a: unknown[]): void };
let handles = 0;
/** The session IDs the stand-in server hands out. */
let spids = 50;
/** What the stand-in server does with each request: fail the ones whose SQL matches, after 20 ms. */
const failWhen = /\bNope\b/;

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const p = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      payloads.push(p); traces.push(...(p.traces || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  obzerver.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'mssql-svc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
  // tedious's network layer, stood in for (set after the agent patched the public methods, which call these).
  const tedious = require('tedious') as { Connection: { prototype: Record<string, any> } };
  const C = tedious.Connection.prototype;
  // Each connection gets tedious's real packet reader, fed a TDS packet header carrying the session ID SQL Server
  // gave it (51, 52, …), as the login response would.
  const IncomingMessageStream = require('tedious/lib/incoming-message-stream') as new (debug: object) => { write(b: Buffer): boolean };
  C.connect = function (this: any, cb: (err?: unknown) => void) {
    this.state = this.STATE.LOGGED_IN;
    const ims = new IncomingMessageStream({ packet() {}, data() {} });
    const header = Buffer.from([0x04, 0x01, 0x00, 0x08, 0x00, 0x00, 0x01, 0x00]);
    header.writeUInt16BE(++spids, 4);
    ims.write(header);
    this.messageIo = { incomingMessageStream: ims };
    setImmediate(() => cb());
  };
  C.makeRequest = function (this: any, request: Req) {
    const failed = failWhen.test(String(request.sqlTextOrProcedure));
    // sp_prepare returns the statement's handle as an output parameter.
    if (request.sqlTextOrProcedure === 'sp_prepare') { const h = ++handles; setTimeout(() => request.emit('returnValue', 'handle', h, {}), 10); }
    setTimeout(() => request.callback(failed ? Object.assign(new Error('Invalid object name \'Nope\'.'), { number: 208 }) : null, failed ? undefined : 3), 20);
  };
  C.close = function (this: any) { setImmediate(() => this.emit('end')); };
});
after(() => collector.close());

const dbSpans = (name: string) => (traces.find((t) => t.name === name)!.spans ?? []).filter((s: WireSpan) => s.kind === 'db');
const poolSpans = (name: string) => (traces.find((t) => t.name === name)!.spans ?? []).filter((s: WireSpan) => s.kind === 'pool');

test('mssql over tedious: queries, batches, procedures and prepared statements are db spans', async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const sql = require('mssql') as typeof import('mssql');
  const pool = new sql.ConnectionPool({ server: 'db.local', database: 'shop', user: 'u', password: 'p', pool: { max: 4 }, options: { trustServerCertificate: true } });
  await pool.connect();

  await obzerver.job('mssql-calls', async () => {
    await pool.request().input('id', sql.Int, 42).input('name', sql.NVarChar, 'Ada').query("SELECT * FROM [dbo].[Orders] WHERE id = @id AND status = N'paid' AND name = @name");
    await pool.request().query('UPDATE dbo.Orders SET seen = 1 WHERE id = 7');
    await pool.request().input('customer', sql.Int, 1).execute('dbo.GetOrdersForCustomer');
    const ps = new sql.PreparedStatement(pool);
    ps.input('id', sql.Int);
    await ps.prepare('SELECT total FROM Orders WHERE id = @id');
    await ps.execute({ id: 1 });
    await ps.execute({ id: 2 });
    await ps.unprepare();
    await pool.request().query('SELECT * FROM Nope').catch(() => {});
    const tx = new sql.Transaction(pool);
    await tx.begin();
    await tx.request().query('INSERT INTO Exports (ReportId) VALUES (@p0)');
    await tx.commit();
  })();
  await pool.close();
  await obzerver.flush();

  const spans = dbSpans('mssql-calls');
  assert.deepEqual(spans.map((s: WireSpan) => s.name), [
    'SELECT Orders', 'UPDATE Orders', 'EXEC GetOrdersForCustomer', 'SELECT Orders', 'SELECT Orders', 'SELECT Nope', 'BEGIN', 'INSERT Exports', 'COMMIT',
  ]);
  assert.equal(spans[0].attrs?.statement, 'SELECT * FROM [dbo].[Orders] WHERE id = ? AND status = ? AND name = ?', 'values and @parameters taken out');
  assert.deepEqual([spans[0].attrs?.system, spans[0].attrs?.db, spans[0].attrs?.host, spans[0].attrs?.driver, spans[0].attrs?.rows], ['mssql', 'shop', 'db.local', 'tedious', 3]);
  assert.equal(spans[1].attrs?.statement, 'UPDATE dbo.Orders SET seen = ? WHERE id = ?');
  assert.equal(spans[2].attrs?.statement, 'EXEC dbo.GetOrdersForCustomer');
  assert.equal(spans[3].attrs?.statement, 'SELECT total FROM Orders WHERE id = ?', 'each run of a prepared statement');
  for (const s of spans.slice(0, 5)) assert.ok(s.duration >= 15 && !s.error, `${s.name} lasts until tedious completes it`);
  assert.match(String(spans[5].error), /Invalid object name/, 'a failing statement fails its span');
  assert.ok(payloads.some((p) => p.service.frameworks?.includes('tedious') && p.service.frameworks?.includes('mssql pool')));
});

test('mssql over tedious: each query span carries the session ID (SPID) its connection was given', async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const sql = require('mssql') as typeof import('mssql');
  const pool = new sql.ConnectionPool({ server: 'db.local', database: 'shop', user: 'u', password: 'p', pool: { max: 2, min: 0 }, options: { trustServerCertificate: true } });
  await pool.connect();
  await obzerver.job('mssql-spid', async () => {
    // Two at once: two connections, two sessions.
    await Promise.all([pool.request().query('SELECT a FROM T1'), pool.request().query('SELECT b FROM T2')]);
    await pool.request().query('SELECT c FROM T3');
  })();
  await pool.close();
  await obzerver.flush();
  const spans = dbSpans('mssql-spid');
  assert.equal(spans.length, 3);
  for (const s of spans) assert.ok(Number(s.attrs?.spid) > 50, `${s.name} has its session ID (${s.attrs?.spid})`);
  assert.equal(new Set(spans.slice(0, 2).map((s: WireSpan) => s.attrs?.spid)).size, 2, 'two connections, two sessions');
  assert.ok(spans.slice(0, 2).some((s: WireSpan) => s.attrs?.spid === spans[2].attrs?.spid), 'the third query reused a pooled connection and its session');
});

test('mssql ConnectionPool: calls that wait for a connection get a pool span', async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const sql = require('mssql') as typeof import('mssql');
  const pool = new sql.ConnectionPool({ server: 'db.local', database: 'shop', user: 'u', password: 'p', pool: { max: 1 }, options: { trustServerCertificate: true } });
  await pool.connect();
  // Opening the pool's one connection, outside a request.
  await pool.request().query('SELECT 1');
  // The first call into a cold pool waits while a connection opens.
  const cold = new sql.ConnectionPool({ server: 'db.local', database: 'shop', user: 'u', password: 'p', pool: { max: 1 }, options: { trustServerCertificate: true } });
  await cold.connect();
  await obzerver.job('mssql-cold', async () => { await cold.request().query('SELECT 1'); })();
  await cold.close();
  await obzerver.job('mssql-busy', async () => {
    await Promise.all(Array.from({ length: 4 }, (_, i) => pool.request().query(`SELECT ${i}`)));
  })();
  await obzerver.job('mssql-idle', async () => { await pool.request().query('SELECT 1'); })();
  await obzerver.job('mssql-promise', async () => {
    const held = pool.request().query('SELECT 1');
    const ps = new sql.PreparedStatement(pool); // a prepared statement takes its connection through acquire too
    await ps.prepare('SELECT 2');
    await ps.unprepare();
    await held;
  })();
  await pool.close();
  await obzerver.flush();

  const waits = poolSpans('mssql-busy');
  assert.equal(waits.length, 3, 'the first query took the idle connection; three waited');
  for (const s of waits) assert.deepEqual([s.name, s.attrs?.system, s.attrs?.reason, s.attrs?.size, s.attrs?.inUse], ['connection wait (mssql)', 'mssql', 'queued', 1, 1]);
  assert.deepEqual(waits.map((s: WireSpan) => s.attrs?.waiting).sort(), [0, 1, 2], 'how many were already waiting');
  assert.ok(Math.max(...waits.map((s: WireSpan) => s.duration)) >= 55, 'the last one waited for three queries');
  assert.equal(poolSpans('mssql-idle').length, 0, 'an idle connection: nothing recorded');
  assert.equal(poolSpans('mssql-promise').length, 1, 'the prepared statement waited for the query');
  const coldWaits = poolSpans('mssql-cold');
  assert.deepEqual(coldWaits.map((s: WireSpan) => s.attrs?.reason), ['connecting'], 'a connection being opened');
});

test('T-SQL statements are named and shaped', () => {
  const { normalizeSql, summarizeSql } = require('../dist/instrument/db.js') as typeof import('../dist/instrument/db.js');
  assert.equal(normalizeSql("INSERT INTO t (a, b) VALUES (@p0, N'Zoë''s'), (0x1F, 3)", 'mssql'), 'INSERT INTO t (a, b) VALUES (?), (?)');
  assert.equal(normalizeSql('SELECT @@ROWCOUNT, @id', 'mssql'), 'SELECT @@ROWCOUNT, ?', '@@ globals stay');
  assert.equal(normalizeSql('SELECT @id', 'postgres'), 'SELECT @id', 'other systems keep @names');
  assert.equal(summarizeSql('EXEC [sales].[usp_GetOrders] ?'), 'EXEC usp_GetOrders');
  assert.equal(summarizeSql('MERGE INTO dbo.Stock AS t USING src ON ...'), 'MERGE Stock');
  assert.equal(summarizeSql('MERGE dbo.Stock AS t USING src'), 'MERGE Stock');
  assert.equal(summarizeSql('SELECT TOP (?) * FROM [Orders] o JOIN Lines l ON ...'), 'SELECT Orders');
});
