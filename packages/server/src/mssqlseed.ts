// The demo's SQL Server (0.22.0): reports-api's database as the collector would have seen it over the last day. The
// blocking comes from the requests the demo generated (seed.ts: exports holding a transaction open while sales reports
// wait), replayed as the polls that would have caught it, through the same code a real poll goes through; the wait
// stats are a day of one-minute samples shaped like the demo's traffic, with lock waits where the blocking was.
import type { Db } from './db.js';
import { recordDeadlocks } from './mssqldeadlock.js';
import { parseSessions, recordBlocking, recordWaits, saveStatus, saveTarget, toTarget, target as getTarget, type DmvRow, type WaitSample } from './mssql.js';

export interface BlockingScenario {
  /** The export's session, when its INSERT ran, and when it committed (null: it never did, still blocking now). */
  head: number; headStart: number; headEnd: number; commitAt: number | null;
  readers: Array<{ session: number; start: number; end: number | null; statement: string }>;
}

const HOST = 'reports-api-5f8c', PID = 1, PROGRAM = 'Core Microsoft SqlClient Data Provider', LOGIN = 'reports_app', DB = 'Reports';
/** The statements as SQL Server holds them: EF Core's parameter names, which the collector takes out again. */
const EXPORT_TEXT = '(@p0 int,@p1 nvarchar(16),@p2 nvarchar(256))SET IMPLICIT_TRANSACTIONS OFF; SET NOCOUNT ON; INSERT INTO [dbo].[Exports] ([ReportId], [Format], [RequestedBy]) VALUES (@p0, @p1, @p2);';
const salesText = (shaped: string) => {
  let i = 0;
  return shaped.replace(/\?/g, () => `@__p_${i++}`);
};

let r = 7;
const rnd = (): number => { r = (r * 1664525 + 1013904223) % 4294967296; return r / 4294967296; };

/** A deadlock the demo generated: its two sides, each with its two statements (the second is where it waited). */
export interface DeadlockScenario {
  ts: number;
  sides: Array<{ session: number; victim: boolean; batchStart: number; firstStart: number; first: string; second: string; op: string; waitMs: number }>;
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Server-local time as the reports write it (the demo server runs on UTC). */
const local = (ms: number) => new Date(ms).toISOString().replace('Z', '').slice(0, 23);
const efText = (shaped: string) => { let i = 0; const body = shaped.replace(/\?/g, () => `@p${i++}`); return `(${Array.from({ length: i }, (_, k) => `@p${k} int`).join(',')})SET NOCOUNT ON;\n${body};`; };

/** The deadlock report system_health would have written for a demo deadlock. */
export function deadlockReport(sc: DeadlockScenario): string {
  const [a, b] = sc.sides;
  const pid = (x: { session: number }) => `process${x.session.toString(16)}a2c4e8c8`;
  const proc = (x: DeadlockScenario['sides'][number], waitRes: string, mode: string) =>
    `<process id="${pid(x)}" taskpriority="0" logused="${300 + x.session}" waitresource="${waitRes}" waittime="${x.waitMs}" ownerId="${880000 + x.session}" transactionname="user_transaction" lasttranstarted="${local(x.firstStart)}" lockMode="${mode}" status="suspended" spid="${x.session}" sbid="0" ecid="0" priority="0" trancount="2" lastbatchstarted="${local(x.batchStart)}" lastbatchcompleted="${local(x.batchStart - 2)}" clientapp="Core Microsoft SqlClient Data Provider" hostname="reports-api-5f8c" hostpid="1" loginname="reports_app" isolationlevel="read committed (2)" currentdb="7" currentdbname="Reports"><executionStack><frame procname="adhoc" line="2" stmtstart="58">unknown</frame></executionStack><inputbuf>${xmlEsc(efText(x.second))}</inputbuf></process>`;
  const reports = 'KEY: 7:72057594046316544 (1b7a3e0f2c9d)', exports = 'KEY: 7:72057594046382080 (9c2e44a1b7f0)';
  return `<event name="xml_deadlock_report" package="sqlserver" timestamp="${new Date(sc.ts).toISOString()}"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="${pid(a.victim ? a : b)}"/></victim-list><process-list>`
    + proc(a, exports, 'X') + proc(b, reports, 'X')
    + `</process-list><resource-list>`
    + `<keylock hobtid="72057594046316544" dbid="7" objectname="Reports.dbo.Reports" indexname="PK_Reports" id="lockR${a.session}" mode="X"><owner-list><owner id="${pid(a)}" mode="X"/></owner-list><waiter-list><waiter id="${pid(b)}" mode="X" requestType="wait"/></waiter-list></keylock>`
    + `<keylock hobtid="72057594046382080" dbid="7" objectname="Reports.dbo.Exports" indexname="IX_Exports_ReportId" id="lockE${b.session}" mode="X"><owner-list><owner id="${pid(b)}" mode="X"/></owner-list><waiter-list><waiter id="${pid(a)}" mode="X" requestType="wait"/></waiter-list></keylock>`
    + `</resource-list></deadlock></value></data></event>`;
}

export function seedSqlServer(db: Db, scenarios: BlockingScenario[], deadlockScenarios: DeadlockScenario[] = [], now = Date.now()): void {
  if (getTarget(db, 'sql-reports')) return;
  r = 7;
  const t = toTarget({ name: 'sql-reports', host: 'sql-reports.internal', port: 1433, user: 'obzerver', password: '', database: 'master', trustServerCertificate: true, demo: true });
  saveTarget(db, t);
  saveStatus(db, t.id, {
    ok: true, error: null, checkedAt: now, lastOk: now,
    info: { version: '16.0.4135.4', productLevel: 'RTM', edition: 'Standard Edition (64-bit)', engineEdition: 2, serverName: 'SQL-REPORTS', login: 'obzerver', database: 'master',
      cpus: 8, startedAt: now - 12 * 86400e3, canViewState: true, sysadmin: false, writeAccess: [] },
  });
  db.run('UPDATE mssql_servers SET created = ? WHERE id = ?', now - 30 * 86400e3, t.id);

  // Blocking: each scenario as the polls (every 15 s) that fell inside it, then one that no longer sees it.
  const step = t.intervalS * 1000;
  const sorted = [...scenarios].sort((a, b) => a.headStart - b.headStart);
  for (const sc of sorted) {
    const until = sc.commitAt ?? now;
    const rowsAt = (p: number): DmvRow[] => {
      const waiting = sc.readers.filter((x) => x.start <= p && (x.end == null || x.end > p));
      if (!waiting.length) return [];
      return [
        { session_id: sc.head, blocked_by: 0, status: 'sleeping', database_name: DB, login_name: LOGIN, host_name: HOST, program_name: PROGRAM, host_process_id: PID, open_tran: 1,
          last_start_ago_ms: String(Math.round(p - sc.headStart)), last_end_ago_ms: String(Math.round(p - sc.headEnd)), statement: EXPORT_TEXT, idle: 1 },
        ...waiting.map((x) => ({
          session_id: x.session, blocked_by: sc.head, wait_type: 'LCK_M_S', wait_ms: Math.max(0, Math.round(p - x.start - 3)), wait_resource: 'KEY: 7:72057594046185472 (e2f8a1c03b77)',
          command: 'SELECT', status: 'suspended', database_name: DB, login_name: LOGIN, host_name: HOST, program_name: PROGRAM, host_process_id: PID, open_tran: 0,
          running_ms: String(Math.round(p - x.start)), last_start_ago_ms: String(Math.round(p - x.start)), last_end_ago_ms: String(Math.round(p - x.start + 900)), statement: salesText(x.statement), idle: 0,
        })),
      ];
    };
    let p = Math.ceil(sc.headStart / step) * step;
    for (; p < until; p += step) recordBlocking(db, t, p, parseSessions(rowsAt(p), p));
    if (sc.commitAt != null) recordBlocking(db, t, p, []);
  }
  // The latest poll is now: the abandoned export (if the run made one) is still holding the readers up.
  const live = sorted.find((x) => x.commitAt == null);
  if (live) {
    const rows: DmvRow[] = [];
    const p = now;
    rows.push({ session_id: live.head, blocked_by: 0, status: 'sleeping', database_name: DB, login_name: LOGIN, host_name: HOST, program_name: PROGRAM, host_process_id: PID, open_tran: 1,
      last_start_ago_ms: String(Math.round(p - live.headStart)), last_end_ago_ms: String(Math.round(p - live.headEnd)), statement: EXPORT_TEXT, idle: 1 });
    for (const x of live.readers) {
      rows.push({ session_id: x.session, blocked_by: live.head, wait_type: 'LCK_M_S', wait_ms: Math.round(p - x.start - 3), wait_resource: 'KEY: 7:72057594046185472 (e2f8a1c03b77)', command: 'SELECT',
        status: 'suspended', database_name: DB, login_name: LOGIN, host_name: HOST, program_name: PROGRAM, host_process_id: PID, open_tran: 0,
        running_ms: String(Math.round(p - x.start)), last_start_ago_ms: String(Math.round(p - x.start)), last_end_ago_ms: String(Math.round(p - x.start + 1200)), statement: salesText(x.statement), idle: 0 });
    }
    recordBlocking(db, t, p, parseSessions(rows, p));
  } else {
    recordBlocking(db, t, now, []);
  }

  // Deadlocks: the reports system_health would have kept, read the way the collector reads them.
  recordDeadlocks(db, t.id, deadlockScenarios.map((sc) => ({ event_xml: deadlockReport(sc), tz_offset_min: 0 })));

  // Wait stats: a sample a minute for the last day.
  const lockMs = (from: number, to: number) => {
    let ms = 0;
    for (const sc of sorted) for (const x of sc.readers) ms += Math.max(0, Math.min(to, x.end ?? now) - Math.max(from, x.start));
    return ms;
  };
  const MIN = 60000;
  for (let m = Math.floor((now - 24 * 3600e3) / MIN) * MIN + MIN; m <= now; m += MIN) {
    const hour = new Date(m).getUTCHours() + new Date(m).getUTCMinutes() / 60;
    const load = 0.45 + 0.55 * Math.max(0, Math.sin(((hour - 6) / 24) * 2 * Math.PI)); // busiest in the afternoon (UTC)
    const jitter = () => 0.8 + rnd() * 0.4;
    // The nightly reconciliation (02:00–02:40 UTC) scans Orders: disk reads, parallelism, memory grants.
    const nightly = hour >= 2 && hour < 2.67;
    const w = (type: string, waitMs: number, signalShare: number, avg: number): WaitSample => ({ type, waitMs: Math.round(waitMs), signalMs: Math.round(waitMs * signalShare), tasks: Math.max(1, Math.round(waitMs / avg)) });
    const locks = lockMs(m - MIN, m);
    const samples: WaitSample[] = [
      w('WRITELOG', 36000 * load * jitter(), 0.03, 1.4),
      w('PAGEIOLATCH_SH', (nightly ? 150000 : 22000 * load) * jitter(), 0.02, nightly ? 9 : 4),
      w('SOS_SCHEDULER_YIELD', 27000 * load * jitter(), 0.98, 0.08),
      w('ASYNC_NETWORK_IO', 19000 * load * jitter(), 0.01, 6),
      w('CXPACKET', (nightly ? 110000 : 7000 * load) * jitter(), 0.05, 12),
      w('LCK_M_S', locks + 600 * load * jitter(), 0.002, locks ? Math.max(500, locks / 2) : 25),
      w('LCK_M_U', 1300 * load * jitter(), 0.002, 30),
      w('PAGELATCH_EX', 2400 * load * jitter(), 0.1, 0.6),
      ...(nightly ? [w('RESOURCE_SEMAPHORE', 40000 * jitter(), 0, 900)] : []),
      ...(rnd() < 0.08 ? [w('LCK_M_IX', 4000 * jitter(), 0, 150)] : []),
    ].filter((x) => x.waitMs > 0);
    recordWaits(db, t.id, m, MIN, samples);
  }
}
