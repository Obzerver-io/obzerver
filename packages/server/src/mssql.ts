// SQL Server collector, the part that needs no connection (0.22.0): the DMV queries it runs, what their rows mean, and
// what is kept of them. Blocking: who blocks whom right now (chains under each head blocker) and, over time, blocking
// episodes. Waits: what SQL Server's sessions wait on (locks, I/O, CPU, memory…), as deltas between samples. Sessions
// are tied to the apps' requests by session ID (SPID): the Node SDK puts it on every SQL Server query span, and the
// client host and process ID SQL Server keeps for a session name the app instance.
//
// mssqlcollector.ts owns the connection and the timers; everything here works on rows and the project database, so
// the dashboard's reads run in the read worker and tests run on recorded DMV responses.
import type { Db } from './db.js';
import { sqlShape, sqlName } from './sqlshape.js';

// ---------------------------------------------------------------- configuration

export interface MssqlTarget {
  id: string; name: string; host: string; port: number; user: string; password: string; database: string | null;
  encrypt: boolean; trustServerCertificate: boolean;
  /** Seconds between blocking polls (default 15), and between wait-stats samples (default 60). */
  intervalS: number; waitsS: number;
  /** A blocking chain becomes an episode in the history once a blocked session has waited this long (default 1000 ms). */
  minWaitMs: number;
  enabled: boolean; source: 'ui' | 'env'; demo: boolean;
}

export class MssqlConfigError extends Error {}

const bool = (v: string | undefined | null, dflt: boolean): boolean => (v == null || v === '' ? dflt : /^(1|true|yes|on|strict|mandatory)$/i.test(v.trim()));
const int = (v: unknown, dflt: number, min: number, max: number): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && v !== '' && v != null ? Math.min(max, Math.max(min, n)) : dflt;
};

/**
 * A connection string, as a URL (mssql://user:password@host:1433/database?encrypt=true&trustServerCertificate=true)
 * or in the ADO.NET form .NET apps use (Server=host,1433;Database=…;User Id=…;Password=…;TrustServerCertificate=True).
 */
export function parseConnection(s: string): Partial<MssqlTarget> {
  const text = String(s ?? '').trim();
  if (!text) throw new MssqlConfigError('Empty connection string');
  if (/^(mssql|sqlserver):\/\//i.test(text)) {
    let u: URL;
    try { u = new URL(text.replace(/^sqlserver:/i, 'mssql:')); } catch { throw new MssqlConfigError('Not a valid mssql:// URL'); }
    const q = u.searchParams;
    return {
      host: decodeURIComponent(u.hostname), port: u.port ? Number(u.port) : 1433,
      user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')) || null,
      encrypt: bool(q.get('encrypt'), true), trustServerCertificate: bool(q.get('trustServerCertificate') ?? q.get('trustservercertificate'), false),
      ...(q.get('name') ? { name: q.get('name')! } : {}),
      ...(q.get('interval') ? { intervalS: Number(q.get('interval')) } : {}),
      ...(q.get('waits') ? { waitsS: Number(q.get('waits')) } : {}),
    };
  }
  const kv = new Map<string, string>();
  for (const part of text.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) kv.set(part.slice(0, i).trim().toLowerCase().replace(/\s+/g, ' '), part.slice(i + 1).trim());
  }
  const pick = (...k: string[]) => { for (const x of k) if (kv.has(x)) return kv.get(x)!; return undefined; };
  const server = pick('server', 'data source', 'address', 'addr', 'network address');
  if (!server) throw new MssqlConfigError('The connection string has no Server');
  // tcp:host,1433 or host\INSTANCE (a named instance needs its port here; SQL Browser isn't asked).
  const m = /^(?:tcp:)?([^,\\]+)(?:\\[^,]+)?(?:,(\d+))?$/i.exec(server.trim());
  if (!m) throw new MssqlConfigError(`Can't read the server "${server}"`);
  return {
    host: m[1].trim(), port: m[2] ? Number(m[2]) : 1433,
    user: pick('user id', 'uid', 'user', 'username') ?? '', password: pick('password', 'pwd') ?? '',
    database: pick('database', 'initial catalog') || null,
    encrypt: bool(pick('encrypt'), true), trustServerCertificate: bool(pick('trustservercertificate', 'trust server certificate'), false),
  };
}

export const slugOf = (name: string): string =>
  String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'sqlserver';

/** A target from what the dashboard or the environment gave, with defaults filled in and checked. */
export function toTarget(input: Partial<MssqlTarget> & { connectionString?: string }, base?: MssqlTarget): MssqlTarget {
  const fromString = input.connectionString ? parseConnection(input.connectionString) : {};
  const x = { ...base, ...fromString, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== '')) } as Partial<MssqlTarget>;
  // The password field comes back empty (masked) when it wasn't changed.
  if (base && !input.password && !fromString.password) x.password = base.password;
  const host = String(x.host ?? '').trim();
  if (!host) throw new MssqlConfigError('Host is required');
  if (!x.user) throw new MssqlConfigError('A login is required (Obzerver signs in with SQL Server authentication)');
  const name = String(x.name || (x.database ? `${host}/${x.database}` : host)).trim().slice(0, 80);
  return {
    id: base?.id ?? slugOf(name), name, host, port: int(x.port, 1433, 1, 65535), user: String(x.user), password: String(x.password ?? ''),
    database: x.database ? String(x.database) : null, encrypt: x.encrypt ?? true, trustServerCertificate: x.trustServerCertificate ?? false,
    intervalS: int(x.intervalS, 15, 2, 3600), waitsS: int(x.waitsS, 60, 5, 3600), minWaitMs: int(x.minWaitMs, 1000, 0, 600000),
    enabled: x.enabled ?? true, source: x.source ?? 'ui', demo: x.demo ?? false,
  };
}

/** Servers from OBZERVER_MSSQL: connection strings separated by new lines or by " | " (ADO strings contain semicolons). */
export function targetsFromEnv(value: string | undefined): MssqlTarget[] {
  if (!value?.trim()) return [];
  return value.split(/\n|\s\|\s/).map((s) => s.trim()).filter(Boolean).map((s) => toTarget({ connectionString: s, source: 'env' }));
}

interface ServerRow {
  id: string; name: string; host: string; port: number | null; user: string | null; password: string | null; database: string | null;
  encrypt: number; trust_cert: number; interval_s: number; waits_s: number; min_wait_ms: number; enabled: number; source: string; demo: number;
  created: number; status: string | null; live: string | null; live_ts: number | null;
}
const targetOf = (r: ServerRow): MssqlTarget => ({
  id: r.id, name: r.name, host: r.host, port: r.port ?? 1433, user: r.user ?? '', password: r.password ?? '', database: r.database,
  encrypt: !!r.encrypt, trustServerCertificate: !!r.trust_cert, intervalS: r.interval_s, waitsS: r.waits_s, minWaitMs: r.min_wait_ms,
  enabled: !!r.enabled, source: r.source === 'env' ? 'env' : 'ui', demo: !!r.demo,
});
const parse = <T>(s: string | null | undefined, dflt: T): T => { if (!s) return dflt; try { return JSON.parse(s) as T; } catch { return dflt; } };

export function targets(db: Db): MssqlTarget[] {
  return db.all<ServerRow>('SELECT * FROM mssql_servers ORDER BY name').map(targetOf);
}
export function target(db: Db, id: string): MssqlTarget | null {
  const r = db.get<ServerRow>('SELECT * FROM mssql_servers WHERE id = ?', id);
  return r ? targetOf(r) : null;
}

export function saveTarget(db: Db, t: MssqlTarget): void {
  db.run(`INSERT INTO mssql_servers(id, name, host, port, user, password, database, encrypt, trust_cert, interval_s, waits_s, min_wait_ms, enabled, source, demo, created)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, host = excluded.host, port = excluded.port, user = excluded.user, password = excluded.password,
      database = excluded.database, encrypt = excluded.encrypt, trust_cert = excluded.trust_cert, interval_s = excluded.interval_s, waits_s = excluded.waits_s,
      min_wait_ms = excluded.min_wait_ms, enabled = excluded.enabled, source = excluded.source, demo = excluded.demo`,
  t.id, t.name, t.host, t.port, t.user, t.password, t.database, t.encrypt ? 1 : 0, t.trustServerCertificate ? 1 : 0, t.intervalS, t.waitsS, t.minWaitMs,
  t.enabled ? 1 : 0, t.source, t.demo ? 1 : 0, Date.now());
}

/** Forget a server and everything collected from it. */
export function deleteTarget(db: Db, id: string): boolean {
  return db.tx(() => {
    db.run('DELETE FROM mssql_waits WHERE server = ?', id);
    db.run('DELETE FROM mssql_deadlocks WHERE server = ?', id);
    db.run('DELETE FROM mssql_blocking WHERE server = ?', id);
    return db.run('DELETE FROM mssql_servers WHERE id = ?', id).changes > 0;
  });
}

/** The environment's servers in the default project: added or updated, and the ones no longer in it removed. */
export function syncEnvTargets(db: Db, list: MssqlTarget[]): void {
  const ids = new Set(list.map((t) => t.id));
  for (const t of list) saveTarget(db, t);
  for (const r of db.all<{ id: string }>("SELECT id FROM mssql_servers WHERE source = 'env'")) if (!ids.has(r.id)) deleteTarget(db, r.id);
}

// ---------------------------------------------------------------- the DMV queries

/**
 * Run once per connection: never wait long for a lock, give way in a deadlock, read without taking shared locks.
 * The collector only ever reads DMVs, but this keeps it from becoming part of what it watches.
 */
export const SESSION_SETUP = 'SET NOCOUNT ON; SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;';

/** What the server is, and what this login may do (needs no permission beyond connecting). */
export const SQL_INFO = `SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS version,
  CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(64)) AS product_level,
  CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
  CAST(SERVERPROPERTY('EngineEdition') AS int) AS engine_edition,
  CAST(@@SERVERNAME AS nvarchar(256)) AS server_name,
  CAST(SUSER_SNAME() AS nvarchar(256)) AS login_name,
  CAST(DB_NAME() AS nvarchar(256)) AS database_name,
  ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE'), 0) AS view_server_state,
  -- VIEW SERVER PERFORMANCE STATE exists from SQL Server 2022 (16.x): only asked about there.
  CASE WHEN CAST(SERVERPROPERTY('ProductMajorVersion') AS int) >= 16
    THEN ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE'), 0) ELSE 0 END AS view_server_performance_state,
  ISNULL(IS_SRVROLEMEMBER('sysadmin'), 0) AS sysadmin,
  ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, 'CONTROL SERVER'), 0) AS control_server,
  ISNULL(IS_ROLEMEMBER('db_owner'), 0) AS db_owner,
  ISNULL(IS_ROLEMEMBER('db_datawriter'), 0) AS db_datawriter,
  ISNULL(HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER'), 0) AS db_alter;`;

/** Processors, and how long the server has run (its wait stats restart with it). Needs VIEW SERVER STATE. */
export const SQL_UPTIME = `SELECT cpu_count AS cpus, DATEDIFF_BIG(millisecond, sqlserver_start_time, SYSDATETIME()) AS uptime_ms FROM sys.dm_os_sys_info;`;

/**
 * Every session that is blocked or blocks another one: blocked requests, and the sessions holding them up, which may
 * be running or idle ("sleeping") with a transaction left open. Times are ages in ms on the server's own clock
 * (start_time is local time there), turned into timestamps against the collector's clock. A running request's
 * statement is its current one; an idle session's is its last batch.
 */
export const SQL_BLOCKING = `SELECT s.session_id,
  ISNULL(r.blocking_session_id, 0) AS blocked_by,
  r.wait_type, r.wait_time AS wait_ms, r.wait_resource, r.command,
  COALESCE(r.status, s.status) AS status,
  DB_NAME(COALESCE(r.database_id, s.database_id)) AS database_name,
  s.login_name, s.host_name, s.program_name, s.host_process_id,
  COALESCE(r.open_transaction_count, s.open_transaction_count) AS open_tran,
  CASE WHEN r.session_id IS NULL THEN NULL ELSE DATEDIFF_BIG(millisecond, r.start_time, SYSDATETIME()) END AS running_ms,
  DATEDIFF_BIG(millisecond, s.last_request_start_time, SYSDATETIME()) AS last_start_ago_ms,
  DATEDIFF_BIG(millisecond, s.last_request_end_time, SYSDATETIME()) AS last_end_ago_ms,
  LEFT(CASE WHEN r.sql_handle IS NOT NULL THEN
    SUBSTRING(rt.text, (r.statement_start_offset / 2) + 1,
      ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(rt.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1)
  ELSE ct.text END, 4000) AS statement,
  CASE WHEN r.session_id IS NULL THEN 1 ELSE 0 END AS idle
FROM sys.dm_exec_sessions s
LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) rt
OUTER APPLY (SELECT TOP (1) c.most_recent_sql_handle FROM sys.dm_exec_connections c WHERE c.session_id = s.session_id) cn
OUTER APPLY sys.dm_exec_sql_text(cn.most_recent_sql_handle) ct
WHERE s.session_id <> @@SPID
  AND (r.blocking_session_id > 0
    OR s.session_id IN (SELECT b.blocking_session_id FROM sys.dm_exec_requests b WHERE b.blocking_session_id > 0));`;

/** The server's cumulative wait stats (since it started, or since someone cleared them). */
export const SQL_WAITS = `SELECT wait_type, waiting_tasks_count AS tasks, wait_time_ms AS wait_ms, signal_wait_time_ms AS signal_ms
FROM sys.dm_os_wait_stats WHERE wait_time_ms > 0;`;

/** The DMV row fields, as tedious hands them over (bigint comes as a string). */
export type DmvRow = Record<string, unknown>;
const n = (v: unknown): number | null => { if (v == null || v === '') return null; const x = Number(v); return Number.isFinite(x) ? x : null; };
const s = (v: unknown, max = 500): string | null => (v == null ? null : String(v).trim().slice(0, max) || null);

// ---------------------------------------------------------------- server info

export interface ServerInfo {
  version: string | null; productLevel: string | null; edition: string | null; engineEdition: number | null; serverName: string | null;
  login: string | null; database: string | null; cpus: number | null; startedAt: number | null;
  canViewState: boolean; sysadmin: boolean;
  /** What this login can do beyond reading, when it can: the collector should run as a read-only login. */
  writeAccess: string[];
}

/** "SQL Server 2022" for 16.x, and so on. */
export function productName(version: string | null | undefined): string {
  const major = Number(String(version ?? '').split('.')[0]);
  const year: Record<number, string> = { 17: '2025', 16: '2022', 15: '2019', 14: '2017', 13: '2016', 12: '2014', 11: '2012' };
  return year[major] ? `SQL Server ${year[major]}` : 'SQL Server';
}

export function parseInfo(info: DmvRow, uptime: DmvRow | null, now: number): ServerInfo {
  const yes = (k: string) => n(info[k]) === 1;
  const write: string[] = [];
  if (yes('sysadmin')) write.push('sysadmin');
  else if (yes('control_server')) write.push('CONTROL SERVER');
  if (yes('db_owner')) write.push('db_owner');
  else {
    if (yes('db_datawriter')) write.push('db_datawriter');
    if (yes('db_alter')) write.push('ALTER on the database');
  }
  const up = uptime ? n(uptime.uptime_ms) : null;
  return {
    version: s(info.version, 64), productLevel: s(info.product_level, 64), edition: s(info.edition, 128), engineEdition: n(info.engine_edition),
    serverName: s(info.server_name, 256), login: s(info.login_name, 256), database: s(info.database_name, 256),
    cpus: uptime ? n(uptime.cpus) : null, startedAt: up != null ? now - up : null,
    canViewState: yes('view_server_state') || yes('view_server_performance_state'), sysadmin: yes('sysadmin'), writeAccess: write,
  };
}

/** Why the collector can't work with this server, in words (null when it can). */
export function infoProblem(i: ServerInfo): string | null {
  if (i.engineEdition === 5) return 'This is Azure SQL Database, which this version of the collector does not read yet (it reads server-level DMVs). SQL Server and Azure SQL Managed Instance work.';
  if (!i.canViewState) return `The login ${i.login ?? ''} can't read the server's DMVs. Grant it VIEW SERVER STATE (on SQL Server 2022 and later, VIEW SERVER PERFORMANCE STATE is enough).`.replace('  ', ' ');
  return null;
}

// ---------------------------------------------------------------- blocking

export interface Session {
  session: number; blockedBy: number; status: string | null; command: string | null;
  waitType: string | null; waitMs: number | null; waitResource: string | null;
  database: string | null; login: string | null; host: string | null; program: string | null; pid: number | null;
  openTran: number; idle: boolean;
  /** The statement, values taken out (the current one when running, the last batch when idle). */
  statement: string | null; name: string | null;
  /** When the running request started; for an idle session, when its last request started and ended. */
  reqStart: number | null; lastStart: number | null; lastEnd: number | null;
}

/** An idle session's last batch from sp_executesql starts with its parameter list: "(@id int,@n nvarchar(50))UPDATE …". */
export function stripParamList(sql: string): string {
  const m = /^\s*\((?:\s*@[\w@#$]+\s+[\w.]+(?:\s*\(\s*(?:\d+|max)(?:\s*,\s*\d+)?\s*\))?(?:\s+(?:output|out|readonly))?\s*,?)+\s*\)/i.exec(sql);
  return m ? sql.slice(m[0].length) : sql;
}

export function shapeStatement(text: unknown): { statement: string | null; name: string | null } {
  const t = s(text, 4000);
  if (!t) return { statement: null, name: null };
  // EF Core and other ORMs open a batch with session options (SET NOCOUNT ON; SET IMPLICIT_TRANSACTIONS OFF;): left out.
  const body = stripParamList(t).replace(/^(?:\s*SET\s+(?:NOCOUNT|IMPLICIT_TRANSACTIONS|XACT_ABORT|ANSI_\w+|QUOTED_IDENTIFIER|ARITHABORT|CONCAT_NULL_YIELDS_NULL)\s+(?:ON|OFF)\s*;?)+/i, '');
  const shaped = sqlShape(body, 'mssql').replace(/\s*;\s*$/, '');
  return { statement: shaped || null, name: shaped ? sqlName(shaped) : null };
}

/** The blocking query's rows, as sessions. */
export function parseSessions(rows: DmvRow[], now: number): Session[] {
  const out: Session[] = [];
  for (const r of rows) {
    const session = n(r.session_id);
    if (!session) continue;
    const running = n(r.running_ms), lastStart = n(r.last_start_ago_ms), lastEnd = n(r.last_end_ago_ms);
    const idle = n(r.idle) === 1;
    out.push({
      session, blockedBy: Math.max(0, n(r.blocked_by) ?? 0), status: s(r.status, 30), command: s(r.command, 60),
      waitType: s(r.wait_type, 60), waitMs: n(r.wait_ms), waitResource: s(r.wait_resource, 256),
      database: s(r.database_name, 128), login: s(r.login_name, 128), host: s(r.host_name, 128), program: s(r.program_name, 128), pid: n(r.host_process_id),
      openTran: n(r.open_tran) ?? 0, idle, ...shapeStatement(r.statement),
      reqStart: !idle && running != null ? now - running : null,
      lastStart: lastStart != null && lastStart >= 0 ? now - lastStart : null,
      lastEnd: lastEnd != null && lastEnd >= 0 ? now - lastEnd : null,
    });
  }
  return out;
}

export interface ChainNode extends Session { children: ChainNode[] }
export interface Chain {
  head: ChainNode;
  /** Sessions held up under the head, directly or not. */
  blocked: number;
  /** The longest current wait among them. */
  maxWaitMs: number;
  waitTypes: Record<string, number>;
  /** True when the sessions block each other in a circle (SQL Server's deadlock monitor will end it). */
  cycle: boolean;
}

/** Who blocks whom: one tree per head blocker (a session that blocks others and isn't blocked itself). */
export function buildChains(sessions: Session[]): Chain[] {
  const by = new Map(sessions.map((x) => [x.session, x]));
  const kids = new Map<number, Session[]>();
  for (const x of sessions) if (x.blockedBy && x.blockedBy !== x.session) kids.set(x.blockedBy, [...(kids.get(x.blockedBy) ?? []), x]);
  // Heads: blocked by nobody, or by a session the query didn't return (it ended between the two reads).
  const heads = sessions.filter((x) => kids.has(x.session) && (!x.blockedBy || !by.has(x.blockedBy) || x.blockedBy === x.session));
  const placed = new Set<number>();
  const grow = (x: Session): ChainNode => {
    placed.add(x.session);
    return { ...x, children: (kids.get(x.session) ?? []).filter((c) => !placed.has(c.session)).sort((a, b) => (b.waitMs ?? 0) - (a.waitMs ?? 0)).map(grow) };
  };
  const chain = (head: Session, cycle: boolean): Chain => {
    const root = grow(head);
    let blocked = 0, maxWaitMs = 0;
    const waitTypes: Record<string, number> = {};
    const walk = (node: ChainNode) => {
      for (const c of node.children) {
        blocked++;
        maxWaitMs = Math.max(maxWaitMs, c.waitMs ?? 0);
        if (c.waitType) waitTypes[c.waitType] = (waitTypes[c.waitType] ?? 0) + 1;
        walk(c);
      }
    };
    walk(root);
    return { head: root, blocked, maxWaitMs, waitTypes, cycle };
  };
  const out = heads.map((h) => chain(h, false));
  // What is left blocks in a circle: start each circle at its lowest session.
  for (;;) {
    const rest = sessions.filter((x) => !placed.has(x.session) && kids.has(x.session)).sort((a, b) => a.session - b.session);
    if (!rest.length) break;
    out.push(chain(rest[0], true));
  }
  return out.filter((c) => c.blocked > 0).sort((a, b) => b.blocked - a.blocked || b.maxWaitMs - a.maxWaitMs);
}

const headKey = (x: Session) => `${x.session}|${x.login ?? ''}|${x.host ?? ''}|${x.pid ?? ''}`;

interface Victim {
  session: number; statement: string | null; name: string | null; waitType: string | null; maxWaitMs: number; database: string | null;
  login: string | null; host: string | null; program: string | null; pid: number | null; reqStart: number | null; firstSeen: number; lastSeen: number;
  /** The session it waited on directly (the head, or another blocked session in the chain). */
  blockedBy: number;
}

const victimsOf = (c: Chain, ts: number): Victim[] => {
  const out: Victim[] = [];
  const walk = (node: ChainNode) => {
    for (const x of node.children) {
      out.push({ session: x.session, statement: x.statement, name: x.name, waitType: x.waitType, maxWaitMs: x.waitMs ?? 0, database: x.database, login: x.login,
        host: x.host, program: x.program, pid: x.pid, reqStart: x.reqStart, firstSeen: ts, lastSeen: ts, blockedBy: node.session });
      walk(x);
    }
  };
  walk(c.head);
  return out;
};

/** The same blocked request seen again: same session, and a start time within 2 s (the estimate moves a little). */
const sameRequest = (a: Victim, b: Victim) => a.session === b.session && (a.reqStart == null || b.reqStart == null || Math.abs(a.reqStart - b.reqStart) < 2000);

/** The latest snapshot of a server, as the dashboard's live view reads it. */
export interface LiveSnapshot { ts: number; intervalS: number; sessions: number; chains: Chain[] }

/**
 * Keep one blocking poll: the live snapshot, and the blocking episodes it continues, starts or ends. An episode is a
 * head blocker holding others up; it starts once a blocked session has waited minWaitMs, and ends with the first
 * poll that no longer sees it.
 */
export function recordBlocking(db: Db, t: Pick<MssqlTarget, 'id' | 'intervalS' | 'minWaitMs'>, ts: number, sessions: Session[]): Chain[] {
  const chains = buildChains(sessions);
  const live: LiveSnapshot = { ts, intervalS: t.intervalS, sessions: sessions.length, chains };
  const gap = Math.max(3 * t.intervalS * 1000, 30000);
  db.tx(() => {
    db.run('UPDATE mssql_servers SET live = ?, live_ts = ? WHERE id = ?', JSON.stringify(live), ts, t.id);
    const seen = new Set<number>();
    for (const c of chains) {
      if (c.maxWaitMs < t.minWaitMs) continue;
      const h = c.head, key = headKey(h);
      const open = db.get<EpisodeRow>('SELECT * FROM mssql_blocking WHERE server = ? AND ended IS NULL AND head_key = ? ORDER BY ts DESC LIMIT 1', t.id, key);
      const fresh = victimsOf(c, ts);
      const wt = (prev: Record<string, number>) => { for (const [k, v] of Object.entries(c.waitTypes)) prev[k] = (prev[k] ?? 0) + v; return prev; };
      const headReq = h.idle ? h.lastStart : h.reqStart;
      if (open && ts - open.last_seen <= gap) {
        const victims = parse<Victim[]>(open.victims, []);
        for (const v of fresh) {
          const same = victims.find((x) => sameRequest(x, v));
          if (same) { same.maxWaitMs = Math.max(same.maxWaitMs, v.maxWaitMs); same.lastSeen = ts; same.waitType = v.waitType ?? same.waitType; }
          else if (victims.length < 50) victims.push(v);
        }
        const worse = c.blocked > open.blocked_max || (c.blocked === open.blocked_max && c.maxWaitMs > open.wait_max_ms);
        db.run(`UPDATE mssql_blocking SET last_seen = ?, polls = polls + 1, blocked_max = MAX(blocked_max, ?), wait_max_ms = MAX(wait_max_ms, ?),
          wait_total_ms = ?, wait_types = ?, victims = ?, head_status = ?, head_idle = ?, head_open_tran = ?, head_wait_type = ?,
          head_statement = COALESCE(?, head_statement), head_req_start = COALESCE(?, head_req_start), head_last_end = COALESCE(?, head_last_end)${worse ? ', peak = ?' : ''} WHERE id = ?`,
        ts, c.blocked, c.maxWaitMs, victims.reduce((a, v) => a + v.maxWaitMs, 0), JSON.stringify(wt(parse(open.wait_types, {}))), JSON.stringify(victims),
        h.status, h.idle ? 1 : 0, h.openTran, h.waitType, h.statement, headReq, h.lastEnd, ...(worse ? [JSON.stringify(c)] : []), open.id);
        seen.add(open.id);
      } else {
        if (open) db.run('UPDATE mssql_blocking SET ended = ? WHERE id = ?', open.last_seen + t.intervalS * 1000, open.id);
        const { lastId } = db.run(`INSERT INTO mssql_blocking(server, ts, last_seen, head_key, head_session, head_login, head_host, head_program, head_pid, head_db,
          head_status, head_idle, head_open_tran, head_wait_type, head_statement, head_req_start, head_last_end, blocked_max, wait_max_ms, wait_total_ms, wait_types, peak, victims)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        t.id, ts, ts, key, h.session, h.login, h.host, h.program, h.pid, h.database, h.status, h.idle ? 1 : 0, h.openTran, h.waitType, h.statement, headReq, h.lastEnd,
        c.blocked, c.maxWaitMs, fresh.reduce((a, v) => a + v.maxWaitMs, 0), JSON.stringify(c.waitTypes), JSON.stringify(c), JSON.stringify(fresh));
        seen.add(Number(lastId));
      }
    }
    // Episodes this poll didn't see are over: they ended somewhere between their last poll and this one.
    for (const e of db.all<{ id: number; last_seen: number }>('SELECT id, last_seen FROM mssql_blocking WHERE server = ? AND ended IS NULL', t.id)) {
      if (!seen.has(e.id)) db.run('UPDATE mssql_blocking SET ended = ? WHERE id = ?', Math.min(ts, e.last_seen + t.intervalS * 1000), e.id);
    }
  });
  return chains;
}

// ---------------------------------------------------------------- waits

export type WaitCategory = 'lock' | 'io' | 'cpu' | 'memory' | 'latch' | 'network' | 'parallelism' | 'other';
export const CATEGORY_LABEL: Record<WaitCategory, string> = {
  lock: 'Locks', io: 'Disk I/O', cpu: 'CPU', memory: 'Memory', latch: 'Latches', network: 'Network (client)', parallelism: 'Parallelism', other: 'Other',
};

/**
 * Waits that are idle time, background tasks sleeping or waiting for work, not anyone's query waiting: left out, as in
 * the usual DBA scripts (Paul Randal's list).
 */
const BENIGN = new Set(`BROKER_EVENTHANDLER BROKER_RECEIVE_WAITFOR BROKER_TASK_STOP BROKER_TO_FLUSH BROKER_TRANSMITTER CHECKPOINT_QUEUE CHKPT
CLR_AUTO_EVENT CLR_MANUAL_EVENT CLR_SEMAPHORE CXCONSUMER DBMIRROR_DBM_EVENT DBMIRROR_EVENTS_QUEUE DBMIRROR_WORKER_QUEUE DBMIRRORING_CMD
DIRTY_PAGE_POLL DISPATCHER_QUEUE_SEMAPHORE EXECSYNC FSAGENT FT_IFTS_SCHEDULER_IDLE_WAIT FT_IFTSHC_MUTEX HADR_CLUSAPI_CALL
HADR_FILESTREAM_IOMGR_IOCOMPLETION HADR_LOGCAPTURE_WAIT HADR_NOTIFICATION_DEQUEUE HADR_TIMER_TASK HADR_WORK_QUEUE KSOURCE_WAKEUP
LAZYWRITER_SLEEP LOGMGR_QUEUE MEMORY_ALLOCATION_EXT ONDEMAND_TASK_QUEUE PARALLEL_REDO_DRAIN_WORKER PARALLEL_REDO_LOG_CACHE
PARALLEL_REDO_TRAN_LIST PARALLEL_REDO_WORKER_SYNC PARALLEL_REDO_WORKER_WAIT_WORK PREEMPTIVE_OS_FLUSHFILEBUFFERS
PREEMPTIVE_XE_GETTARGETSTATE PVS_PREALLOCATE PWAIT_ALL_COMPONENTS_INITIALIZED PWAIT_DIRECTLOGCONSUMER_GETNEXT
PWAIT_EXTENSIBILITY_CLEANUP_TASK QDS_PERSIST_TASK_MAIN_LOOP_SLEEP QDS_ASYNC_QUEUE QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP
QDS_SHUTDOWN_QUEUE REDO_THREAD_PENDING_WORK REQUEST_FOR_DEADLOCK_SEARCH RESOURCE_QUEUE SERVER_IDLE_CHECK SLEEP_BPOOL_FLUSH SLEEP_DBSTARTUP
SLEEP_DCOMSTARTUP SLEEP_MASTERDBREADY SLEEP_MASTERMDREADY SLEEP_MASTERUPGRADED SLEEP_MSDBSTARTUP SLEEP_SYSTEMTASK SLEEP_TASK
SLEEP_TEMPDBSTARTUP SNI_HTTP_ACCEPT SOS_WORK_DISPATCHER SP_SERVER_DIAGNOSTICS_SLEEP SQLTRACE_BUFFER_FLUSH SQLTRACE_INCREMENTAL_FLUSH_SLEEP
SQLTRACE_WAIT_ENTRIES STARTUP_DEPENDENCY_MANAGER UCS_SESSION_REGISTRATION VDI_CLIENT_OTHER WAIT_FOR_RESULTS WAITFOR WAITFOR_TASKSHUTDOWN
WAIT_XTP_RECOVERY WAIT_XTP_HOST_WAIT WAIT_XTP_OFFLINE_CKPT_NEW_LOG WAIT_XTP_CKPT_CLOSE XE_DISPATCHER_JOIN XE_DISPATCHER_WAIT XE_TIMER_EVENT
XE_LIVE_TARGET_TVF SOS_WORKER_MIGRATION BROKER_RECEIVE_WAITFOR SQLTRACE_FILE_BUFFER`.split(/\s+/));

export const isBenignWait = (type: string): boolean => BENIGN.has(type) || /^SLEEP_/.test(type);

export function waitCategory(type: string): WaitCategory {
  if (/^LCK_M_/.test(type)) return 'lock';
  if (/^PAGEIOLATCH_/.test(type) || ['WRITELOG', 'IO_COMPLETION', 'ASYNC_IO_COMPLETION', 'BACKUPIO', 'LOGBUFFER', 'WRITE_COMPLETION', 'IO_QUEUE_LIMIT', 'LOG_RATE_GOVERNOR'].includes(type)) return 'io';
  if (['SOS_SCHEDULER_YIELD', 'THREADPOOL'].includes(type)) return 'cpu';
  if (/^CX/.test(type) || type === 'EXCHANGE' || /^HTDELETE|^HTBUILD|^HTREPARTITION|^BMP/.test(type)) return 'parallelism';
  if (['RESOURCE_SEMAPHORE', 'RESOURCE_SEMAPHORE_QUERY_COMPILE', 'CMEMTHREAD', 'SOS_VIRTUALMEMORY_LOW', 'RESERVED_MEMORY_ALLOCATION_EXT', 'MEMORY_GRANT_UPDATE'].includes(type)) return 'memory';
  if (/^PAGELATCH_/.test(type) || /^LATCH_/.test(type)) return 'latch';
  if (type === 'ASYNC_NETWORK_IO' || type === 'NET_WAITFOR_PACKET') return 'network';
  return 'other';
}

/** What common wait types mean, in a line. */
export const WAIT_HELP: Record<string, string> = {
  LCK_M_S: 'waiting to read a row or page another session has locked for writing',
  LCK_M_U: 'waiting to update a row another session holds a lock on',
  LCK_M_X: 'waiting for an exclusive lock: another session is reading or changing the same rows',
  LCK_M_IX: 'waiting to lock a page or table another session has locked',
  LCK_M_IS: 'waiting to read under a page or table lock another session holds',
  LCK_M_SCH_S: 'waiting for a schema change (ALTER, index rebuild) on the table to finish',
  LCK_M_SCH_M: 'a schema change waiting for queries on the table to finish',
  LCK_M_RS_S: 'a serializable range lock (SERIALIZABLE isolation) waiting on another session',
  LCK_M_RIn_NL: 'a serializable insert waiting on another session\'s range lock',
  PAGEIOLATCH_SH: 'reading data pages from disk: data not in memory, or slow storage',
  PAGEIOLATCH_EX: 'reading data pages from disk to change them',
  PAGEIOLATCH_UP: 'reading pages from disk (often allocation pages)',
  WRITELOG: 'committing: waiting for the transaction log to be written to disk',
  IO_COMPLETION: 'disk I/O outside data pages (sorts and hashes spilling, log reads)',
  ASYNC_IO_COMPLETION: 'large disk I/O (backups, file growth)',
  BACKUPIO: 'a backup waiting on its disk or network target',
  SOS_SCHEDULER_YIELD: 'queries taking turns on the CPU: busy CPUs, or scans doing a lot of work',
  THREADPOOL: 'no worker threads free: too many concurrent requests, or blocked ones holding workers',
  CXPACKET: 'parallel queries: threads waiting for each other',
  CXSYNC_PORT: 'parallel queries: threads synchronizing',
  RESOURCE_SEMAPHORE: 'waiting for memory to run a query (sort or hash memory grant)',
  RESOURCE_SEMAPHORE_QUERY_COMPILE: 'waiting for memory to compile a query: many compilations at once',
  CMEMTHREAD: 'contention on a shared memory object',
  PAGELATCH_EX: 'contention on in-memory pages, often tempdb or an index\'s last page (sequential inserts)',
  PAGELATCH_SH: 'contention reading in-memory pages, often tempdb allocation pages',
  PAGELATCH_UP: 'contention on allocation pages, usually tempdb',
  ASYNC_NETWORK_IO: 'results waiting for the app to read them: the app reads slowly, or fetches far more rows than it uses',
  OLEDB: 'calls to linked servers, or DMVs read through OLE DB',
  PREEMPTIVE_OS_WRITEFILEGATHER: 'zeroing a file as it grows (log or data file autogrowth)',
  HADR_SYNC_COMMIT: 'an availability group commit waiting for the secondary replica',
};

export interface WaitSample { type: string; tasks: number; waitMs: number; signalMs: number }
export interface WaitBase { ts: number; startedAt: number | null; values: Map<string, WaitSample> }

export const parseWaits = (rows: DmvRow[]): WaitSample[] =>
  rows.map((r) => ({ type: String(r.wait_type ?? ''), tasks: n(r.tasks) ?? 0, waitMs: n(r.wait_ms) ?? 0, signalMs: n(r.signal_ms) ?? 0 })).filter((w) => w.type);

/**
 * What each wait type added since the previous sample. Counters only grow, so a counter that went down means the
 * server restarted or someone cleared the stats (DBCC SQLPERF): that sample only becomes the new base.
 */
export function waitDeltas(prev: WaitBase | null, cur: WaitSample[], ts: number, startedAt: number | null): { base: WaitBase; deltas: WaitSample[] | null; intervalMs: number; reset: boolean } {
  const base: WaitBase = { ts, startedAt, values: new Map(cur.map((w) => [w.type, w])) };
  if (!prev) return { base, deltas: null, intervalMs: 0, reset: false };
  const restarted = startedAt != null && prev.startedAt != null && Math.abs(startedAt - prev.startedAt) > 5000;
  const deltas: WaitSample[] = [];
  let down = false;
  for (const w of cur) {
    const p = prev.values.get(w.type) ?? { type: w.type, tasks: 0, waitMs: 0, signalMs: 0 };
    const d = { type: w.type, tasks: w.tasks - p.tasks, waitMs: w.waitMs - p.waitMs, signalMs: w.signalMs - p.signalMs };
    if (d.waitMs < 0 || d.tasks < 0) { down = true; break; }
    if (d.waitMs > 0 && !isBenignWait(w.type)) deltas.push(d);
  }
  // A type that disappeared (its counter went back to zero) is a clear too.
  if (!down) for (const t of prev.values.keys()) if (!base.values.has(t) && (prev.values.get(t)!.waitMs > 0)) { down = true; break; }
  if (restarted || down) return { base, deltas: null, intervalMs: 0, reset: true };
  return { base, deltas, intervalMs: ts - prev.ts, reset: false };
}

export function recordWaits(db: Db, server: string, ts: number, intervalMs: number, deltas: WaitSample[]): void {
  db.tx(() => {
    db.run('INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, ?, ?, 0, 0, 0, ?)', ts, server, '', intervalMs);
    for (const d of deltas) {
      db.run('INSERT INTO mssql_waits(ts, server, wait_type, wait_ms, signal_ms, tasks, interval_ms) VALUES(?, ?, ?, ?, ?, ?, ?)',
        ts, server, d.type, Math.round(d.waitMs), Math.round(d.signalMs), Math.round(d.tasks), intervalMs);
    }
  });
}

// ---------------------------------------------------------------- status

export interface ServerStatus {
  ok: boolean; error: string | null; checkedAt: number; lastOk: number | null; info: ServerInfo | null;
}

export function saveStatus(db: Db, id: string, st: ServerStatus): void {
  db.run('UPDATE mssql_servers SET status = ? WHERE id = ?', JSON.stringify(st), id);
}

// ---------------------------------------------------------------- reading: linking sessions to requests

export interface Link {
  service: string; instance: string | null;
  /** The request (or job) whose statement ran on this session, when its span was found. */
  execution: { id: number; traceId: string; operation: string; kind: string; spanName: string; statement: string | null; start: number; duration: number } | null;
  /** True when the span's statement has the same shape as the one SQL Server reported. */
  sameStatement: boolean;
  /** Why the request wasn't found, when only the app was. */
  note: string | null;
}

interface LinkInput { session: number; host: string | null; pid: number | null; at: number | null; statement: string | null; running: boolean }

/** The app instance a session belongs to: the SDK's default instance id is "host:pid", which SQL Server keeps for each session. */
function appOf(db: Db, host: string | null, pid: number | null): { service: string; instance: string } | null {
  if (!host || !pid) return null;
  const instance = `${host}:${pid}`;
  const r = db.get<{ id: string }>('SELECT id FROM services WHERE instances LIKE ? ORDER BY last_seen DESC LIMIT 1', `%${JSON.stringify(instance)}%`);
  return r ? { service: r.id, instance } : null;
}

/**
 * The request whose statement ran on this session at about this time: a SQL Server query span with the session's ID
 * that started within a few seconds of when SQL Server says the request started (the two clocks differ a little). For
 * an idle session holding a transaction, `at` is when its last request started: the request that left it open.
 */
export function linkSession(db: Db, x: LinkInput, now = Date.now()): Link | null {
  const app = appOf(db, x.host, x.pid);
  if (x.at != null) {
    const tol = 3000;
    const rows = db.all<{ id: number; trace_id: string; service: string; name: string; tname: string; kind: string; statement: string | null; start: number; duration: number; instance: string | null }>(
      `SELECT t.id, t.trace_id, s.service, s.name, t.name tname, t.kind, s.statement, s.ts + COALESCE(s.start, 0) start, s.duration, t.instance
       FROM spans s JOIN traces t ON t.id = s.trace_row
       WHERE s.session_id = ? AND s.ts BETWEEN ? AND ? AND s.kind = 'db' AND (s.system = 'mssql' OR s.system IS NULL)`,
      x.session, x.at - 15 * 60000, x.at + tol);
    let best: (typeof rows)[number] | null = null, bestScore = Infinity;
    for (const r of rows) {
      const off = Math.abs(r.start - x.at);
      if (off > tol) continue;
      // The same app instance comes first, then the same statement, then the closest start.
      const score = off + (app && r.instance !== app.instance ? 10000 : 0) + (x.statement && r.statement !== x.statement ? 1000 : 0);
      if (score < bestScore) { best = r; bestScore = score; }
    }
    if (best) {
      return {
        service: best.service, instance: best.instance,
        execution: { id: best.id, traceId: best.trace_id, operation: best.tname, kind: best.kind, spanName: best.name, statement: best.statement, start: best.start, duration: best.duration },
        sameStatement: !!x.statement && best.statement === x.statement, note: null,
      };
    }
  }
  if (!app) return null;
  return {
    service: app.service, instance: app.instance, execution: null, sameStatement: false,
    note: x.running ? 'Its request shows up here once the query finishes and the app sends it.' : 'No request with a span on this session was kept (not sampled, or sent by an SDK before 0.22.0).',
  };
}

const linkNode = (db: Db, x: Session, now: number): Link | null =>
  linkSession(db, { session: x.session, host: x.host, pid: x.pid, at: x.idle ? x.lastStart : x.reqStart, statement: x.statement, running: !x.idle }, now);

export interface LinkedNode extends ChainNode { link: Link | null; children: LinkedNode[] }
const linkTree = (db: Db, node: ChainNode, now: number): LinkedNode => ({ ...node, link: linkNode(db, node, now), children: node.children.map((c) => linkTree(db, c, now)) });

// ---------------------------------------------------------------- reading: the dashboard and MCP

const STALE = (intervalS: number) => Math.max(3 * intervalS * 1000, 60000);

export interface ServerView {
  id: string; name: string; host: string; port: number; user: string; database: string | null; encrypt: boolean; trustServerCertificate: boolean;
  intervalS: number; waitsS: number; minWaitMs: number; enabled: boolean; source: 'ui' | 'env'; demo: boolean;
  /** Whether a password is stored (it is never sent back). */
  hasPassword: boolean;
  status: ServerStatus | null; product: string; liveTs: number | null;
  state: 'ok' | 'error' | 'stale' | 'paused' | 'starting';
}

/** The configured servers and how collection is going (passwords left out). */
export function servers(db: Db, now = Date.now()): ServerView[] {
  return db.all<ServerRow>('SELECT * FROM mssql_servers ORDER BY name').map((r) => {
    const t = targetOf(r);
    const st = parse<ServerStatus | null>(r.status, null);
    const state: ServerView['state'] = !t.enabled ? 'paused' : t.demo ? 'ok' : !st ? 'starting' : !st.ok ? 'error'
      : r.live_ts != null && now - r.live_ts > STALE(t.intervalS) ? 'stale' : 'ok';
    const { password, ...rest } = t;
    return { ...rest, hasPassword: !!password, status: st, product: productName(st?.info?.version), liveTs: r.live_ts, state };
  });
}

/** One server's own view, with the password left out. */
export const publicTarget = (db: Db, id: string): ServerView | null => servers(db).find((x) => x.id === id) ?? null;

const pickServer = (db: Db, id?: string | null): ServerRow | null =>
  (id ? db.get<ServerRow>('SELECT * FROM mssql_servers WHERE id = ?', id) : null) ?? db.get<ServerRow>('SELECT * FROM mssql_servers ORDER BY enabled DESC, name LIMIT 1') ?? null;

export interface LiveView {
  server: string | null; ts: number | null; stale: boolean; intervalS: number;
  chains: Array<Omit<Chain, 'head'> & { head: LinkedNode }>;
  blockedNow: number; maxWaitMs: number;
  /** What the wait types in it mean. */
  help: Record<string, string>;
}

/** WAIT_HELP for the wait types in these chains. */
const helpFor = (chains: Array<{ head: ChainNode }>): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (x: ChainNode) => { if (x.waitType && WAIT_HELP[x.waitType]) out[x.waitType] = WAIT_HELP[x.waitType]; x.children.forEach(walk); };
  chains.forEach((c) => walk(c.head));
  return out;
};

/** Who blocks whom right now (as of the latest poll), each session tied to its app and request where found. */
export function live(db: Db, q: { server?: string | null; now?: number } = {}): LiveView {
  const now = q.now ?? Date.now();
  const r = pickServer(db, q.server);
  const snap = parse<LiveSnapshot | null>(r?.live, null);
  if (!r || !snap) return { server: r?.id ?? null, ts: null, stale: false, intervalS: r?.interval_s ?? 15, chains: [], blockedNow: 0, maxWaitMs: 0, help: {} };
  const stale = !r.demo && now - snap.ts > STALE(r.interval_s);
  const chains = stale ? [] : snap.chains.map((c) => ({ ...c, head: linkTree(db, c.head, now) }));
  return {
    server: r.id, ts: snap.ts, stale, intervalS: r.interval_s, chains,
    blockedNow: chains.reduce((a, c) => a + c.blocked, 0), maxWaitMs: chains.reduce((a, c) => Math.max(a, c.maxWaitMs), 0), help: helpFor(chains),
  };
}

interface EpisodeRow {
  id: number; server: string; ts: number; last_seen: number; ended: number | null; polls: number; head_key: string;
  head_session: number; head_login: string | null; head_host: string | null; head_program: string | null; head_pid: number | null; head_db: string | null;
  head_status: string | null; head_idle: number | null; head_open_tran: number | null; head_wait_type: string | null; head_statement: string | null;
  head_req_start: number | null; head_last_end: number | null; blocked_max: number; wait_max_ms: number; wait_total_ms: number;
  wait_types: string | null; peak: string | null; victims: string | null;
}

export interface Episode {
  id: number; server: string;
  /** When it began: the first held-up request's start (polls see blocking late), and the poll that first saw it. */
  start: number; firstPoll: number; lastSeen: number; end: number | null; ongoing: boolean;
  /** From when it began to the last poll that saw it (a lower bound: it ended before the next poll). */
  durationMs: number; polls: number;
  head: {
    session: number; login: string | null; host: string | null; program: string | null; pid: number | null; database: string | null;
    status: string | null; idle: boolean; openTran: number; waitType: string | null; statement: string | null; name: string | null; link: Link | null;
  };
  blockedMax: number; victims: number; waitMaxMs: number; waitTotalMs: number; waitTypes: Record<string, number>;
}

function episodeOf(db: Db, r: EpisodeRow, intervalS: number, now: number): Episode {
  const victims = parse<Victim[]>(r.victims, []);
  const starts = victims.map((v) => v.reqStart).filter((x): x is number => x != null && x <= r.ts);
  const began = Math.min(r.ts, ...starts);
  void intervalS;
  return {
    id: r.id, server: r.server, start: began, firstPoll: r.ts, lastSeen: r.last_seen, end: r.ended, ongoing: r.ended == null,
    durationMs: Math.max(r.last_seen - began, 0), polls: r.polls,
    head: {
      session: r.head_session, login: r.head_login, host: r.head_host, program: r.head_program, pid: r.head_pid, database: r.head_db, status: r.head_status,
      idle: !!r.head_idle, openTran: r.head_open_tran ?? 0, waitType: r.head_wait_type, statement: r.head_statement, name: r.head_statement ? sqlName(r.head_statement) : null,
      link: linkSession(db, { session: r.head_session, host: r.head_host, pid: r.head_pid, at: r.head_req_start, statement: r.head_statement, running: !r.head_idle && r.ended == null }, now),
    },
    blockedMax: r.blocked_max, victims: victims.length, waitMaxMs: r.wait_max_ms, waitTotalMs: r.wait_total_ms, waitTypes: parse(r.wait_types, {}),
  };
}

/** Blocking episodes that overlap the window, newest first. */
export function blocking(db: Db, q: { server?: string | null; from: number; to: number; limit?: number; now?: number }): Episode[] {
  const r = pickServer(db, q.server);
  if (!r) return [];
  const rows = db.all<EpisodeRow>(`SELECT * FROM mssql_blocking WHERE server = ? AND ts <= ? AND COALESCE(ended, last_seen) >= ? ORDER BY ts DESC LIMIT ?`,
    r.id, q.to, q.from, Math.min(q.limit ?? 200, 1000));
  return rows.map((x) => episodeOf(db, x, r.interval_s, q.now ?? Date.now()));
}

export interface VictimView extends Victim { link: Link | null }
export interface EpisodeDetail extends Episode { peak: (Omit<Chain, 'head'> & { head: LinkedNode }) | null; victimList: VictimView[]; help: Record<string, string> }

/** One episode: the chain at its worst and every session it held up, each tied to its request where found. */
export function blockingEpisode(db: Db, id: number, now = Date.now()): EpisodeDetail | null {
  const r = db.get<EpisodeRow>('SELECT * FROM mssql_blocking WHERE id = ?', id);
  if (!r) return null;
  const server = db.get<{ interval_s: number }>('SELECT interval_s FROM mssql_servers WHERE id = ?', r.server);
  const peak = parse<Chain | null>(r.peak, null);
  return {
    ...episodeOf(db, r, server?.interval_s ?? 15, now),
    peak: peak ? { ...peak, head: linkTree(db, peak.head, now) } : null,
    help: Object.fromEntries(Object.keys(parse<Record<string, number>>(r.wait_types, {})).filter((k) => WAIT_HELP[k]).map((k) => [k, WAIT_HELP[k]])),
    victimList: parse<Victim[]>(r.victims, []).sort((a, b) => b.maxWaitMs - a.maxWaitMs).map((v) => ({
      ...v, link: linkSession(db, { session: v.session, host: v.host, pid: v.pid, at: v.reqStart, statement: v.statement, running: r.ended == null && v.lastSeen === r.last_seen }, now),
    })),
  };
}

export interface WaitsView {
  server: string | null; bucketMs: number;
  /** Per bucket and category: tasks waiting on average (wait ms per ms), null where nothing was collected. */
  series: Array<{ t: number } & Partial<Record<WaitCategory, number | null>>>;
  categories: Array<{ category: WaitCategory; label: string; waitMs: number; share: number; prevWaitMs: number | null }>;
  types: Array<{ type: string; category: WaitCategory; help: string | null; waitMs: number; signalMs: number; tasks: number; share: number; avgMs: number | null; signalShare: number; prevWaitMs: number | null }>;
  /** Signal waits (ready to run, waiting for a CPU) as a share of all waiting: high means CPU pressure. */
  signalShare: number;
  totalWaitMs: number; coveredMs: number;
}

/**
 * What the server waited on in the window. A wait's resource time goes to its category (a lock, disk, memory…), and
 * its signal time (the resource was ready, the task waited for a CPU) goes to CPU.
 */
export function waits(db: Db, q: { server?: string | null; from: number; to: number }): WaitsView {
  const r = pickServer(db, q.server);
  const span = Math.max(60000, q.to - q.from);
  const bucketMs = Math.max(60000, Math.ceil(span / 120 / 60000) * 60000);
  const empty: WaitsView = { server: r?.id ?? null, bucketMs, series: [], categories: [], types: [], signalShare: 0, totalWaitMs: 0, coveredMs: 0 };
  if (!r) return empty;
  const rows = db.all<{ ts: number; wait_type: string; wait_ms: number; signal_ms: number; tasks: number; interval_ms: number }>(
    'SELECT ts, wait_type, wait_ms, signal_ms, tasks, interval_ms FROM mssql_waits WHERE server = ? AND ts > ? AND ts <= ? ORDER BY ts', r.id, q.from, q.to);
  const cats: WaitCategory[] = ['lock', 'io', 'cpu', 'memory', 'latch', 'network', 'parallelism', 'other'];
  const buckets = new Map<number, { covered: number; v: Record<WaitCategory, number> }>();
  const first = Math.floor(q.from / bucketMs) * bucketMs;
  for (let t = first; t <= q.to; t += bucketMs) buckets.set(t, { covered: 0, v: Object.fromEntries(cats.map((c) => [c, 0])) as Record<WaitCategory, number> });
  const types = new Map<string, { waitMs: number; signalMs: number; tasks: number }>();
  let covered = 0, total = 0, signal = 0;
  for (const w of rows) {
    const b = buckets.get(Math.floor(w.ts / bucketMs) * bucketMs);
    if (!w.wait_type) { covered += w.interval_ms; if (b) b.covered += w.interval_ms; continue; }
    const cat = waitCategory(w.wait_type);
    if (b) { b.v[cat] += w.wait_ms - w.signal_ms; b.v.cpu += w.signal_ms; }
    const x = types.get(w.wait_type) ?? { waitMs: 0, signalMs: 0, tasks: 0 };
    x.waitMs += w.wait_ms; x.signalMs += w.signal_ms; x.tasks += w.tasks;
    types.set(w.wait_type, x);
    total += w.wait_ms; signal += w.signal_ms;
  }
  // The same length of time just before, to say what changed.
  const span2 = q.to - q.from;
  const prev = new Map(db.all<{ wait_type: string; w: number }>(
    "SELECT wait_type, SUM(wait_ms) w FROM mssql_waits WHERE server = ? AND ts > ? AND ts <= ? AND wait_type <> '' GROUP BY wait_type", r.id, q.from - span2, q.from).map((x) => [x.wait_type, x.w]));
  const prevCovered = db.get<{ c: number | null }>("SELECT SUM(interval_ms) c FROM mssql_waits WHERE server = ? AND ts > ? AND ts <= ? AND wait_type = ''", r.id, q.from - span2, q.from)?.c ?? 0;
  // Only compare with a window that was mostly collected too (not the first minutes after the collector started).
  const hadPrev = prevCovered > 0 && prevCovered >= 0.5 * covered;
  const catTotals = Object.fromEntries(cats.map((c) => [c, 0])) as Record<WaitCategory, number>;
  const prevCats = Object.fromEntries(cats.map((c) => [c, 0])) as Record<WaitCategory, number>;
  for (const [type, x] of types) { catTotals[waitCategory(type)] += x.waitMs - x.signalMs; catTotals.cpu += x.signalMs; }
  for (const [type, w] of prev) prevCats[waitCategory(type)] += w;
  return {
    server: r.id, bucketMs,
    series: [...buckets.entries()].map(([t, b]) => ({ t, ...Object.fromEntries(cats.map((c) => [c, b.covered ? +(b.v[c] / b.covered).toFixed(3) : null])) })),
    categories: cats.map((c) => ({ category: c, label: CATEGORY_LABEL[c], waitMs: catTotals[c], share: total ? (catTotals[c] / total) * 100 : 0, prevWaitMs: hadPrev ? prevCats[c] : null }))
      .filter((c) => c.waitMs > 0 || (c.prevWaitMs ?? 0) > 0).sort((a, b) => b.waitMs - a.waitMs),
    types: [...types.entries()].map(([type, x]) => ({
      type, category: waitCategory(type), help: WAIT_HELP[type] ?? null, waitMs: x.waitMs, signalMs: x.signalMs, tasks: x.tasks,
      share: total ? (x.waitMs / total) * 100 : 0, avgMs: x.tasks ? x.waitMs / x.tasks : null, signalShare: x.waitMs ? (x.signalMs / x.waitMs) * 100 : 0,
      prevWaitMs: hadPrev ? prev.get(type) ?? 0 : null,
    })).sort((a, b) => b.waitMs - a.waitMs).slice(0, 50),
    signalShare: total ? (signal / total) * 100 : 0, totalWaitMs: total, coveredMs: covered,
  };
}

export interface Summary {
  server: string | null; blockedNow: number; maxWaitNowMs: number; episodes: number; blockedTimeMs: number; worstWaitMs: number;
  /** Deadlocks in the window (0.22.2). */
  deadlocks: number;
  topCategory: { category: WaitCategory; label: string; share: number } | null;
}

/** The numbers at the top of the SQL Server page. */
export function summary(db: Db, q: { server?: string | null; from: number; to: number; now?: number }): Summary {
  const r = pickServer(db, q.server);
  if (!r) return { server: null, blockedNow: 0, maxWaitNowMs: 0, episodes: 0, blockedTimeMs: 0, worstWaitMs: 0, deadlocks: 0, topCategory: null };
  const now = q.now ?? Date.now();
  const snap = parse<LiveSnapshot | null>(r.live, null);
  const fresh = snap && (r.demo || now - snap.ts <= STALE(r.interval_s));
  const e = db.get<{ n: number; t: number | null; w: number | null }>(
    'SELECT COUNT(*) n, SUM(wait_total_ms) t, MAX(wait_max_ms) w FROM mssql_blocking WHERE server = ? AND ts <= ? AND COALESCE(ended, last_seen) >= ?', r.id, q.to, q.from);
  const w = waits(db, q);
  const top = w.categories[0];
  return {
    server: r.id, blockedNow: fresh ? snap!.chains.reduce((a, c) => a + c.blocked, 0) : 0, maxWaitNowMs: fresh ? snap!.chains.reduce((a, c) => Math.max(a, c.maxWaitMs), 0) : 0,
    episodes: e?.n ?? 0, blockedTimeMs: e?.t ?? 0, worstWaitMs: e?.w ?? 0,
    deadlocks: db.get<{ n: number }>('SELECT COUNT(*) n FROM mssql_deadlocks WHERE server = ? AND ts > ? AND ts <= ?', r.id, q.from, q.to)?.n ?? 0,
    topCategory: top && top.waitMs > 0 ? { category: top.category, label: top.label, share: top.share } : null,
  };
}

/** The episodes a request's statements were caught in (as a blocked session or as the head blocker), for its page. */
export function blockingForExecution(db: Db, executionId: number): Array<{ id: number; server: string; role: 'blocked' | 'blocker'; session: number; start: number; waitMs: number | null; waitType: string | null }> {
  const spans = db.all<{ session_id: number; start: number; duration: number }>(
    "SELECT session_id, ts + COALESCE(start, 0) start, duration FROM spans WHERE trace_row = ? AND session_id IS NOT NULL AND kind = 'db'", executionId);
  if (!spans.length) return [];
  const lo = Math.min(...spans.map((x) => x.start)), hi = Math.max(...spans.map((x) => x.start + x.duration));
  const out: ReturnType<typeof blockingForExecution> = [];
  for (const e of db.all<EpisodeRow>('SELECT * FROM mssql_blocking WHERE ts <= ? AND COALESCE(ended, last_seen) >= ?', hi + 30000, lo - 30000)) {
    const near = (session: number, at: number | null) => spans.some((sp) => sp.session_id === session && at != null && Math.abs(sp.start - at) <= 3000);
    for (const v of parse<Victim[]>(e.victims, [])) if (near(v.session, v.reqStart)) out.push({ id: e.id, server: e.server, role: 'blocked', session: v.session, start: e.ts, waitMs: v.maxWaitMs, waitType: v.waitType });
    if (near(e.head_session, e.head_req_start)) out.push({ id: e.id, server: e.server, role: 'blocker', session: e.head_session, start: e.ts, waitMs: e.wait_max_ms, waitType: null });
  }
  return out;
}
