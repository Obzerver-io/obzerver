// Checks the SQL Server collector (0.22.0) against a real SQL Server, in Docker on your machine:
//
//   npm run build
//   node scripts/mssql-check.ts            # starts mcr.microsoft.com/mssql/server:2022-latest, checks, removes it
//   node scripts/mssql-check.ts --keep     # leaves the container running afterwards
//   node scripts/mssql-check.ts --image mcr.microsoft.com/mssql/server:2019-latest
//   node scripts/mssql-check.ts --url 'mssql://sa:Secret123!@localhost:1433'   # a server you already run (an admin login, to set up)
//
// What it does, against the real thing:
//   1. sets up a test database and a read-only login (VIEW SERVER STATE only), and confirms that login can't read or
//      change any data;
//   2. starts an Obzerver server collecting from it with that login (every 2 s), the same way OBZERVER_MSSQL does;
//   3. runs a small app with the Node SDK on tedious: one job opens a transaction, updates a row and then sits idle
//      holding it; two more jobs try to update and read that row and are blocked; then the first commits;
//   4. checks what the collector saw: the live chain (the idle head with its open transaction, the two blocked
//      sessions with their lock waits and statements), the blocking episode afterwards, each session tied to the job
//      that sent its statement by session ID, lock waits in the wait stats, and the connection test's answers for the
//      read-only login, an admin login (a warning) and a login without VIEW SERVER STATE (an error saying what to grant);
//   5. (0.22.2) two more jobs deadlock on purpose: the collector reads the report from system_health, with both
//      sessions, the victim tied to the job that got error 1205, the pattern, and the .xdl download.
//
// On Apple Silicon, Docker Desktop runs the image with Rosetta (Settings → General → "Use Rosetta"). The first run
// pulls the image (about 1.5 GB). Exit code 0 when every check passes.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
type Json = Record<string, any>;
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- a tiny tedious helper (used by both sides)

interface Target { host: string; port: number; user: string; password: string; database?: string }
type Conn = { run(sql: string, params?: Array<[string, 'int' | 'nvarchar', unknown]>): Promise<Json[]>; close(): void };

async function connect(t: Target): Promise<Conn> {
  const { Connection, Request, TYPES } = require('tedious') as typeof import('tedious');
  const c = new Connection({
    server: t.host, authentication: { type: 'default', options: { userName: t.user, password: t.password } },
    options: { port: t.port, database: t.database, encrypt: true, trustServerCertificate: true, connectTimeout: 10000, requestTimeout: 60000, rowCollectionOnRequestCompletion: false },
  });
  await new Promise<void>((res, rej) => c.connect((e) => (e ? rej(e) : res())));
  c.on('error', () => {});
  let chain: Promise<unknown> = Promise.resolve();
  return {
    run(sql, params = []) {
      const go = () => new Promise<Json[]>((res, rej) => {
        const rows: Json[] = [];
        const r = new Request(sql, (e) => (e ? rej(e) : res(rows)));
        for (const [name, type, value] of params) r.addParameter(name, type === 'int' ? TYPES.Int : TYPES.NVarChar, value);
        r.on('row', (cols: Array<{ value: unknown; metadata: { colName: string } }>) => rows.push(Object.fromEntries(cols.map((x) => [x.metadata.colName, x.value]))));
        if (params.length) c.execSql(r); else c.execSqlBatch(r);
      });
      const p = chain.then(go, go);
      chain = p.catch(() => {});
      return p;
    },
    close: () => { try { c.close(); } catch { /* closed */ } },
  };
}

// ---------------------------------------------------------------- the app (a child process with the Node SDK)

if (flag('app')) {
  const endpoint = opt('endpoint')!;
  const t = JSON.parse(opt('target')!) as Target;
  const { default: obzerver } = require(path.join(root, 'packages/sdk/dist/index.js')) as { default: any };
  obzerver.init({ appKey: 'check', endpoint, serviceId: 'mssql-check-app', serviceVersion: '1.0.0', flushInterval: 1000, tracesSampleRate: 1, runtimeMetricsInterval: 60000 });
  // One job first, so the app (and its instance, host:pid) is known to the server before the blocking starts.
  await obzerver.job('warm-up', async () => {})();
  await obzerver.flush();
  // tedious is loaded after init, so the SDK instruments it.
  const holder = await connect(t), writer = await connect(t), reader = await connect(t);
  const spid = async (c: Conn) => Number((await c.run('SELECT @@SPID AS spid'))[0].spid);
  const ids = { holder: await spid(holder), writer: await spid(writer), reader: await spid(reader) };
  process.stdout.write(`SPIDS ${JSON.stringify(ids)}\n`);
  let commit!: () => void;
  const committed = new Promise<void>((r) => { commit = r; });
  const hold = obzerver.job('hold-lock', async () => {
    await holder.run('BEGIN TRANSACTION');
    await holder.run('UPDATE dbo.Stock SET reserved = reserved + @n WHERE sku = @sku', [['n', 'int', 1], ['sku', 'nvarchar', 'A-100']]);
    // Idle now, the transaction open: SQL Server shows this session as sleeping, holding its locks.
    await committed;
    await holder.run('COMMIT TRANSACTION');
  });
  const holding = hold();
  await sleep(1500);
  const blockedWrite = obzerver.job('blocked-update', async () => {
    await writer.run('UPDATE dbo.Stock SET qty = qty - @n WHERE sku = @sku', [['n', 'int', 2], ['sku', 'nvarchar', 'A-100']]);
  })();
  await sleep(500);
  const blockedRead = obzerver.job('blocked-read', async () => {
    await reader.run('SELECT sku, qty, reserved FROM dbo.Stock WHERE sku = @sku', [['sku', 'nvarchar', 'A-100']]);
  })();
  // Long enough for several polls (every 2 s) to see the chain.
  await sleep(Number(opt('hold') ?? 9000));
  commit();
  await Promise.all([holding, blockedWrite, blockedRead]);
  // 0.22.2: a deadlock. Each job locks one row, then wants the other's.
  const a = await connect(t), b = await connect(t);
  const dlIds = { a: await spid(a), b: await spid(b) };
  process.stdout.write(`DLSPIDS ${JSON.stringify(dlIds)}\n`);
  const upd = (c: Conn, sku: string) => c.run('UPDATE dbo.Stock SET qty = qty + @n WHERE sku = @sku', [['n', 'int', 0], ['sku', 'nvarchar', sku]]);
  const outcome: Record<string, string> = {};
  const side = (name: string, c: Conn, first: string, second: string, lead: number) => obzerver.job(name, async () => {
    await c.run('BEGIN TRANSACTION');
    await upd(c, first);
    await sleep(lead);
    try { await upd(c, second); await c.run('COMMIT TRANSACTION'); outcome[name] = 'committed'; }
    catch (e) { outcome[name] = /deadlock/i.test(String((e as Error).message)) ? 'victim' : String((e as Error).message); await c.run('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION').catch(() => {}); throw e; }
  })().catch(() => {});
  await Promise.all([side('deadlock-a', a, 'A-100', 'B-200', 600), side('deadlock-b', b, 'B-200', 'A-100', 900)]);
  process.stdout.write(`DLOUTCOME ${JSON.stringify(outcome)}\n`);
  await obzerver.flush();
  for (const c of [holder, writer, reader, a, b]) c.close();
  process.stdout.write('APP DONE\n');
  process.exit(0);
}

// ---------------------------------------------------------------- the check

const results: Array<{ ok: boolean; what: string; detail?: string }> = [];
const check = (ok: boolean, what: string, detail?: unknown) => {
  results.push({ ok, what, detail: detail == null ? undefined : typeof detail === 'string' ? detail : JSON.stringify(detail) });
  process.stdout.write(`${ok ? '  ✓' : '  ✗'} ${what}${!ok && detail != null ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}\n`);
  return ok;
};
const step = (s: string) => process.stdout.write(`\n${s}\n`);

for (const f of ['packages/server/dist/server.js', 'packages/sdk/dist/index.js', 'packages/server/dist/mssql.js']) {
  if (!fs.existsSync(path.join(root, f))) { console.error(`${f} is missing: run \`npm run build\` first.`); process.exit(2); }
}

let container: string | null = null;
let admin: Target;
const cleanup = () => {
  if (container && !flag('keep')) { spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' }); process.stdout.write(`\nRemoved the container ${container}.\n`); }
  else if (container) process.stdout.write(`\nThe container ${container} is still running (--keep): docker rm -f ${container}\n`);
};

if (opt('url')) {
  const u = new URL(opt('url')!);
  admin = { host: u.hostname, port: Number(u.port) || 1433, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
} else {
  if (spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0) { console.error('Docker is not running (or not installed). Start it, or pass --url for a SQL Server you run.'); process.exit(2); }
  const image = opt('image') ?? 'mcr.microsoft.com/mssql/server:2022-latest';
  const port = Number(opt('port') ?? 14330 + Math.floor(Math.random() * 60));
  const password = `Obz-${crypto.randomBytes(9).toString('base64url')}9a`;
  container = `obzerver-mssql-check-${crypto.randomBytes(3).toString('hex')}`;
  step(`Starting ${image} as ${container} on port ${port} (the first run pulls the image)…`);
  const run = spawnSync('docker', ['run', '-d', '--name', container, '--platform', 'linux/amd64', '-e', 'ACCEPT_EULA=Y', '-e', `MSSQL_SA_PASSWORD=${password}`, '-p', `${port}:1433`, image], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (run.status !== 0) { console.error('docker run failed.'); process.exit(2); }
  admin = { host: '127.0.0.1', port, user: 'sa', password };
}
process.on('SIGINT', () => { cleanup(); process.exit(130); });

let exitCode = 1;
try {
  // ---- 1. the server, a test database and the read-only login
  step('Waiting for SQL Server to accept logins…');
  let sa: Conn | null = null;
  for (let i = 0; i < 90 && !sa; i++) { try { sa = await connect(admin); } catch { await sleep(2000); } }
  if (!check(!!sa, 'SQL Server accepts the admin login')) throw new Error('no server');
  const version = (await sa!.run("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS v, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS e"))[0];
  process.stdout.write(`    SQL Server ${version.v}, ${version.e}\n`);
  const roPassword = `Ro-${crypto.randomBytes(9).toString('base64url')}7b`;
  const noPassword = `No-${crypto.randomBytes(9).toString('base64url')}7c`;
  await sa!.run(`IF DB_ID('ObzCheck') IS NOT NULL BEGIN ALTER DATABASE ObzCheck SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ObzCheck; END;
    CREATE DATABASE ObzCheck;`);
  await sa!.run(`USE ObzCheck; CREATE TABLE dbo.Stock (sku nvarchar(32) NOT NULL PRIMARY KEY, qty int NOT NULL, reserved int NOT NULL);
    INSERT INTO dbo.Stock VALUES (N'A-100', 50, 0), (N'B-200', 20, 0);
    ALTER DATABASE ObzCheck SET READ_COMMITTED_SNAPSHOT OFF;`);
  await sa!.run(`IF SUSER_ID('obzerver_check') IS NOT NULL DROP LOGIN obzerver_check;
    IF SUSER_ID('obzerver_noperm') IS NOT NULL DROP LOGIN obzerver_noperm;
    CREATE LOGIN obzerver_check WITH PASSWORD = '${roPassword}', CHECK_POLICY = OFF;
    GRANT VIEW SERVER STATE TO obzerver_check;
    CREATE LOGIN obzerver_noperm WITH PASSWORD = '${noPassword}', CHECK_POLICY = OFF;`);
  const ro: Target = { ...admin, user: 'obzerver_check', password: roPassword };

  step('The read-only login');
  const roConn = await connect(ro);
  const denied = async (sql: string) => { try { await roConn.run(sql); return false; } catch { return true; } };
  check(await denied('SELECT * FROM ObzCheck.dbo.Stock'), 'it can\'t read the test database\'s data');
  check(await denied("UPDATE ObzCheck.dbo.Stock SET qty = 0 WHERE sku = N'A-100'"), 'it can\'t change data');
  check(await denied('CREATE TABLE dbo.ObzNope (id int)'), 'it can\'t create tables');
  const mod = await import(path.join(root, 'packages/server/dist/mssql.js')) as typeof import('../packages/server/dist/mssql.js');
  // The collector's own queries, as that login.
  for (const [name, sql] of [['SQL_INFO', mod.SQL_INFO], ['SQL_UPTIME', mod.SQL_UPTIME], ['SQL_BLOCKING', mod.SQL_BLOCKING], ['SQL_WAITS', mod.SQL_WAITS], ['SESSION_SETUP', mod.SESSION_SETUP]] as const) {
    try { await roConn.run(sql); check(true, `${name} runs`); } catch (e) { check(false, `${name} runs`, (e as Error).message); }
  }
  const info = mod.parseInfo((await roConn.run(mod.SQL_INFO))[0], (await roConn.run(mod.SQL_UPTIME))[0], Date.now());
  check(info.canViewState && !info.sysadmin && info.writeAccess.length === 0, 'it reads as able to collect, and read-only', info);
  check(info.startedAt != null && info.startedAt < Date.now() && info.cpus != null && info.cpus > 0, 'uptime and CPUs read', { startedAt: info.startedAt, cpus: info.cpus });
  roConn.close();

  // ---- 2. an Obzerver server collecting from it
  step('Starting an Obzerver server that collects every 2 s…');
  const { createServer } = await import(path.join(root, 'packages/server/dist/server.js')) as typeof import('../packages/server/dist/server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obzerver-mssql-check-'));
  const url = `mssql://obzerver_check:${encodeURIComponent(roPassword)}@${admin.host}:${admin.port}/master?name=check&trustServerCertificate=true&interval=2&waits=5`;
  const srv = await createServer({ dbFile: path.join(dir, 'obzerver.db'), host: '127.0.0.1', port: 0, password: 'off', openIngest: true, alertIntervalMs: 1e9, readThreads: 0, mssql: url });
  await srv.listen();
  const base = `http://127.0.0.1:${(srv.app.server.address() as AddressInfo).port}`;
  const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
  const post = async (p: string, body: Json) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<any>;
  let servers: Json[] = [];
  for (let i = 0; i < 30; i++) { servers = await get('/api/sqlserver/servers'); if (servers[0]?.state === 'ok') break; await sleep(500); }
  check(servers[0]?.state === 'ok', 'the collector connects and polls with the read-only login', servers[0]?.status);
  check(servers[0]?.status?.info?.writeAccess?.length === 0, 'no "can change data" warning for it');

  const test = (connectionString: string) => post('/api/sqlserver/test', { connectionString });
  const ado = (u: string, p: string) => `Server=${admin.host},${admin.port};User Id=${u};Password=${p};TrustServerCertificate=True`;
  const tRo = await test(ado('obzerver_check', roPassword));
  check(tRo.ok && tRo.warnings.length === 0, 'Test connection: the read-only login is fine', tRo);
  const tSa = await test(ado(admin.user, admin.password));
  check(tSa.ok && tSa.warnings.some((w: string) => /can change data/.test(w)), 'Test connection: an admin login works, with a warning', tSa.warnings);
  const tNo = await test(ado('obzerver_noperm', noPassword));
  check(!tNo.ok && /VIEW SERVER STATE/.test(tNo.error ?? ''), 'Test connection: a login without VIEW SERVER STATE says what to grant', tNo.error);
  const tBad = await test(ado('obzerver_check', 'wrong-password'));
  check(!tBad.ok && /Login failed/i.test(tBad.error ?? ''), 'Test connection: a wrong password says so', tBad.error);

  // ---- 3. the app that blocks itself
  step('Running an app with the Node SDK: one job holds a transaction open, two wait on it…');
  const app = spawn(process.execPath, [fileURLToPath(import.meta.url), '--app', '--endpoint', base, '--target', JSON.stringify({ ...admin, database: 'ObzCheck' })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  app.stdout.on('data', (d: Buffer) => { out += d; });
  const appDone = new Promise<number>((r) => app.on('exit', (c) => r(c ?? 1)));
  for (let i = 0; i < 60 && !/SPIDS/.test(out); i++) await sleep(250);
  const spids = JSON.parse(/SPIDS (.*)/.exec(out)?.[1] ?? '{}') as { holder: number; writer: number; reader: number };
  check(!!spids.holder, 'the app connected (three sessions)', spids);

  let seen: Json | null = null;
  for (let i = 0; i < 40 && !seen; i++) {
    const live = await get('/api/sqlserver/live');
    const c = live.chains?.find((x: Json) => x.head.session === spids.holder);
    if (c && c.blocked >= 2) seen = c; else await sleep(500);
  }
  if (check(!!seen, 'live: the holder heads a chain with both blocked sessions under it')) {
    const h = seen!.head;
    check(h.idle === true && h.openTran >= 1, 'live: the head is idle with its transaction open', { idle: h.idle, openTran: h.openTran, status: h.status });
    check(/UPDATE dbo\.Stock SET reserved = reserved \+ \? WHERE sku = \?/.test(h.statement ?? ''), 'live: the head\'s last statement, values taken out', h.statement);
    const kid = (s: number) => h.children.find((x: Json) => x.session === s);
    const w = kid(spids.writer), r = kid(spids.reader);
    check(!!w && /^LCK_M_(U|X|IX)$/.test(w.waitType ?? ''), 'live: the blocked update waits on a lock', w && { waitType: w.waitType, waitMs: w.waitMs });
    check(!!r && /^LCK_M_(S|IS)$/.test(r.waitType ?? ''), 'live: the blocked read waits on a shared lock', r && { waitType: r.waitType, waitMs: r.waitMs });
    check(!!w && w.statement === 'UPDATE dbo.Stock SET qty = qty - ? WHERE sku = ?', 'live: the blocked statement as SQL Server reports it', w?.statement);
    check(!!w && /^KEY:|^PAGE:|^OBJECT:/.test(w.waitResource ?? ''), 'live: the wait resource', w?.waitResource);
    check(h.link?.service === 'mssql-check-app' && h.link?.instance === `${h.host}:${h.pid}`, 'live: the head is tied to the app instance (host and pid)', h.link);
  }

  // ---- 4. after the commit: the episode, linked to the jobs; the spans' session IDs
  const code = await appDone;
  check(code === 0 && /APP DONE/.test(out), 'the app finished after the commit');
  await sleep(4000);
  const spans = srv.db.all<{ name: string; session_id: number | null; statement: string }>(
    "SELECT t.name, s.session_id, s.statement FROM spans s JOIN traces t ON t.id = s.trace_row WHERE s.service = 'mssql-check-app' AND s.kind = 'db'");
  const sid = (job: string, re: RegExp) => spans.find((x) => x.name === job && re.test(x.statement))?.session_id;
  check(sid('hold-lock', /UPDATE/) === spids.holder && sid('blocked-update', /UPDATE/) === spids.writer && sid('blocked-read', /SELECT/) === spids.reader,
    'the SDK put each connection\'s session ID on its spans (read off the TDS packet headers)', spans.map((x) => [x.name, x.session_id]));
  const eps = await get(`/api/sqlserver/blocking?range=${10 * 60000}`);
  const ep = eps.find((e: Json) => e.head.session === spids.holder);
  if (check(!!ep && !ep.ongoing, 'history: one episode for the holder, over', eps.map((e: Json) => [e.head.session, e.ongoing]))) {
    check(ep.durationMs >= 5000 && ep.victims === 2, 'history: it lasted several seconds and held up two sessions', { durationMs: ep.durationMs, victims: ep.victims });
    check(ep.head.link?.execution?.operation === 'hold-lock', 'history: the head leads to the job that left the transaction open', ep.head.link);
    const d = await get(`/api/sqlserver/blocking/${ep.id}`);
    const v = (s: number) => d.victimList.find((x: Json) => x.session === s);
    check(v(spids.writer)?.link?.execution?.operation === 'blocked-update', 'history: the blocked update leads to its job', v(spids.writer)?.link);
    check(v(spids.reader)?.link?.execution?.operation === 'blocked-read', 'history: the blocked read leads to its job', v(spids.reader)?.link);
    const exec = v(spids.writer)?.link?.execution?.id;
    const back = exec ? await get(`/api/executions/${exec}/sqlserver`) : [];
    check(back.some((x: Json) => x.role === 'blocked' && x.id === ep.id), 'the job\'s page links back to the episode', back);
  }

  // ---- 5. deadlocks (0.22.2), read from system_health
  const dlSpids = JSON.parse(/DLSPIDS (.*)/.exec(out)?.[1] ?? '{}') as { a: number; b: number };
  const dlOutcome = JSON.parse(/DLOUTCOME (.*)/.exec(out)?.[1] ?? '{}') as Record<string, string>;
  check(Object.values(dlOutcome).sort().join() === 'committed,victim', 'the app\'s two jobs deadlocked: one was the victim, the other committed', dlOutcome);
  step('Waiting for the collector to read the deadlock from system_health (it reads every 30 s)…');
  let dl: Json | null = null;
  for (let i = 0; i < 90 && !dl; i++) {
    const l = await get(`/api/sqlserver/deadlocks?range=${10 * 60000}`);
    if (l.groups?.length) dl = await get(`/api/sqlserver/deadlocks/${l.groups[0].lastId}`); else await sleep(1000);
  }
  if (check(!!dl, 'deadlocks: the report was read', null)) {
    const sessions = dl!.processes.map((p: Json) => p.session).sort();
    check(sessions.join() === [dlSpids.a, dlSpids.b].sort().join(), 'deadlocks: both sessions, by session ID', { sessions, dlSpids });
    const victimJob = Object.entries(dlOutcome).find(([, v]) => v === 'victim')?.[0];
    const v = dl!.processes.find((p: Json) => p.victim);
    check(v?.link?.execution?.operation === victimJob, 'deadlocks: the victim leads to the job that got error 1205', { victim: v?.session, link: v?.link, victimJob });
    check(dl!.processes.every((p: Json) => p.link?.execution), 'deadlocks: both sides lead to their jobs', dl!.processes.map((p: Json) => p.link));
    check(dl!.pattern === 'opposite-order' && /Stock/.test(dl!.here ?? ''), 'deadlocks: opposite lock order, on Stock', { pattern: dl!.pattern, here: dl!.here });
    check(dl!.processes.every((p: Json) => p.statement === 'UPDATE dbo.Stock SET qty = qty + ? WHERE sku = ?'), 'deadlocks: the statements, values taken out', dl!.processes.map((p: Json) => p.statement));
    const xdl = await (await fetch(`${base}/api/sqlserver/deadlocks/${dl!.id}/xdl`)).text();
    check(/^<deadlock[\s>]/.test(xdl), 'deadlocks: the .xdl download is the report SSMS opens');
  }

  // ---- 6. wait stats
  let waits: Json | null = null;
  for (let i = 0; i < 30; i++) {
    waits = await get(`/api/sqlserver/waits?range=${10 * 60000}`);
    if (waits!.categories?.some((c: Json) => c.category === 'lock' && c.waitMs > 0)) break;
    await sleep(1000);
  }
  check(!!waits?.coveredMs, 'waits: samples collected', waits && { coveredMs: waits.coveredMs, totalWaitMs: waits.totalWaitMs });
  check(!!waits?.categories?.some((c: Json) => c.category === 'lock' && c.waitMs >= 5000), 'waits: the blocking shows as lock waits', waits?.categories);
  check(!!waits?.types?.length && waits.types.every((t: Json) => !mod.isBenignWait(t.type)), 'waits: idle waits left out', waits?.types?.slice(0, 5).map((t: Json) => t.type));

  await srv.app.close();
  sa!.close();
  exitCode = results.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  process.stdout.write(`\nStopped: ${(e as Error).stack ?? e}\n`);
} finally {
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map((f) => f.what).join('; ')}` : ''}.\n`);
  cleanup();
  process.exit(exitCode);
}
