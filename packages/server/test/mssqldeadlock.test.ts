// 0.22.2. SQL Server deadlocks: system_health's reports read, parsed, grouped, explained and tied to the requests that
// ran each side, on recorded reports (test/fixtures/mssql/deadlock-*.xml).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../dist/server.js';
import { Db, retention } from '../dist/db.js';
import * as MS from '../dist/mssql.js';
import * as DL from '../dist/mssqldeadlock.js';
import { readDeadlocks, type DmvSource } from '../dist/mssqlcollector.js';

type Json = Record<string, any>;
const here = path.dirname(fileURLToPath(import.meta.url));
const xml = (name: string) => fs.readFileSync(path.join(here, 'fixtures/mssql', `${name}.xml`), 'utf8');
const OPP = xml('deadlock-opposite-order'), RTU = xml('deadlock-read-then-update');
// The recordings' server runs at UTC+2: its lastbatchstarted 12:15:39.397 is 10:15:39.397Z.
const TZ = 120;

test('a deadlock report: sessions, victim, statements, locks held and wanted, objects, isolation, times in UTC', () => {
  const d = DL.parseDeadlock(OPP, TZ)!;
  assert.equal(d.ts, Date.parse('2026-12-06T10:15:42.317Z'));
  assert.equal(d.processes.length, 2);
  const [a, b] = d.processes;
  assert.deepEqual([a.session, a.victim, b.session, b.victim], [63, true, 71, false]);
  assert.equal(a.statement, 'UPDATE dbo.Stock SET qty = qty - ? WHERE sku = ?', 'the input buffer, its parameter list and values left out');
  assert.equal(b.statement, 'UPDATE dbo.Orders SET status = ? WHERE id = ?');
  assert.deepEqual([a.waitMode, a.waitMs, a.isolation, a.database, a.host, a.pid, a.program, a.transactions], ['U', 2914, 'read committed', 'Shop', 'web-1', 4242, 'Tedious', 2]);
  assert.equal(a.batchStart, Date.parse('2026-12-06T10:15:39.397Z'));
  assert.deepEqual(d.resources.map((r) => r.label), ['Orders (PK_Orders) row', 'Stock (PK_Stock) row']);
  const stock = d.resources.find((r) => r.object === 'Shop.dbo.Stock')!;
  assert.deepEqual(a.holds, [{ resource: stock.id, mode: 'X' }], '63 held the Stock row…');
  assert.deepEqual(a.wants.map((w) => w.resource), [d.resources.find((r) => r.object === 'Shop.dbo.Orders')!.id], '…and wanted the Orders row 71 held');
  assert.equal(d.pattern, 'opposite-order');
  assert.equal(d.title, 'UPDATE Stock ↔ UPDATE Orders');

  const r = DL.parseDeadlock(RTU, TZ)!;
  assert.equal(r.pattern, 'read-then-update', 'both held a shared lock and asked to convert it');
  assert.deepEqual([r.processes[0].isolation, r.title], ['repeatable read', 'UPDATE Stock ↔ UPDATE Stock']);
  assert.match(DL.PATTERN_HELP[r.pattern].fix, /UPDLOCK/);

  // The other shapes, from the resources and isolation.
  const p = (over: Partial<DL.DlProcess>): DL.DlProcess => ({ id: 'x', session: 1, victim: false, statement: null, name: null, waitMode: 'X', waitResource: null, waitMs: 1, isolation: 'read committed', database: null, login: null, host: null, program: null, pid: null, transactions: 1, batchStart: null, holds: [{ resource: 'a', mode: 'X' }], wants: [{ resource: 'b', mode: 'X', convert: false }], ...over });
  const res = (kind: string): DL.DlResource => ({ id: kind, kind, object: null, index: null, mode: null, label: kind });
  assert.equal(DL.patternOf([p({}), p({ isolation: 'serializable' })], [res('key')]), 'serializable');
  assert.equal(DL.patternOf([p({}), p({})], [res('page'), res('key')]), 'scan');
  assert.equal(DL.patternOf([p({})], [res('exchangeEvent')]), 'parallelism');
  assert.equal(DL.parseDeadlock('<event><data/></event>', 0), null, 'not a deadlock report');
  assert.equal(DL.parseXml('<a x="1 &amp; 2"><b>t&lt;</b><![CDATA[<raw>]]></a>').children[0].attrs.x, '1 & 2');
});

test('kept once, grouped by the same statements, explained, the raw report for SSMS', () => {
  const db = new Db(':memory:');
  MS.saveTarget(db, MS.toTarget({ name: 'sql', host: 'h', user: 'u' }));
  const again = OPP.replace('2026-12-06T10:15:42.317Z', '2026-12-06T10:25:00.000Z');
  assert.equal(DL.recordDeadlocks(db, 'sql', [{ event_xml: OPP, tz_offset_min: TZ }, { event_xml: RTU, tz_offset_min: TZ }, { event_xml: again, tz_offset_min: TZ }]), 3);
  assert.equal(DL.recordDeadlocks(db, 'sql', [{ event_xml: OPP, tz_offset_min: TZ }]), 0, 'read again: skipped');
  const v = DL.deadlocks(db, { from: Date.parse('2026-12-06T10:00:00Z'), to: Date.parse('2026-12-06T11:00:00Z') });
  assert.equal(v.total, 3);
  assert.deepEqual(v.groups.map((g) => [g.title, g.count, g.pattern]), [['UPDATE Stock ↔ UPDATE Orders', 2, 'opposite-order'], ['UPDATE Stock ↔ UPDATE Stock', 1, 'read-then-update']]);
  assert.deepEqual(v.groups[0].objects.sort(), ['Orders', 'Stock']);
  assert.equal(v.groups[0].victimStatement, 'UPDATE dbo.Stock SET qty = qty - ? WHERE sku = ?');
  const d = DL.deadlock(db, v.groups[0].lastId)!;
  assert.equal(d.others.length, 1, 'the other time it happened');
  assert.match(d.help.fix, /same order/);
  assert.equal(d.here, 'Here: session 63 locked Stock, then wanted Orders; session 71 locked Orders, then wanted Stock.');
  assert.match(DL.deadlockXml(db, d.id)!, /^<deadlock>[\s\S]*<\/deadlock>$/, 'just the <deadlock> element: an .xdl file');
  DL.recordDeadlocks(db, 'sql', [{ event_xml: OPP.replace('2026-12-06T10:15:42.317Z', new Date(Date.now() - 30 * 86400e3).toISOString()), tz_offset_min: TZ }]);
  const before = db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_deadlocks')!.n;
  retention(db, 7);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_deadlocks')!.n, before - 1, 'one older than the retention window goes');
  MS.recordBlocking(db, MS.target(db, 'sql')!, Date.now(), []);
  DL.recordDeadlocks(db, 'sql', [{ event_xml: OPP, tz_offset_min: TZ }]);
  MS.deleteTarget(db, 'sql');
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_deadlocks')!.n, 0, 'and with the server');
});

test('reading: after the last file and offset, again from the start when that file rolled away, the ring buffer where files are not readable', async () => {
  const db = new Db(':memory:');
  MS.saveTarget(db, MS.toTarget({ name: 'sql', host: 'h', user: 'u' }));
  const withDb = <T>(fn: (d: Db) => T) => fn(db);
  const sent: string[] = [];
  let mode: 'ok' | 'rolled' | 'nofiles' = 'ok';
  const src: DmvSource = {
    close() {},
    async query(sql) {
      sent.push(sql);
      if (sql.includes('ring_buffer')) return [{ event_xml: RTU, tz_offset_min: TZ, file_name: null, file_offset: null }];
      if (mode === 'nofiles') throw new Error('The file "system_health*.xel" could not be found');
      if (mode === 'rolled' && !sql.includes('NULL, NULL)')) throw new Error("The file 'C:\\log\\system_health_0_1.xel' could not be found");
      return [{ event_xml: OPP, tz_offset_min: TZ, file_name: "C:\\log\\system_health_0_1'x.xel", file_offset: '38400' }];
    },
  };
  let r = await readDeadlocks(src, withDb, 'sql', false);
  assert.deepEqual(r, { added: 1, source: 'file' });
  assert.match(sent[0], /read_file\(N'system_health\*\.xel', NULL, NULL, NULL\)/, 'everything the first time');
  assert.deepEqual(DL.cursorOf(db, 'sql'), { file: "C:\\log\\system_health_0_1'x.xel", offset: 38400 });
  r = await readDeadlocks(src, withDb, 'sql', false);
  assert.match(sent[1], /NULL, N'C:\\log\\system_health_0_1''x\.xel', 38400\)/, 'then after where it got to (the name quoted)');
  assert.equal(r.added, 0, 'the report at that offset again: skipped');
  mode = 'rolled';
  r = await readDeadlocks(src, withDb, 'sql', false);
  assert.equal(r.source, 'file');
  assert.match(sent.at(-1)!, /NULL, NULL\)/, 'that file is gone: from the start');
  mode = 'nofiles';
  r = await readDeadlocks(src, withDb, 'sql', false);
  assert.deepEqual(r, { added: 1, source: 'ring' }, 'no event files (Managed Instance): the ring buffer');
  const failing: DmvSource = { close() {}, query: async () => { throw new Error('VIEW SERVER STATE permission was denied'); } };
  await assert.rejects(readDeadlocks(failing, withDb, 'sql', false), /permission was denied/);
});

test('each side leads to its request; the victim\'s request page links back; API and MCP', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const t63 = Date.parse('2026-12-06T10:15:39.397Z'), t71 = Date.parse('2026-12-06T10:15:39.417Z');
  const span = (id: string, name: string, ts: number, spid: number, statement: string, failed: boolean) => ({
    traceId: id.repeat(32).slice(0, 32), spanId: id.repeat(16).slice(0, 16), parentSpanId: null, kind: 'http', name, method: 'POST', route: name.split(' ')[1], path: name.split(' ')[1],
    status: failed ? 500 : 200, ts: ts - 10, duration: 3000, userId: null, failed, errorClass: failed ? 'RequestError' : null, fingerprint: null, errorMessage: failed ? 'Transaction (Process ID 63) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.' : null,
    queue: null, queueWait: null, attempt: null, sampled: true,
    spans: [{ id: id.repeat(16).slice(0, 16), parentId: null, name, kind: 'request', start: 0, duration: 3000, self: 5 },
      { id: `${id}1`.padEnd(16, '0'), parentId: id.repeat(16).slice(0, 16), name: 'UPDATE', kind: 'db', start: 10, duration: 2950, self: 2950, attrs: { system: 'mssql', statement, spid } }],
  });
  const ingest = (instance: string, traces: Json[]) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.22.2' }, service: { id: 'shop-api', version: '2.1.0', instance }, traces, errors: [], logs: [], runtime: [], metrics: [] } });
  assert.equal((await ingest('web-1:4242', [span('a', 'POST /checkout', t63, 63, 'UPDATE dbo.Stock SET qty = qty - ? WHERE sku = ?', true)])).statusCode, 200);
  await ingest('web-2:5151', [span('b', 'POST /orders/ship', t71, 71, 'UPDATE dbo.Orders SET status = ? WHERE id = ?', false)]);
  MS.saveTarget(srv.db, MS.toTarget({ name: 'sql', host: 'h', user: 'u' }));
  DL.recordDeadlocks(srv.db, 'sql', [{ event_xml: OPP, tz_offset_min: TZ }]);
  const api = (url: string) => srv.app.inject({ url }).then((x) => x);
  const list = (await api(`/api/sqlserver/deadlocks?from=${t63 - 60000}&to=${t63 + 60000}`)).json();
  assert.equal(list.groups.length, 1);
  const d = (await api(`/api/sqlserver/deadlocks/${list.groups[0].lastId}`)).json();
  assert.deepEqual(d.processes.map((p: Json) => [p.session, p.victim, p.link?.execution?.operation]), [[63, true, 'POST /checkout'], [71, false, 'POST /orders/ship']]);
  const x = await api(`/api/sqlserver/deadlocks/${d.id}/xdl`);
  assert.match(x.headers['content-disposition'] as string, /deadlock-\d+\.xdl/);
  assert.match(x.body, /^<deadlock>/);
  const checkout = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'POST /checkout'")!.id;
  assert.deepEqual((await api(`/api/executions/${checkout}/deadlocks`)).json().map((r: Json) => [r.victim, r.session]), [[true, 63]]);
  assert.equal((await api(`/api/sqlserver/summary?server=sql&from=${t63 - 60000}&to=${t63 + 60000}`)).json().deadlocks, 1);
  assert.equal((await api('/api/sqlserver/deadlocks/999')).statusCode, 404);
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = async (args: Json) => JSON.parse((await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sqlserver_deadlocks', arguments: args } } })).json().result.content[0].text);
  const one = await mcp({ deadlockId: d.id });
  assert.deepEqual(one.processes.map((p: Json) => p.request?.operation), ['POST /checkout', 'POST /orders/ship']);
  await srv.app.close();
});
