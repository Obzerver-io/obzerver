import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkpointInBackground, stopCheckpointing } from './checkpoint.js';

/** A raw database row. Columns are read by name in the query layer. */
export type Row = Record<string, any>;
export type Param = SQLInputValue | undefined;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
-- 64 MB of page cache and in-memory temp tables: index-heavy inserts and dashboard scans stay off the disk.
PRAGMA cache_size = -65536;
PRAGMA temp_store = MEMORY;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);

-- API keys. Only a SHA-256 hash is stored; the key itself is shown once, when it is created.
-- kind: ingest (apps send telemetry) or read (scripts and CI read the API). environment: an ingest key
-- that only accepts that environment. expires: unix ms, or null for never.
CREATE TABLE IF NOT EXISTS keys (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'ingest', hash TEXT UNIQUE NOT NULL, prefix TEXT NOT NULL,
  environment TEXT, expires INTEGER, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER, environment TEXT,
  sdk TEXT, node TEXT, frameworks TEXT, instances TEXT
);

-- Which environments each app reports from (production, staging…), for the dashboard's environment picker.
CREATE TABLE IF NOT EXISTS service_envs (service TEXT NOT NULL, env TEXT NOT NULL, first_seen INTEGER, last_seen INTEGER, PRIMARY KEY(service, env));

-- Ask Obzeri tokens per UTC day, project and model (kept in the server's main database).
CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day TEXT NOT NULL, project TEXT NOT NULL, model TEXT NOT NULL,
  questions INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, project, model)
);

-- Observability Events per UTC day, app and environment ('' = none). billed counts toward the plan's allowance.
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL, service TEXT NOT NULL, env TEXT NOT NULL DEFAULT '',
  requests INTEGER NOT NULL DEFAULT 0, jobs INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
  logs INTEGER NOT NULL DEFAULT 0, spans INTEGER NOT NULL DEFAULT 0,
  billed INTEGER NOT NULL DEFAULT 0, unbilled INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, service, env)
);

CREATE TABLE IF NOT EXISTS traces (
  id INTEGER PRIMARY KEY,
  trace_id TEXT NOT NULL, span_id TEXT, parent_span_id TEXT,
  service TEXT NOT NULL, version TEXT, instance TEXT,
  kind TEXT NOT NULL, name TEXT NOT NULL, method TEXT, route TEXT, path TEXT,
  status INTEGER, duration REAL NOT NULL, ts INTEGER NOT NULL,
  user_id TEXT, failed INTEGER NOT NULL DEFAULT 0,
  error_class TEXT, fingerprint TEXT, error_message TEXT,
  queue TEXT, queue_wait REAL, attempt INTEGER,
  sampled INTEGER DEFAULT 0, data TEXT
);
CREATE INDEX IF NOT EXISTS traces_ts ON traces(ts);
CREATE INDEX IF NOT EXISTS traces_kind_ts ON traces(kind, ts);
CREATE INDEX IF NOT EXISTS traces_name_ts ON traces(name, ts);
CREATE INDEX IF NOT EXISTS traces_trace ON traces(trace_id);
CREATE INDEX IF NOT EXISTS traces_user ON traces(user_id, ts);
CREATE INDEX IF NOT EXISTS traces_service_ts ON traces(service, ts);

CREATE TABLE IF NOT EXISTS spans (
  trace_row INTEGER NOT NULL, trace_id TEXT NOT NULL, span_id TEXT, parent_id TEXT,
  service TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, ts INTEGER NOT NULL,
  start REAL, duration REAL NOT NULL, self REAL NOT NULL, count INTEGER DEFAULT 1,
  error INTEGER DEFAULT 0, system TEXT, host TEXT, statement TEXT, operation TEXT, version TEXT
);
CREATE INDEX IF NOT EXISTS spans_ts ON spans(ts);
CREATE INDEX IF NOT EXISTS spans_kind_ts ON spans(kind, ts);
CREATE INDEX IF NOT EXISTS spans_trace_row ON spans(trace_row);
CREATE INDEX IF NOT EXISTS spans_span_id ON spans(span_id);

CREATE TABLE IF NOT EXISTS errors (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, service TEXT, version TEXT, instance TEXT,
  trace_id TEXT, fingerprint TEXT NOT NULL, class TEXT, message TEXT, stack TEXT, frames TEXT,
  handled INTEGER DEFAULT 0, http_status INTEGER, operation TEXT, kind TEXT, user_id TEXT, code TEXT
);
CREATE INDEX IF NOT EXISTS errors_ts ON errors(ts);
CREATE INDEX IF NOT EXISTS errors_fp_ts ON errors(fingerprint, ts);
CREATE INDEX IF NOT EXISTS errors_trace ON errors(trace_id);

CREATE TABLE IF NOT EXISTS error_groups (
  fingerprint TEXT PRIMARY KEY, class TEXT, message TEXT, service TEXT, operation TEXT,
  first_seen INTEGER, last_seen INTEGER, count INTEGER DEFAULT 0, first_version TEXT,
  handled INTEGER DEFAULT 0, status TEXT DEFAULT 'open', resolved_at INTEGER, resolved_version TEXT
);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, service TEXT, instance TEXT, level TEXT, message TEXT,
  logger TEXT, trace_id TEXT, span_id TEXT, attrs TEXT
);
CREATE INDEX IF NOT EXISTS logs_ts ON logs(ts);
CREATE INDEX IF NOT EXISTS logs_trace ON logs(trace_id);

CREATE TABLE IF NOT EXISTS runtime (
  ts INTEGER NOT NULL, service TEXT, instance TEXT, cpu REAL, rss REAL, heap_used REAL, heap_total REAL,
  external REAL, el_p50 REAL, el_p99 REAL, el_max REAL, elu REAL, gc_count INTEGER, gc_ms REAL,
  handles INTEGER, inflight INTEGER
);
CREATE INDEX IF NOT EXISTS runtime_ts ON runtime(ts);

CREATE TABLE IF NOT EXISTS metrics (
  ts INTEGER NOT NULL, service TEXT, name TEXT, type TEXT, labels TEXT, value REAL,
  count INTEGER, sum REAL, min REAL, max REAL
);
CREATE INDEX IF NOT EXISTS metrics_name_ts ON metrics(name, ts);

CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, params TEXT NOT NULL,
  channels TEXT NOT NULL DEFAULT '[]', enabled INTEGER DEFAULT 1, state TEXT DEFAULT 'ok',
  last_value REAL, last_eval INTEGER, last_change INTEGER, create_issue INTEGER DEFAULT 0,
  created INTEGER, builtin INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert_events (
  id INTEGER PRIMARY KEY, rule_id INTEGER, ts INTEGER NOT NULL, state TEXT, value REAL,
  message TEXT, deliveries TEXT, read INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS alert_events_ts ON alert_events(ts);

CREATE TABLE IF NOT EXISTS slos (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT, kind TEXT NOT NULL DEFAULT 'http',
  service TEXT, operation TEXT, target REAL NOT NULL, latency_ms REAL, window_days INTEGER NOT NULL DEFAULT 7,
  channels TEXT NOT NULL DEFAULT '[{"type":"inapp"}]', created INTEGER, updated INTEGER
);

CREATE TABLE IF NOT EXISTS status_pages (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, title TEXT NOT NULL, description TEXT,
  components TEXT NOT NULL DEFAULT '[]', auto_incidents INTEGER DEFAULT 1, published INTEGER DEFAULT 1,
  created INTEGER, updated INTEGER
);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY, page_id INTEGER NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'investigating',
  impact TEXT NOT NULL DEFAULT 'minor', components TEXT NOT NULL DEFAULT '[]', auto INTEGER DEFAULT 0,
  created INTEGER, updated INTEGER, resolved_at INTEGER, updates TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS incidents_page ON incidents(page_id, created);

-- Secrets that reached logs or error messages (see secrets.ts). Only the rule and where, never the value.
CREATE TABLE IF NOT EXISTS secret_groups (
  fingerprint TEXT PRIMARY KEY, service TEXT NOT NULL, source TEXT NOT NULL, rule TEXT NOT NULL, logger TEXT, operation TEXT,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
  resolved_at INTEGER, issue_id INTEGER, detected_by TEXT, first_version TEXT, last_sample TEXT, last_trace_id TEXT
);
CREATE TABLE IF NOT EXISTS secret_findings (
  id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL, ts INTEGER NOT NULL, service TEXT, version TEXT, instance TEXT, level TEXT,
  trace_id TEXT, sample TEXT, count INTEGER NOT NULL DEFAULT 1, detected_by TEXT
);
CREATE INDEX IF NOT EXISTS secret_findings_ts ON secret_findings(ts);
CREATE INDEX IF NOT EXISTS secret_findings_fp ON secret_findings(fingerprint, ts);

-- Long-term roll-ups (see history.ts): hourly rows ('h'), merged into daily rows ('d') as they age.
CREATE TABLE IF NOT EXISTS history (
  res TEXT NOT NULL, series TEXT NOT NULL, t INTEGER NOT NULL, service TEXT NOT NULL, kind TEXT NOT NULL,
  name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '', n REAL NOT NULL DEFAULT 0, failed REAL NOT NULL DEFAULT 0,
  sum REAL NOT NULL DEFAULT 0, max REAL, hist TEXT, x TEXT,
  PRIMARY KEY (res, series, t, service, kind, name, version)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS history_name ON history(series, name, t);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT DEFAULT 'open', severity TEXT DEFAULT 'medium',
  owner TEXT, due INTEGER, description TEXT, source_type TEXT, source_ref TEXT, service TEXT,
  created INTEGER, updated INTEGER, resolved_at INTEGER, fix_version TEXT, timeline TEXT DEFAULT '[]'
);
`;

const clean = (params: Param[]): SQLInputValue[] => params.map((p) => (p === undefined ? null : p));

/** Thin typed wrapper over node:sqlite's synchronous API. */
export class Db {
  readonly raw: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec(SCHEMA);
    this.migrate();
    if (file !== ':memory:') {
      this.file = path.resolve(file);
      // Checkpoints run in a worker thread, so a flood of telemetry doesn't stall the event loop with them.
      // The log is cut back to 64 MB whenever it starts over.
      this.raw.exec('PRAGMA journal_size_limit = 67108864;');
      checkpointInBackground({
        file: this.file,
        enable: () => this.raw.exec('PRAGMA wal_autocheckpoint = 0;'),
        restore: () => { try { this.raw.exec('PRAGMA wal_autocheckpoint = 1000;'); } catch { /* closed */ } },
      });
    }
  }
  private file: string | null = null;

  /** Columns added after a table first shipped; added in place so existing databases keep their data. */
  private migrate(): void {
    // Telemetry rows carry the environment they came from (0.11.1), so every view can filter by it.
    const ENV: Array<[string, string]> = [['env', 'TEXT']];
    const add: Record<string, Array<[string, string]>> = {
      traces: ENV, spans: ENV, errors: ENV, logs: ENV, metrics: ENV,
      runtime: [...ENV,
        ['cpu_user', 'REAL'], ['cpu_system', 'REAL'], ['interval_ms', 'REAL'], ['cores', 'REAL'], ['cpu_limit', 'REAL'], ['heap_limit', 'REAL'], ['mem_limit', 'REAL'],
      ],
      issues: [
        ['ext_provider', 'TEXT'], ['ext_id', 'TEXT'], ['ext_key', 'TEXT'], ['ext_url', 'TEXT'],
        ['ext_state', 'TEXT'], ['ext_synced', 'INTEGER'],
      ],
    };
    for (const [table, cols] of Object.entries(add)) {
      const have = new Set((this.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const [name, type] of cols) if (!have.has(name)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
    this.raw.exec('CREATE INDEX IF NOT EXISTS issues_ext ON issues(ext_provider, ext_id)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS traces_env_ts ON traces(env, ts)');
    // Rows from before 0.11.1 take their app's environment, as far as it is known.
    if (!(this.raw.prepare("SELECT v FROM settings WHERE k = 'env_backfill'").get())) {
      this.tx(() => {
        for (const t of ['traces', 'spans', 'errors', 'logs', 'runtime', 'metrics']) {
          this.raw.exec(`UPDATE ${t} SET env = (SELECT environment FROM services WHERE services.id = ${t}.service) WHERE env IS NULL`);
        }
        this.raw.exec(`INSERT OR IGNORE INTO service_envs(service, env, first_seen, last_seen) SELECT id, environment, first_seen, last_seen FROM services WHERE environment IS NOT NULL`);
        this.raw.exec("INSERT INTO settings(k, v) VALUES('env_backfill', '1') ON CONFLICT(k) DO NOTHING");
      });
    }
    // Before 0.12 events weren't metered: count what is still stored, so this month's usage starts right.
    if (!(this.raw.prepare("SELECT v FROM settings WHERE k = 'usage_backfill'").get())) {
      this.tx(() => { backfillUsage(this); this.raw.exec("INSERT INTO settings(k, v) VALUES('usage_backfill', '1') ON CONFLICT(k) DO NOTHING"); });
    }
    // Before 0.11 keys were stored as plain text: keep them working, but keep only their hash.
    const keyCols = new Set((this.raw.prepare('PRAGMA table_info(keys)').all() as Array<{ name: string }>).map((c) => c.name));
    if (keyCols.has('key')) {
      const old = this.raw.prepare('SELECT id, name, key, created, last_used, revoked FROM keys').all() as Array<Record<string, any>>;
      this.tx(() => {
        this.raw.exec('ALTER TABLE keys RENAME TO keys_plain');
        this.raw.exec(SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS keys'), SCHEMA.indexOf(');', SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS keys')) + 2));
        const ins = this.raw.prepare("INSERT INTO keys(id, name, kind, hash, prefix, created, last_used, revoked) VALUES(?, ?, 'ingest', ?, ?, ?, ?, ?)");
        for (const k of old) ins.run(k.id, k.name, hashSecret(k.key), secretPrefix(k.key), k.created, k.last_used ?? null, k.revoked ?? 0);
        this.raw.exec('DROP TABLE keys_plain');
      });
    }
    // The MCP token likewise.
    const plain = this.raw.prepare("SELECT v FROM settings WHERE k = 'mcp_token'").get() as { v: string } | undefined;
    if (plain?.v) {
      const up = this.raw.prepare('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
      up.run('mcp_token_hash', hashSecret(plain.v));
      up.run('mcp_token_prefix', secretPrefix(plain.v));
      this.raw.exec("DELETE FROM settings WHERE k = 'mcp_token'");
    }
  }

  /** Prepared statements by SQL text: the same queries run on every request and every ingest. */
  private stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private stmt(sql: string): ReturnType<DatabaseSync['prepare']> {
    let st = this.stmts.get(sql);
    if (!st) {
      st = this.raw.prepare(sql);
      if (this.stmts.size >= 500) this.stmts.clear();
      this.stmts.set(sql, st);
    }
    return st;
  }
  all<T = Row>(sql: string, ...params: Param[]): T[] { return this.stmt(sql).all(...clean(params)) as T[]; }
  get<T = Row>(sql: string, ...params: Param[]): T | undefined { return this.stmt(sql).get(...clean(params)) as T | undefined; }
  run(sql: string, ...params: Param[]): { changes: number; lastId: number } {
    const r = this.stmt(sql).run(...clean(params));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }
  exec(sql: string): void { this.raw.exec(sql); }
  /** Prepared statement for hot paths (ingest). */
  prepare(sql: string): { run: (...params: Param[]) => { lastId: number } } {
    const st = this.raw.prepare(sql);
    return { run: (...params) => ({ lastId: Number(st.run(...clean(params)).lastInsertRowid) }) };
  }
  private depth = 0;
  /** A transaction; inside another one it is a savepoint, so a failure only undoes its own writes. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      const sp = `sp${this.depth}`;
      this.raw.exec(`SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const out = fn();
        this.raw.exec(`RELEASE ${sp}`);
        return out;
      } catch (e) {
        this.raw.exec(`ROLLBACK TO ${sp}`);
        this.raw.exec(`RELEASE ${sp}`);
        throw e;
      } finally { this.depth--; }
    }
    this.raw.exec('BEGIN');
    this.depth++;
    try {
      const out = fn();
      this.depth--;
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      if (this.depth > 0) this.depth--;
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }
  close(): void { if (this.file) stopCheckpointing(this.file); this.raw.close(); }
}

export function getSetting(db: Db, k: string): string | null {
  return db.get<{ v: string }>('SELECT v FROM settings WHERE k = ?', k)?.v ?? null;
}

export function setSetting(db: Db, k: string, v: string): void {
  db.run('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
}

export const randomKey = (prefix: string): string => `${prefix}_${crypto.randomBytes(18).toString('base64url')}`;

/** Keys, tokens and passwords are stored as SHA-256 hashes (they are long and random, so no slow hash is needed). */
export const hashSecret = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
/** The recognisable start of a key, safe to show: "obz_live_Ab12Cd". */
// The type prefix is "obz_live_", "obz_read_", "obz_mcp_"; the random part may itself contain "_", so match the start.
export const secretPrefix = (s: string): string => { const m = /^[a-z]+_[a-z]+_/.exec(s); return s.slice(0, (m ? m[0].length : 0) + 6); };

/** A new MCP token for this project: its hash is stored, the token is returned once. */
export function newMcpToken(db: Db): string {
  const token = randomKey('obz_mcp');
  setSetting(db, 'mcp_token_hash', hashSecret(token));
  setSetting(db, 'mcp_token_prefix', secretPrefix(token));
  return token;
}

/** First run: create a default ingest key, MCP token, session secret and starter alerts. */
export function bootstrap(db: Db, { defaultKey }: { defaultKey?: string | null } = {}): { ingestKey: string | null; mcpToken: string | null } {
  const created = { ingestKey: null as string | null, mcpToken: null as string | null };
  if (!db.get('SELECT 1 FROM keys LIMIT 1')) {
    const key = defaultKey || randomKey('obz_live');
    db.run("INSERT INTO keys(name, kind, hash, prefix, created) VALUES('default', 'ingest', ?, ?, ?)", hashSecret(key), secretPrefix(key), Date.now());
    created.ingestKey = key;
  }
  if (!getSetting(db, 'mcp_token_hash')) created.mcpToken = newMcpToken(db);
  if (!getSetting(db, 'session_secret')) setSetting(db, 'session_secret', crypto.randomBytes(32).toString('hex'));
  if (!getSetting(db, 'starter_alerts')) {
    const now = Date.now();
    const add = (name: string, type: string, params: object) =>
      db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin) VALUES(?, ?, ?, ?, ?, 1)', name, type, JSON.stringify(params), '[{"type":"inapp"}]', now);
    add('Unusual error rate', 'error_rate', { mode: 'anomaly', windowMin: 15, minRequests: 20, threshold: 2 });
    add('New error group', 'new_error_group', {});
    add('Went quiet', 'silence', { windowMin: 15 });
    add('Slow p95 latency', 'p95_latency', { mode: 'threshold', windowMin: 10, threshold: 1500, op: '>', minRequests: 20 });
    setSetting(db, 'starter_alerts', '1');
  }
  // Every project, including ones created before 0.8.8, gets the secret-leak alert once (it can be edited or disabled).
  if (!getSetting(db, 'secret_alert')) {
    if (!db.get("SELECT 1 FROM alert_rules WHERE type = 'secret_leak'")) {
      db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin, create_issue) VALUES(?, ?, ?, ?, ?, 1, 0)',
        'Secret leaked into logs', 'secret_leak', '{}', '[{"type":"inapp"}]', Date.now());
    }
    setSetting(db, 'secret_alert', '1');
  }
  return created;
}

export function retention(db: Db, days: number): void {
  const cutoff = Date.now() - days * 86400000;
  db.tx(() => {
    for (const t of ['traces', 'spans', 'errors', 'logs', 'runtime', 'metrics', 'alert_events']) db.run(`DELETE FROM ${t} WHERE ts < ?`, cutoff);
    // Secret findings are evidence for a security fix: kept for at least 90 days whatever the raw retention.
    db.run('DELETE FROM secret_findings WHERE ts < ?', Math.min(cutoff, Date.now() - 90 * 86400000));
  });
}

/** Rebuilds usage_daily from the raw data still stored (requests, jobs, own-code spans, errors, logs). */
export function backfillUsage(db: Db): void {
  const day = "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')";
  db.run('DELETE FROM usage_daily');
  const add = (sql: string, col: string) => db.run(`INSERT INTO usage_daily(day, service, env, ${col}, billed) ${sql}
    ON CONFLICT(day, service, env) DO UPDATE SET ${col} = ${col} + excluded.${col}, billed = billed + excluded.billed`);
  add(`SELECT ${day} d, service, COALESCE(env, '') e, COUNT(*) n, COUNT(*) FROM traces WHERE kind = 'http' GROUP BY d, service, e`, 'requests');
  add(`SELECT ${day} d, service, COALESCE(env, '') e, COUNT(*) n, COUNT(*) FROM traces WHERE kind = 'job' GROUP BY d, service, e`, 'jobs');
  add(`SELECT ${day} d, service, COALESCE(env, '') e, SUM(MAX(count, 1)) n, SUM(MAX(count, 1)) FROM spans WHERE kind NOT IN ('db', 'http') GROUP BY d, service, e`, 'spans');
  add(`SELECT ${day} d, service, COALESCE(env, '') e, COUNT(*) n, COUNT(*) FROM errors WHERE true GROUP BY d, service, e`, 'errors');
  add(`SELECT ${day} d, service, COALESCE(env, '') e, COUNT(*) n, COUNT(*) FROM logs WHERE true GROUP BY d, service, e`, 'logs');
}
