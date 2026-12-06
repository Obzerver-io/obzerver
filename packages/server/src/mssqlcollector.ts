// SQL Server collector, the part with a connection (0.22.0): one tedious connection per server, signed in with a
// read-only login, polling the blocking DMVs every intervalS seconds and the wait stats every waitsS, writing into the
// project's database (mssql.ts). It runs on the server's main thread; the dashboard reads what it wrote.
import type { Db } from './db.js';
import type { Projects } from './projects.js';
import {
  SESSION_SETUP, SQL_INFO, SQL_UPTIME, SQL_BLOCKING, SQL_WAITS, parseInfo, infoProblem, parseSessions, recordBlocking, parseWaits, waitDeltas, recordWaits,
  saveStatus, targets, syncEnvTargets, targetsFromEnv, productName, type DmvRow, type MssqlTarget, type ServerInfo, type ServerStatus, type WaitBase,
} from './mssql.js';
import { deadlockFileSql, SQL_DEADLOCKS_RING, recordDeadlocks, cursorOf, saveCursor } from './mssqldeadlock.js';

/** A connection that runs a batch and hands back its rows (a column name → value object per row). */
export interface DmvSource {
  query(sql: string): Promise<DmvRow[]>;
  close(): void;
  /** Set when the connection broke on its own (the next poll connects again). */
  broken?: boolean;
}
export type Connect = (t: MssqlTarget) => Promise<DmvSource>;

/** The reason in words, with what usually fixes it. */
export function explainError(e: unknown, t: Pick<MssqlTarget, 'host' | 'port' | 'encrypt' | 'trustServerCertificate'>): string {
  const err = e as { message?: string; code?: string; cause?: { message?: string } };
  const msg = String(err?.message || e || 'Unknown error').replace(/\s+/g, ' ').trim();
  const cause = err?.cause?.message ?? '';
  if (/self[- ]signed|unable to verify|certificate/i.test(msg + cause) && !t.trustServerCertificate) return `${msg}${cause ? ` (${cause})` : ''}. The server's certificate isn't trusted: turn on "Trust server certificate" (common for self-hosted and Docker servers).`;
  if (/Login failed/i.test(msg)) return `${msg} Check the login and password, and that the server allows SQL Server authentication (mixed mode).`;
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg + cause)) return `Can't find the host ${t.host}. ${msg}`;
  if (/ECONNREFUSED|ETIMEDOUT|Failed to connect/i.test(msg + cause)) return `${msg}${cause && !msg.includes(cause) ? ` (${cause})` : ''}. Check that ${t.host}:${t.port} is reachable from the Obzerver server and that TCP is enabled.`;
  if (/permission was denied|VIEW SERVER (PERFORMANCE )?STATE/i.test(msg)) return `${msg} Grant the login VIEW SERVER STATE (or VIEW SERVER PERFORMANCE STATE on SQL Server 2022 and later).`;
  return msg;
}

/** tedious, loaded on first use (only servers that collect from SQL Server need it). */
export const tediousConnect: Connect = async (t) => {
  const { Connection, Request } = await import('tedious');
  const conn = new Connection({
    server: t.host,
    authentication: { type: 'default', options: { userName: t.user, password: t.password } },
    options: {
      port: t.port, database: t.database ?? undefined, encrypt: t.encrypt, trustServerCertificate: t.trustServerCertificate,
      appName: 'Obzerver collector', connectTimeout: 15000, requestTimeout: 15000, rowCollectionOnRequestCompletion: false, useColumnNames: false,
    },
  });
  const src: DmvSource = {
    query: () => Promise.reject(new Error('not connected')),
    close: () => { try { conn.close(); } catch { /* closed */ } },
  };
  await new Promise<void>((resolve, reject) => conn.connect((err) => (err ? reject(err) : resolve())));
  conn.on('error', () => { src.broken = true; });
  conn.on('end', () => { src.broken = true; });
  // tedious runs one request at a time on a connection: queue them.
  let chain: Promise<unknown> = Promise.resolve();
  src.query = (sql) => {
    const run = () => new Promise<DmvRow[]>((resolve, reject) => {
      const rows: DmvRow[] = [];
      const req = new Request(sql, (err) => (err ? reject(err) : resolve(rows)));
      req.on('row', (cols: Array<{ value: unknown; metadata: { colName: string } }>) => {
        const o: DmvRow = {};
        for (const c of cols) o[c.metadata.colName] = c.value;
        rows.push(o);
      });
      conn.execSqlBatch(req);
    });
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  };
  return src;
};

export interface TestResult { ok: boolean; error: string | null; info: ServerInfo | null; product: string | null; warnings: string[] }

/** Warnings about a server that works: the login can change data, or stats need a newer server. */
export function warningsOf(info: ServerInfo): string[] {
  const w: string[] = [];
  if (info.writeAccess.length) w.push(`The login ${info.login ?? ''} can change data (${info.writeAccess.join(', ')}). The collector only reads, but a login with only CONNECT and VIEW SERVER STATE is safer.`.replace('  ', ' '));
  const major = Number(String(info.version ?? '').split('.')[0]);
  if (major && major < 13) w.push('SQL Server 2016 or later is needed (the collector uses DATEDIFF_BIG).');
  return w;
}

/** Sign in, read what the server is and what the login may do, and sign out. */
export async function testConnection(t: MssqlTarget, connect: Connect = tediousConnect, now = Date.now()): Promise<TestResult> {
  let src: DmvSource | null = null;
  try {
    src = await connect(t);
    const [info] = await src.query(SQL_INFO);
    let parsed = parseInfo(info ?? {}, null, now);
    const problem = infoProblem(parsed);
    if (problem) return { ok: false, error: problem, info: parsed, product: productName(parsed.version), warnings: [] };
    const [up] = await src.query(SQL_UPTIME);
    parsed = parseInfo(info ?? {}, up ?? null, now);
    // The blocking query once, so a permission it needs and the login lacks shows now, not on the first poll.
    await src.query(SQL_BLOCKING);
    return { ok: true, error: null, info: parsed, product: productName(parsed.version), warnings: warningsOf(parsed) };
  } catch (e) {
    return { ok: false, error: explainError(e, t), info: null, product: null, warnings: [] };
  } finally {
    src?.close();
  }
}

type WithDb = <T>(fn: (db: Db) => T) => T;

/** One server's collector: its connection, its two timers, and its wait-stats base. */
export class Collector {
  private src: DmvSource | null = null;
  private info: ServerInfo | null = null;
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private waitsBusy = false;
  private dlBusy = false;
  /** system_health's event files can't be read here (Managed Instance): its ring buffer instead. */
  private dlRing = false;
  private base: WaitBase | null = null;
  private fails = 0;
  private nextConnect = 0;
  private lastOk: number | null = null;
  private lastError: string | null = null;
  stopped = false;

  constructor(readonly target: MssqlTarget, private readonly withDb: WithDb, private readonly connect: Connect = tediousConnect,
    private readonly log: (m: string) => void = () => {}, private readonly now: () => number = Date.now) {}

  start(): void {
    const tick = (fn: () => Promise<void>, s: number) => { const t = setInterval(() => { void fn(); }, s * 1000); t.unref(); this.timers.push(t); };
    tick(() => this.pollBlocking(), this.target.intervalS);
    tick(() => this.pollWaits(), this.target.waitsS);
    tick(() => this.pollDeadlocks(), Math.max(this.target.waitsS, 30));
    // The first poll right away, the first wait sample (the base the next one is measured against), and the
    // deadlocks system_health has kept so far.
    void this.pollBlocking().then(() => this.pollWaits()).then(() => this.pollDeadlocks());
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.src?.close();
    this.src = null;
  }

  private status(ok: boolean, error: string | null): void {
    const now = this.now();
    if (ok) { this.lastOk = now; this.fails = 0; }
    if (error && error !== this.lastError) this.log(`sqlserver [${this.target.name}]: ${error}`);
    this.lastError = error;
    const st: ServerStatus = { ok, error, checkedAt: now, lastOk: this.lastOk, info: this.info };
    this.withDb((db) => saveStatus(db, this.target.id, st));
  }

  private fail(e: unknown): void {
    this.src?.close();
    this.src = null;
    this.fails++;
    // Try again after a poll interval, backing off to a minute while the server stays out of reach.
    this.nextConnect = this.now() + Math.min(60000, this.target.intervalS * 1000 * 2 ** Math.min(this.fails - 1, 4));
    this.status(false, typeof e === 'string' ? e : explainError(e, this.target));
  }

  /** The connection, opened (and checked) when there isn't one. */
  private async source(): Promise<DmvSource | null> {
    if (this.src && !this.src.broken) return this.src;
    if (this.src?.broken) { this.src.close(); this.src = null; }
    if (this.now() < this.nextConnect) return null;
    const src = await this.connect(this.target);
    if (this.stopped) { src.close(); return null; }
    try {
      await src.query(SESSION_SETUP);
      const [info] = await src.query(SQL_INFO);
      const parsed = parseInfo(info ?? {}, null, this.now());
      const problem = infoProblem(parsed);
      if (problem) { this.info = parsed; src.close(); this.fail(problem); return null; }
      const [up] = await src.query(SQL_UPTIME);
      this.info = parseInfo(info ?? {}, up ?? null, this.now());
    } catch (e) { src.close(); throw e; }
    this.src = src;
    return src;
  }

  async pollBlocking(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const src = await this.source();
      if (!src) return;
      const rows = await src.query(SQL_BLOCKING);
      const ts = this.now();
      this.withDb((db) => recordBlocking(db, this.target, ts, parseSessions(rows, ts)));
      this.status(true, null);
    } catch (e) {
      if (!this.stopped) this.fail(e);
    } finally {
      this.busy = false;
    }
  }

  async pollDeadlocks(): Promise<void> {
    if (this.dlBusy || this.stopped) return;
    this.dlBusy = true;
    try {
      const src = await this.source();
      if (!src) return;
      const r = await readDeadlocks(src, this.withDb, this.target.id, this.dlRing);
      this.dlRing = r.source === 'ring';
      if (r.added) this.log(`sqlserver [${this.target.name}]: ${r.added} new deadlock${r.added === 1 ? '' : 's'}`);
    } catch (e) {
      // Deadlocks are an extra: a failure here doesn't stop blocking and waits.
      if (!this.stopped) this.log(`sqlserver [${this.target.name}]: can't read deadlocks: ${explainError(e, this.target)}`);
    } finally {
      this.dlBusy = false;
    }
  }

  async pollWaits(): Promise<void> {
    if (this.waitsBusy || this.stopped) return;
    this.waitsBusy = true;
    try {
      const src = await this.source();
      if (!src) return;
      const [up] = await src.query(SQL_UPTIME);
      const rows = await src.query(SQL_WAITS);
      const ts = this.now();
      const startedAt = up ? ts - Number(up.uptime_ms) : null;
      const d = waitDeltas(this.base, parseWaits(rows), ts, Number.isFinite(startedAt) ? startedAt : null);
      this.base = d.base;
      if (d.deltas) this.withDb((db) => recordWaits(db, this.target.id, ts, d.intervalMs, d.deltas!));
      if (d.reset) this.log(`sqlserver [${this.target.name}]: wait stats were reset (a restart, or DBCC SQLPERF); measuring again from now`);
    } catch (e) {
      if (!this.stopped) this.fail(e);
    } finally {
      this.waitsBusy = false;
    }
  }
}

export interface DeadlockPoll { added: number; source: 'file' | 'ring' }

/** Read the deadlock reports system_health recorded since the last read, and keep the new ones. */
export async function readDeadlocks(src: DmvSource, withDb: WithDb, server: string, ring: boolean): Promise<DeadlockPoll> {
  let fileError: unknown = null;
  if (!ring) {
    const cur = withDb((db) => cursorOf(db, server));
    let rows: DmvRow[] | null = null;
    try { rows = await src.query(deadlockFileSql(cur.file, cur.offset)); }
    catch (e) {
      fileError = e;
      // The file read last time may have rolled away: read what is there now (reports already kept are skipped).
      if (cur.file) { try { rows = await src.query(deadlockFileSql(null, null)); fileError = null; } catch { /* the ring buffer, then */ } }
    }
    if (rows) {
      const added = withDb((db) => recordDeadlocks(db, server, rows!));
      const last = rows[rows.length - 1];
      if (last?.file_name) withDb((db) => saveCursor(db, server, String(last.file_name), Number(last.file_offset)));
      return { added, source: 'file' };
    }
  }
  try {
    const rows = await src.query(SQL_DEADLOCKS_RING);
    return { added: withDb((db) => recordDeadlocks(db, server, rows)), source: 'ring' };
  } catch (e) { throw fileError ?? e; }
}

const configKey = (t: MssqlTarget) => JSON.stringify([t.host, t.port, t.user, t.password, t.database, t.encrypt, t.trustServerCertificate, t.intervalS, t.waitsS, t.minWaitMs]);

/** Every project's collectors: started, restarted when their settings change, stopped when removed or paused. */
export class CollectorManager {
  private readonly running = new Map<string, { c: Collector; key: string }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly projects: Projects, private readonly log: (m: string) => void, private readonly connect: Connect = tediousConnect) {}

  /** OBZERVER_MSSQL's servers go into the default project. */
  fromEnv(value: string | undefined): void {
    try { syncEnvTargets(this.projects.root, targetsFromEnv(value)); }
    catch (e) { this.log(`OBZERVER_MSSQL: ${(e as Error).message}`); }
  }

  start(): void {
    this.sync();
    this.timer = setInterval(() => this.sync(), 30000);
    this.timer.unref();
  }

  sync(): void {
    const want = new Map<string, { slug: string; t: MssqlTarget }>();
    for (const p of this.projects.list()) {
      for (const t of this.projects.run(p.slug, () => targets(this.projects.db(p.slug)))) {
        if (t.enabled && !t.demo) want.set(`${p.slug}/${t.id}`, { slug: p.slug, t });
      }
    }
    for (const [k, r] of this.running) {
      const w = want.get(k);
      if (!w || configKey(w.t) !== r.key) { r.c.stop(); this.running.delete(k); }
    }
    for (const [k, { slug, t }] of want) {
      if (this.running.has(k)) continue;
      const withDb: WithDb = (fn) => this.projects.run(slug, () => fn(this.projects.db(slug)));
      const c = new Collector(t, withDb, this.connect, this.log);
      this.running.set(k, { c, key: configKey(t) });
      c.start();
    }
  }

  /** How many collectors are running (tests). */
  get size(): number { return this.running.size; }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const r of this.running.values()) r.c.stop();
    this.running.clear();
  }
}
