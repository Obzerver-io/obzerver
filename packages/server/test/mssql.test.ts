// 0.22.0. The SQL Server collector: connection settings, blocking chains and their history, wait stats as deltas,
// sessions tied to the apps' requests by session ID (SPID), the API and the tedious connection. There is no SQL Server
// here, so everything runs on recorded DMV responses (test/fixtures/mssql); scripts/mssql-check.ts runs the same
// queries against a real one in Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from '../dist/server.js';
import { Db, retention } from '../dist/db.js';
import * as MS from '../dist/mssql.js';
import { Collector, tediousConnect, testConnection, explainError, warningsOf, type DmvSource, type Connect } from '../dist/mssqlcollector.js';

type Json = Record<string, any>;
const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string): Json[] => JSON.parse(fs.readFileSync(path.join(here, 'fixtures/mssql', `${name}.json`), 'utf8'));

/** A connection that answers each DMV query from the recordings, in order (the last one repeats). */
function recorded(answers: Partial<Record<'info' | 'uptime' | 'blocking' | 'waits', string[]>>, log: string[] = []): Connect {
  const queues = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, [...v!]])) as Record<string, string[]>;
  const next = (k: string) => { const q = queues[k] ?? []; const name = q.length > 1 ? q.shift()! : q[0]; if (!name) throw new Error(`no recording for ${k}`); return fx(name); };
  return async () => ({
    query: async (sql: string) => {
      log.push(sql === MS.SESSION_SETUP ? 'setup' : sql === MS.SQL_INFO ? 'info' : sql === MS.SQL_UPTIME ? 'uptime' : sql === MS.SQL_BLOCKING ? 'blocking' : sql === MS.SQL_WAITS ? 'waits' : 'other');
      if (sql === MS.SESSION_SETUP) return [];
      if (sql === MS.SQL_INFO) return next('info');
      if (sql === MS.SQL_UPTIME) return next('uptime');
      if (sql === MS.SQL_BLOCKING) return next('blocking');
      if (sql === MS.SQL_WAITS) return next('waits');
      throw new Error('unexpected query');
    },
    close: () => { log.push('close'); },
  } satisfies DmvSource);
}

const target = (over: Partial<MS.MssqlTarget> = {}): MS.MssqlTarget => MS.toTarget({ name: 'sql-prod-1', host: 'sql.local', user: 'obzerver', password: 'pw', ...over });
const fresh = () => { const db = new Db(':memory:'); MS.saveTarget(db, target()); return db; };

test('connection strings: mssql:// URLs and the ADO.NET form', () => {
  const u = MS.parseConnection('mssql://obzerver:p%40ss@db.internal:14330/Shop?encrypt=true&trustServerCertificate=true&name=Prod%20SQL&interval=10');
  assert.deepEqual([u.host, u.port, u.user, u.password, u.database, u.encrypt, u.trustServerCertificate, u.name, u.intervalS], ['db.internal', 14330, 'obzerver', 'p@ss', 'Shop', true, true, 'Prod SQL', 10]);
  const a = MS.parseConnection('Server=tcp:db.internal,1444;Initial Catalog=Shop;User ID=obzerver;Password=x;y;Encrypt=False;TrustServerCertificate=True');
  assert.deepEqual([a.host, a.port, a.database, a.user, a.encrypt, a.trustServerCertificate], ['db.internal', 1444, 'Shop', 'obzerver', false, true]);
  assert.equal(MS.parseConnection('Data Source=sql01\\PROD;User Id=o;Password=p').host, 'sql01', 'a named instance: its host');
  assert.throws(() => MS.parseConnection('Database=Shop;User Id=o'), /no Server/);
  assert.throws(() => MS.toTarget({ host: 'x' }), /login is required/);

  const t = target();
  assert.deepEqual([t.id, t.port, t.encrypt, t.trustServerCertificate, t.intervalS, t.waitsS, t.minWaitMs, t.enabled], ['sql-prod-1', 1433, true, false, 15, 60, 1000, true]);
  assert.equal(MS.toTarget({ host: 'h', user: 'u', intervalS: 0 }).intervalS, 2, 'polling no faster than every 2 s');
  // Editing keeps the stored password when none is given (the dashboard never sees it).
  assert.equal(MS.toTarget({ host: 'h2', password: '' }, t).password, 'pw');
  assert.equal(MS.toTarget({ host: 'h2' }, t).id, 'sql-prod-1', 'the id stays when the name changes');

  const env = MS.targetsFromEnv('mssql://a:b@one/x?name=One | Server=two;User Id=u;Password=p;Database=y\nmssql://c:d@three');
  assert.deepEqual(env.map((x) => [x.id, x.host, x.source]), [['one', 'one', 'env'], ['two-y', 'two', 'env'], ['three', 'three', 'env']]);
});

test('server info: what the server is, and whether this login can collect (and only read)', () => {
  const now = Date.now();
  const ro = MS.parseInfo(fx('info-readonly')[0], fx('uptime')[0], now);
  assert.deepEqual([MS.productName(ro.version), ro.canViewState, ro.sysadmin, ro.writeAccess, ro.cpus], ['SQL Server 2022', true, false, [], 8]);
  assert.ok(Math.abs(ro.startedAt! - (now - 864000000)) < 5, 'started 10 days ago');
  assert.equal(MS.infoProblem(ro), null);
  assert.deepEqual(warningsOf(ro), []);

  const sa = MS.parseInfo(fx('info-sysadmin')[0], null, now);
  assert.equal(MS.infoProblem(sa), null, 'a sysadmin can collect…');
  assert.match(warningsOf(sa)[0], /can change data \(sysadmin, db_owner\)/, '…but is told a read-only login is safer');
  assert.equal(MS.productName(sa.version), 'SQL Server 2019');

  assert.match(MS.infoProblem(MS.parseInfo(fx('info-noperm')[0], null, now))!, /app_reader can't read the server's DMVs\. Grant it VIEW SERVER STATE/);
  assert.match(MS.infoProblem(MS.parseInfo(fx('info-azuresqldb')[0], null, now))!, /Azure SQL Database/);
});

test('blocking: chains under each head blocker, statements without their values', () => {
  const now = Date.now();
  const sessions = MS.parseSessions(fx('blocking-1'), now);
  assert.equal(sessions.length, 6);
  const head = sessions.find((s) => s.session === 57)!;
  assert.deepEqual([head.idle, head.openTran, head.status, head.reqStart, head.statement], [true, 1, 'sleeping', null, 'UPDATE dbo.Stock SET reserved = reserved + ? WHERE sku = ?'],
    'an idle session holding a transaction: its last batch, its parameter list left out');
  assert.equal(head.lastStart, now - 16500);
  const s80 = sessions.find((s) => s.session === 80)!;
  assert.equal(s80.statement, 'SELECT sku, qty, reserved FROM dbo.Stock WHERE sku IN (?)', 'literal values taken out');
  assert.equal(s80.reqStart, now - 900);
  assert.equal(sessions.find((s) => s.session === 63)!.name, 'UPDATE Stock');

  const chains = MS.buildChains(sessions);
  assert.equal(chains.length, 2);
  const [shop, reports] = chains;
  assert.deepEqual([shop.head.session, shop.blocked, shop.maxWaitMs, shop.waitTypes, shop.cycle], [57, 3, 4200, { LCK_M_U: 2, LCK_M_S: 1 }, false]);
  assert.deepEqual(shop.head.children.map((c) => c.session), [63, 80], 'longest wait first');
  assert.deepEqual(shop.head.children[0].children.map((c) => c.session), [71], '71 waits on 63, which waits on 57');
  assert.deepEqual([reports.head.session, reports.blocked, reports.maxWaitMs], [90, 1, 300]);

  // A circle (before the deadlock monitor ends it) doesn't loop forever: it starts at its lowest session.
  const circle = MS.buildChains(MS.parseSessions([
    { session_id: 5, blocked_by: 6, wait_type: 'LCK_M_X', wait_ms: 900, idle: 0, running_ms: '1000' },
    { session_id: 6, blocked_by: 5, wait_type: 'LCK_M_X', wait_ms: 800, idle: 0, running_ms: '1000' },
  ], now));
  assert.deepEqual(circle.map((c) => [c.head.session, c.blocked, c.cycle]), [[5, 1, true]]);
  assert.equal(MS.stripParamList('(@a int,@b nvarchar(max),@c decimal(10, 2) output)SELECT 1'), 'SELECT 1');
  assert.equal(MS.shapeStatement('(@p0 int)SET IMPLICIT_TRANSACTIONS OFF; SET NOCOUNT ON; INSERT INTO [dbo].[Exports] ([ReportId]) VALUES (@p0);').statement, 'INSERT INTO [dbo].[Exports] ([ReportId]) VALUES (?)', 'EF Core\'s session options left out');
});

test('blocking history: an episode per head blocker, its victims merged across polls, ended when it is gone', () => {
  const db = fresh();
  const t = MS.target(db, 'sql-prod-1')!;
  const t0 = Date.now() - 120000;
  MS.recordBlocking(db, t, t0, MS.parseSessions(fx('blocking-1'), t0));
  MS.recordBlocking(db, t, t0 + 15000, MS.parseSessions(fx('blocking-2'), t0 + 15000));
  let eps = MS.blocking(db, { from: t0 - 1000, to: t0 + 20000, now: t0 + 16000 });
  assert.equal(eps.length, 1, "reports-api's 300 ms wait stays under the 1 s threshold: live only");
  const e = eps[0];
  assert.deepEqual([e.head.session, e.ongoing, e.polls, e.blockedMax, e.victims, e.waitMaxMs], [57, true, 2, 4, 4, 19200]);
  assert.deepEqual(e.waitTypes, { LCK_M_U: 4, LCK_M_S: 2, LCK_M_IX: 1 }, 'counted per poll');
  assert.equal(e.waitTotalMs, 19200 + 17050 + 15880 + 4990, 'each victim\'s longest wait');
  assert.equal(e.head.idle, true);
  assert.equal(e.head.statement, 'UPDATE dbo.Stock SET reserved = reserved + ? WHERE sku = ?');

  MS.recordBlocking(db, t, t0 + 30000, MS.parseSessions(fx('blocking-3'), t0 + 30000));
  eps = MS.blocking(db, { from: t0 - 1000, to: t0 + 40000, now: t0 + 31000 });
  assert.deepEqual([eps[0].ongoing, eps[0].end, eps[0].firstPoll], [false, t0 + 30000, t0], 'over by the third poll');
  assert.deepEqual([eps[0].start, eps[0].durationMs], [t0 - 4300, 15000 + 4300], 'it began when the first held-up request started');
  const lv = MS.live(db, { now: t0 + 31000 });
  assert.deepEqual([lv.chains.length, lv.blockedNow, lv.ts], [0, 0, t0 + 30000], 'nobody blocked now');

  // The same session blocking again later is a new episode; a gap of several polls also starts a new one.
  MS.recordBlocking(db, t, t0 + 45000, MS.parseSessions(fx('blocking-2'), t0 + 45000));
  MS.recordBlocking(db, t, t0 + 200000, MS.parseSessions(fx('blocking-2'), t0 + 200000));
  const all = MS.blocking(db, { from: t0 - 1000, to: t0 + 300000, now: t0 + 200500 });
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((x) => x.ongoing), [true, false, false]);
  assert.equal(all[1].end, t0 + 45000 + 15000, 'ended one interval after its last sighting');

  const detail = MS.blockingEpisode(db, e.id, t0 + 31000)!;
  assert.deepEqual(detail.victimList.map((v) => [v.session, v.blockedBy, v.waitType]), [[63, 57, 'LCK_M_U'], [71, 63, 'LCK_M_U'], [80, 57, 'LCK_M_S'], [85, 57, 'LCK_M_IX']]);
  assert.equal(detail.peak!.blocked, 4, 'the chain at its worst');
  assert.equal(MS.blockingEpisode(db, 9999), null);
});

test('sessions lead to the requests that sent them (SPID, start time, app instance)', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const t0 = Date.now() - 30000;
  const ingest = (instance: string, traces: Json[]) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.22.2' }, service: { id: 'shop-api', version: '2.1.0', instance }, traces, errors: [], logs: [], runtime: [], metrics: [],
  } });
  const trace = (id: string, name: string, ts: number, spans: Json[]) => ({
    traceId: id.repeat(32).slice(0, 32), spanId: id.repeat(16).slice(0, 16), parentSpanId: null, kind: 'http', name, method: name.split(' ')[0], route: name.split(' ')[1], path: name.split(' ')[1],
    status: 200, ts, duration: 20000, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true,
    spans: [{ id: id.repeat(16).slice(0, 16), parentId: null, name, kind: 'request', start: 0, duration: 20000, self: 5 },
      ...spans.map((s, i) => ({ id: `${id}${i}`.padEnd(16, '0'), parentId: id.repeat(16).slice(0, 16), kind: 'db', self: s.duration, ...s }))],
  });
  const upd = 'UPDATE dbo.Stock SET qty = qty - ? WHERE sku = ?';
  // The head's last request (it left its transaction open), the blocked one, and an older request on the same pooled session.
  let r = await ingest('web-1:4242', [
    trace('a', 'POST /cart/hold', t0 - 16500 - 5, [{ name: 'UPDATE Stock', start: 5, duration: 110, attrs: { system: 'mssql', statement: 'UPDATE dbo.Stock SET reserved = reserved + ? WHERE sku = ?', spid: 57 } }]),
    trace('b', 'POST /checkout', t0 - 4300 - 40, [{ name: 'UPDATE Stock', start: 40, duration: 19400, attrs: { system: 'mssql', statement: upd, spid: 63 } }]),
    trace('c', 'GET /stock', t0 - 60000, [{ name: 'UPDATE Stock', start: 2, duration: 3, attrs: { system: 'mssql', statement: upd, spid: 63 } }]),
    // A spid that isn't a session ID is dropped.
    trace('d', 'GET /bad', t0 - 1000, [{ name: 'SELECT x', start: 1, duration: 1, attrs: { system: 'mssql', statement: 'SELECT x', spid: 'nope' } }]),
  ]);
  assert.equal(r.statusCode, 200, r.body);
  r = await ingest('web-2:5151', []);
  assert.equal(srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM spans WHERE session_id IS NOT NULL')!.n, 3);

  MS.saveTarget(srv.db, target());
  const t = MS.target(srv.db, 'sql-prod-1')!;
  MS.recordBlocking(srv.db, t, t0, MS.parseSessions(fx('blocking-1'), t0));
  const lv = MS.live(srv.db, { now: t0 + 1000 });
  const head = lv.chains[0].head;
  assert.equal(head.link!.execution!.operation, 'POST /cart/hold', 'the idle head: the request that left its transaction open');
  assert.equal(head.link!.sameStatement, true);
  const s63 = head.children[0];
  assert.equal(s63.link!.execution!.operation, 'POST /checkout', 'the blocked query: its own request, not the older one on the same session');
  assert.equal(s63.link!.instance, 'web-1:4242');
  const s71 = s63.children[0];
  assert.deepEqual([s71.link!.service, s71.link!.instance, s71.link!.execution], ['shop-api', 'web-2:5151', null], 'no span yet: the app instance, from host and pid');
  assert.match(s71.link!.note!, /once the query finishes/);
  assert.equal(lv.chains[1].head.link, null, 'reports-api isn\'t sending to this project: nothing to link');

  // Over HTTP: the live view, the episode with its victims linked, and the request's page linking back.
  const api = (url: string) => srv.app.inject({ url }).then((x) => x.json());
  const live = await api('/api/sqlserver/live');
  assert.equal(live.chains[0].head.children[0].link.execution.operation, 'POST /checkout');
  const eps = await api(`/api/sqlserver/blocking?from=${t0 - 60000}&to=${t0 + 60000}`);
  const ep = await api(`/api/sqlserver/blocking/${eps[0].id}`);
  assert.equal(ep.head.link.execution.operation, 'POST /cart/hold');
  assert.equal(ep.victimList.find((v: Json) => v.session === 63).link.execution.operation, 'POST /checkout');
  const checkout = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'POST /checkout'")!.id;
  assert.deepEqual((await api(`/api/executions/${checkout}/sqlserver`)).map((x: Json) => [x.role, x.session, x.waitType]), [['blocked', 63, 'LCK_M_U']]);
  const hold = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'POST /cart/hold'")!.id;
  assert.deepEqual((await api(`/api/executions/${hold}/sqlserver`)).map((x: Json) => x.role), ['blocker']);

  // Over MCP (and so for Ask Obzeri): the chain now and the episode, each session with its request.
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = async (name: string, args: Json) => JSON.parse((await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result.content[0].text);
  const out = await mcp('sqlserver_blocking', { minutes: 10 });
  assert.equal(out.episodes.length, 1);
  assert.deepEqual([out.episodes[0].head.session, out.episodes[0].head.idle, out.episodes[0].head.request.operation], [57, true, 'POST /cart/hold']);
  const one = await mcp('sqlserver_blocking', { episodeId: out.episodes[0].episodeId });
  assert.equal(one.held.find((h: Json) => h.session === 63).request.operation, 'POST /checkout');
  assert.ok(Array.isArray((await mcp('sqlserver_waits', {})).categories));
  await srv.app.close();
});

test('wait stats: deltas between samples, idle waits left out, a cleared counter starts over', () => {
  const t0 = Date.now() - 600000;
  const first = MS.waitDeltas(null, MS.parseWaits(fx('waits-1')), t0, t0 - 864000000);
  assert.equal(first.deltas, null, 'the first sample is only the base');
  const d = MS.waitDeltas(first.base, MS.parseWaits(fx('waits-2')), t0 + 60000, t0 - 864000000);
  assert.equal(d.intervalMs, 60000);
  const by = Object.fromEntries(d.deltas!.map((x) => [x.type, x]));
  assert.deepEqual(Object.keys(by).sort(), ['LCK_M_IX', 'LCK_M_S', 'LCK_M_U', 'PAGEIOLATCH_SH', 'SOS_SCHEDULER_YIELD', 'WRITELOG'],
    'unchanged types, and idle ones (LAZYWRITER_SLEEP, SLEEP_TASK, CXCONSUMER), left out');
  assert.deepEqual([by.LCK_M_U.waitMs, by.LCK_M_U.tasks, by.SOS_SCHEDULER_YIELD.signalMs], [48000, 4, 2900]);

  const cleared = MS.waitDeltas(d.base, MS.parseWaits(fx('waits-cleared')), t0 + 120000, t0 - 864000000);
  assert.deepEqual([cleared.reset, cleared.deltas], [true, null], 'DBCC SQLPERF(…, CLEAR): counters went down');
  const restarted = MS.waitDeltas(d.base, MS.parseWaits(fx('waits-2')), t0 + 120000, t0 + 100000);
  assert.equal(restarted.reset, true, 'a restart: the server\'s start time moved');

  assert.deepEqual(['LCK_M_SCH_M', 'PAGEIOLATCH_EX', 'WRITELOG', 'SOS_SCHEDULER_YIELD', 'THREADPOOL', 'RESOURCE_SEMAPHORE', 'PAGELATCH_UP', 'ASYNC_NETWORK_IO', 'CXPACKET', 'OLEDB'].map(MS.waitCategory),
    ['lock', 'io', 'io', 'cpu', 'cpu', 'memory', 'latch', 'network', 'parallelism', 'other']);

  const db = fresh();
  MS.recordWaits(db, 'sql-prod-1', t0 + 60000, d.intervalMs, d.deltas!);
  // A quiet sample (nothing waited) still counts as collected time.
  MS.recordWaits(db, 'sql-prod-1', t0 + 120000, 60000, []);
  const v = MS.waits(db, { from: t0, to: t0 + 600000 });
  assert.equal(v.bucketMs, 60000, 'one-minute buckets for ten minutes');
  assert.equal(v.totalWaitMs, 48000 + 16000 + 5000 + 2400 + 6000 + 3000);
  assert.equal(v.coveredMs, 120000);
  assert.equal(v.types[0].type, 'LCK_M_U');
  assert.equal(v.types[0].help, 'waiting to update a row another session holds a lock on');
  const cat = Object.fromEntries(v.categories.map((c) => [c.category, c.waitMs]));
  // Resource time to its category, signal time (waiting for a CPU) to CPU.
  assert.equal(cat.lock, (48000 - 10) + (16000 - 2) + 5000);
  assert.equal(cat.cpu, 3000 + 10 + 2 + 30 + 200);
  assert.equal(cat.io, (2400 - 30) + (6000 - 200));
  const covered = v.series.filter((p) => p.lock != null);
  assert.equal(covered.length, 2, 'buckets without a sample are gaps, not zeros');
  assert.ok(covered[0].lock! > 1, 'over a task waiting on locks, on average, in that minute');
  assert.equal(covered[1].lock, 0, 'a quiet minute is zero');
  assert.equal(v.categories[0].prevWaitMs, null, 'nothing collected before: no comparison');
});

test('the collector: polls on recorded DMV responses, reports problems, backs off', async () => {
  const db = fresh();
  const t = { ...MS.target(db, 'sql-prod-1')!, intervalS: 15, waitsS: 60 };
  let now = Date.now() - 100000;
  const log: string[] = [];
  const c = new Collector(t, (fn) => fn(db), recorded({ info: ['info-readonly'], uptime: ['uptime', 'uptime', 'uptime-60s'], blocking: ['blocking-1', 'blocking-2', 'blocking-3'], waits: ['waits-1', 'waits-2'] }, log), () => {}, () => now);
  await c.pollBlocking();
  assert.deepEqual(log, ['setup', 'info', 'uptime', 'blocking'], 'signs in once: session settings, what the server is, then the DMVs');
  await c.pollWaits();
  now += 15000; await c.pollBlocking();
  now += 45000; await c.pollWaits();
  now += 15000; await c.pollBlocking();
  const v = MS.servers(db, now)[0];
  assert.deepEqual([v.state, v.status!.ok, v.status!.info!.login, v.product, v.hasPassword], ['ok', true, 'obzerver', 'SQL Server 2022', true]);
  assert.equal('password' in v, false, 'the password never leaves the server');
  assert.equal(MS.blocking(db, { from: now - 100000, to: now, now }).length, 1);
  assert.ok(MS.waits(db, { from: now - 100000, to: now }).totalWaitMs > 0);
  c.stop();

  // A login without VIEW SERVER STATE: an error that says what to grant, and no DMV queries.
  const db2 = fresh();
  const log2: string[] = [];
  const c2 = new Collector(MS.target(db2, 'sql-prod-1')!, (fn) => fn(db2), recorded({ info: ['info-noperm'] }, log2), () => {}, () => now);
  await c2.pollBlocking();
  const st = MS.servers(db2, now)[0];
  assert.equal(st.state, 'error');
  assert.match(st.status!.error!, /Grant it VIEW SERVER STATE/);
  assert.deepEqual(log2, ['setup', 'info', 'close']);
  // Backing off: the next poll right after doesn't connect again.
  await c2.pollBlocking();
  assert.deepEqual(log2, ['setup', 'info', 'close']);
  now += 31000;
  await c2.pollBlocking();
  assert.equal(log2.filter((x) => x === 'info').length, 2, 'after the back-off it tries again');
  c2.stop();

  // Unreachable, untrusted certificate, wrong password: the reason in words.
  const unreachable: Connect = async () => { throw Object.assign(new Error('Failed to connect to sql.local:1433 in 15000ms'), { code: 'ETIMEOUT' }); };
  const res = await testConnection(target(), unreachable);
  assert.equal(res.ok, false);
  assert.match(res.error!, /Check that sql\.local:1433 is reachable/);
  assert.match(explainError(new Error('Failed to connect to x:1433 - self-signed certificate in certificate chain'), target()), /Trust server certificate/);
  assert.match(explainError(new Error("Login failed for user 'obzerver'."), target()), /mixed mode/);
  const ok = await testConnection(target(), recorded({ info: ['info-sysadmin'], uptime: ['uptime'], blocking: ['blocking-3'] }));
  assert.deepEqual([ok.ok, ok.product, ok.warnings.length], [true, 'SQL Server 2019', 1]);
});

test('tedious: batches run one at a time on the connection, rows come back by column name', async () => {
  const require = createRequire(import.meta.url);
  const tedious = require('tedious') as { Connection: { prototype: Record<string, any> } };
  const C = tedious.Connection.prototype;
  const saved = { connect: C.connect, makeRequest: C.makeRequest, close: C.close };
  const seen: Array<{ sql: string; config: Json }> = [];
  let inFlight = 0, maxInFlight = 0;
  C.connect = function (this: any, cb: (e?: unknown) => void) { this.state = this.STATE.LOGGED_IN; setImmediate(() => cb()); };
  C.makeRequest = function (this: any, req: any) {
    const sql = String(req.sqlTextOrProcedure);
    seen.push({ sql, config: { server: this.config.server, port: this.config.options.port, appName: this.config.options.appName, encrypt: this.config.options.encrypt, trust: this.config.options.trustServerCertificate } });
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    const rows = sql === MS.SQL_BLOCKING ? fx('blocking-1') : sql === MS.SQL_UPTIME ? fx('uptime') : [];
    setTimeout(() => {
      for (const r of rows) req.emit('row', Object.entries(r).map(([colName, value]) => ({ value, metadata: { colName } })));
      inFlight--;
      req.callback(sql.includes('Nope') ? new Error("Invalid object name 'Nope'.") : null, rows.length);
    }, 5);
  };
  C.close = function (this: any) { setImmediate(() => this.emit('end')); };
  try {
    const src = await tediousConnect(target({ host: 'sql.local', port: 14330, trustServerCertificate: true }));
    const [a, b, bad] = await Promise.allSettled([src.query(MS.SQL_BLOCKING), src.query(MS.SQL_UPTIME), src.query('SELECT * FROM Nope')]);
    assert.equal(maxInFlight, 1, 'one request at a time');
    assert.equal(a.status === 'fulfilled' && a.value.length, 6);
    assert.deepEqual(b.status === 'fulfilled' && b.value[0], { cpus: 8, uptime_ms: '864000000' });
    assert.equal(bad.status, 'rejected');
    assert.equal((await src.query(MS.SQL_UPTIME)).length, 1, 'a failed batch doesn\'t stop the next');
    assert.deepEqual(seen[0].config, { server: 'sql.local', port: 14330, appName: 'Obzerver collector', encrypt: true, trust: true });
    src.close();
    await new Promise((r) => setImmediate(r));
    assert.equal(src.broken, true, 'closed: the next poll connects again');
  } finally {
    Object.assign(C, saved);
  }
});

test('API: servers added in the dashboard and from OBZERVER_MSSQL, collected from, removed', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0,
    mssql: 'mssql://obzerver:envpw@sql-env:1433/master?name=Env%20SQL&trustServerCertificate=true',
    mssqlConnect: recorded({ info: ['info-readonly'], uptime: ['uptime'], blocking: ['blocking-1'], waits: ['waits-1'] }) });
  const call = (method: string, url: string, payload?: Json) => srv.app.inject({ method: method as 'GET', url, payload });
  let list = (await call('GET', '/api/sqlserver/servers')).json() as Json[];
  assert.deepEqual(list.map((s) => [s.id, s.source, s.host, s.trustServerCertificate, s.hasPassword]), [['env-sql', 'env', 'sql-env', true, true]]);
  assert.equal((await call('PUT', '/api/sqlserver/servers/env-sql', { host: 'x' })).statusCode, 400, 'set by the environment');

  const test = (await call('POST', '/api/sqlserver/test', { connectionString: 'Server=sql.local;User Id=obzerver;Password=pw' })).json();
  assert.deepEqual([test.ok, test.product, test.info.login], [true, 'SQL Server 2022', 'obzerver']);
  let r = await call('POST', '/api/sqlserver/servers', { name: 'Prod SQL', host: 'sql.local', user: 'obzerver', password: 'pw', source: 'env', demo: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().id, r.json().source, r.json().demo], ['prod-sql', 'ui', false], 'where a server came from is not up to the client');
  assert.equal((await call('POST', '/api/sqlserver/servers', { name: 'Prod SQL', host: 'b', user: 'u' })).statusCode, 409);
  assert.equal((await call('POST', '/api/sqlserver/servers', { name: 'No host', user: 'u' })).statusCode, 400);
  assert.equal(srv.sqlserver.size, 2, 'both servers are collected from');
  // The first poll runs right away.
  for (let i = 0; i < 50 && !(srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_blocking')!.n >= 2); i++) await new Promise((x) => setTimeout(x, 20));
  list = (await call('GET', '/api/sqlserver/servers')).json();
  assert.deepEqual(list.map((s) => [s.id, s.state]), [['env-sql', 'ok'], ['prod-sql', 'ok']]);

  const live = (await call('GET', '/api/sqlserver/live?server=prod-sql')).json();
  assert.deepEqual([live.server, live.blockedNow, live.maxWaitMs, live.stale], ['prod-sql', 4, 4200, false]);
  const sum = (await call('GET', '/api/sqlserver/summary?server=prod-sql&range=3600000')).json();
  assert.deepEqual([sum.blockedNow, sum.episodes], [4, 1]);
  assert.equal((await call('GET', '/api/sqlserver/blocking?server=prod-sql&range=3600000')).json().length, 1);
  assert.ok(Array.isArray((await call('GET', '/api/sqlserver/waits?server=prod-sql&range=3600000')).json().series));

  // Editing: the password stays unless a new one is given; pausing stops the collector.
  r = await call('PUT', '/api/sqlserver/servers/prod-sql', { host: 'sql2.local', password: '', enabled: false });
  assert.deepEqual([r.json().host, r.json().hasPassword, r.json().state], ['sql2.local', true, 'paused']);
  assert.equal(MS.target(srv.db, 'prod-sql')!.password, 'pw');
  assert.equal(srv.sqlserver.size, 1);
  assert.equal((await call('DELETE', '/api/sqlserver/servers/prod-sql')).statusCode, 200);
  assert.equal(srv.db.get<{ n: number }>("SELECT COUNT(*) n FROM mssql_blocking WHERE server = 'prod-sql'")!.n, 0, 'its data goes with it');
  assert.equal((await call('DELETE', '/api/sqlserver/servers/prod-sql')).statusCode, 404);
  await srv.app.close();
  assert.equal(srv.sqlserver.size, 0, 'stopped with the server');
});

test('OTLP: a .NET app sends the session ID as obzerver.mssql.session_id', async () => {
  const { OtlpConverter } = await import('../dist/otlp.js');
  assert.ok(OtlpConverter, 'the converter is there');
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const now = BigInt(Date.now()) * 1000000n;
  const body = { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'reports-api' } }] }, scopeSpans: [{ spans: [
    { traceId: 'ab'.repeat(16), spanId: 'cd'.repeat(8), name: 'GET api/reports', kind: 2, startTimeUnixNano: String(now), endTimeUnixNano: String(now + 50000000n),
      attributes: [{ key: 'http.request.method', value: { stringValue: 'GET' } }, { key: 'http.route', value: { stringValue: 'api/reports' } }, { key: 'http.response.status_code', value: { intValue: 200 } }] },
    { traceId: 'ab'.repeat(16), spanId: 'ef'.repeat(8), parentSpanId: 'cd'.repeat(8), name: 'Reports', kind: 3, startTimeUnixNano: String(now + 1000000n), endTimeUnixNano: String(now + 40000000n),
      attributes: [{ key: 'db.system', value: { stringValue: 'mssql' } }, { key: 'db.statement', value: { stringValue: 'SELECT * FROM Orders WHERE Id = @id' } }, { key: 'obzerver.mssql.session_id', value: { intValue: 91 } }] },
  ] }] }] };
  const r = await srv.app.inject({ method: 'POST', url: '/v1/traces', headers: { 'x-obzerver-key': 'k', 'content-type': 'application/json' }, payload: body });
  assert.ok(r.statusCode < 300, r.body);
  for (let i = 0; i < 100 && !srv.db.get('SELECT 1 FROM spans WHERE session_id = 91'); i++) await new Promise((x) => setTimeout(x, 30));
  assert.ok(srv.db.get('SELECT 1 FROM spans WHERE session_id = 91'), 'stored with the span');
  await srv.app.close();
});

test('retention: wait samples and finished episodes go with the window; an open episode stays', () => {
  const db = fresh();
  const t = MS.target(db, 'sql-prod-1')!;
  const old = Date.now() - 10 * 86400000;
  MS.recordWaits(db, t.id, old, 60000, [{ type: 'LCK_M_U', tasks: 1, waitMs: 10, signalMs: 0 }]);
  MS.recordBlocking(db, t, old, MS.parseSessions(fx('blocking-2'), old));
  MS.recordBlocking(db, t, old + 15000, []);
  MS.recordBlocking(db, { ...t, id: 'other' }, old, MS.parseSessions(fx('blocking-2'), old));
  retention(db, 7);
  assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_waits')!.n, 0);
  assert.deepEqual(db.all<{ server: string }>('SELECT server FROM mssql_blocking').map((r) => r.server), ['other'], 'still open: kept');
});
