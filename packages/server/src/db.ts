import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkpointInBackground, stopCheckpointing } from './checkpoint.js';
import { FEATURE_FACTS } from './features/catalog.js';
import { SECRET_SETTINGS, open, readFileKey, seal, type Key } from './vault.js';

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
-- A second connection (the background worker) writes roll-ups: wait for each other instead of failing.
PRAGMA busy_timeout = 10000;

CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
-- 0.32.9: SDK batches already stored, by the id the SDK gives each one (and keeps when it sends one again after a
-- timeout), so a batch is counted once. Kept a day: the SDK gives up on a batch long before that.
CREATE TABLE IF NOT EXISTS ingest_batches (id TEXT PRIMARY KEY, ts INTEGER NOT NULL) WITHOUT ROWID;
-- 0.25.4: how many values were taken out before storage, by day, service, signal (logs, traces, sql, llm), kind
-- (email, secret, a project pattern…) and where (the SDK in the app, or the collector). Never the values.
CREATE TABLE IF NOT EXISTS redaction_counts (day TEXT NOT NULL, service TEXT NOT NULL, signal TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (day, service, signal, kind, source));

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

-- 0.21.4: the database servers each app talks to, one row per version seen (host and db '' when unknown). A second
-- version of the same server is an upgrade (or a downgrade), shown like a release.
CREATE TABLE IF NOT EXISTS db_servers (
  service TEXT NOT NULL, system TEXT NOT NULL, host TEXT NOT NULL, db TEXT NOT NULL, version TEXT NOT NULL,
  product TEXT, detail TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  PRIMARY KEY (service, system, host, db, version)
);

-- 0.22.0: SQL Server collector. The servers it polls (a read-only login), their status and the latest snapshot of who
-- blocks whom (live, read by the dashboard). source: ui (added in the dashboard) or env (OBZERVER_MSSQL). demo: seeded,
-- never connected to.
CREATE TABLE IF NOT EXISTS mssql_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER, user TEXT, password TEXT, database TEXT,
  encrypt INTEGER NOT NULL DEFAULT 1, trust_cert INTEGER NOT NULL DEFAULT 0, interval_s INTEGER NOT NULL DEFAULT 15,
  waits_s INTEGER NOT NULL DEFAULT 60, min_wait_ms INTEGER NOT NULL DEFAULT 1000,
  enabled INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'ui', demo INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
  status TEXT, live TEXT, live_ts INTEGER
);
-- Blocking episodes: one head blocker holding up other sessions, from the first poll that saw it to the last. peak is
-- the chain at its worst; victims the sessions it held up (each with when its request started, to find its trace).
CREATE TABLE IF NOT EXISTS mssql_blocking (
  id INTEGER PRIMARY KEY, server TEXT NOT NULL, ts INTEGER NOT NULL, last_seen INTEGER NOT NULL, ended INTEGER, polls INTEGER NOT NULL DEFAULT 1,
  head_key TEXT NOT NULL, head_session INTEGER NOT NULL, head_login TEXT, head_host TEXT, head_program TEXT, head_pid INTEGER, head_db TEXT,
  head_status TEXT, head_idle INTEGER, head_open_tran INTEGER, head_wait_type TEXT, head_statement TEXT, head_req_start INTEGER, head_last_end INTEGER,
  blocked_max INTEGER NOT NULL DEFAULT 0, wait_max_ms INTEGER NOT NULL DEFAULT 0, wait_total_ms INTEGER NOT NULL DEFAULT 0,
  wait_types TEXT, peak TEXT, victims TEXT
);
CREATE INDEX IF NOT EXISTS mssql_blocking_server_ts ON mssql_blocking(server, ts);
CREATE INDEX IF NOT EXISTS mssql_blocking_open ON mssql_blocking(server, ended);
-- Wait stats as deltas: what each wait type added since the previous sample (wait_type '' marks a sample, so a quiet
-- minute reads as zero and a gap in collection as a gap).
CREATE TABLE IF NOT EXISTS mssql_waits (
  ts INTEGER NOT NULL, server TEXT NOT NULL, wait_type TEXT NOT NULL, wait_ms INTEGER NOT NULL, signal_ms INTEGER NOT NULL, tasks INTEGER NOT NULL, interval_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mssql_waits_server_ts ON mssql_waits(server, ts);
CREATE INDEX IF NOT EXISTS mssql_waits_ts ON mssql_waits(ts);
-- 0.23.0: LLM calls, one row each (every call, sampled or not), priced at ingest. cost is null when the model has no
-- price; priced_as says which price was used.
CREATE TABLE IF NOT EXISTS llm_calls (
  ts INTEGER NOT NULL, service TEXT NOT NULL, env TEXT, version TEXT, trace_id TEXT, span_id TEXT, operation TEXT,
  provider TEXT, api TEXT, model TEXT, response_model TEXT, stream INTEGER, input_tokens INTEGER, output_tokens INTEGER,
  cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, estimated INTEGER, finish_reason TEXT, tool_calls INTEGER,
  ttft_ms REAL, duration REAL, status INTEGER, error TEXT, cost REAL, priced_as TEXT, user_id TEXT, tenant_id TEXT, service_tier TEXT, cache_write_1h_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS llm_calls_ts ON llm_calls(ts);
CREATE INDEX IF NOT EXISTS llm_calls_trace ON llm_calls(trace_id);
CREATE INDEX IF NOT EXISTS llm_calls_model_ts ON llm_calls(model, ts);
-- 0.24.1: what the providers billed, per day, model (as given, and as priced), kind of charge and tier, in USD.
CREATE TABLE IF NOT EXISTS llm_billed (
  day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, model_key TEXT NOT NULL, kind TEXT NOT NULL, tier TEXT NOT NULL,
  amount REAL NOT NULL, list_amount REAL, requests INTEGER
);
CREATE INDEX IF NOT EXISTS llm_billed_day ON llm_billed(provider, day);
-- 0.22.2: deadlocks, from system_health's xml_deadlock_report. signature: the same statements again (one group).
CREATE TABLE IF NOT EXISTS mssql_deadlocks (
  id INTEGER PRIMARY KEY, server TEXT NOT NULL, ts INTEGER NOT NULL, hash TEXT NOT NULL, signature TEXT NOT NULL, title TEXT, pattern TEXT,
  victims INTEGER, processes TEXT, resources TEXT, xml TEXT, UNIQUE(server, hash)
);
CREATE INDEX IF NOT EXISTS mssql_deadlocks_server_ts ON mssql_deadlocks(server, ts);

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

-- 0.33.1: attacks seen in traffic (attacks.ts). An event is one request that was part of one; the caller's address is
-- kept here only, never with the request.
CREATE TABLE IF NOT EXISTS attacks (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, service TEXT NOT NULL, env TEXT, by TEXT NOT NULL, actor TEXT,
  severity TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS attacks_actor ON attacks(kind, service, actor, last_seen);
CREATE INDEX IF NOT EXISTS attacks_last ON attacks(last_seen);
CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, attack_id INTEGER, kind TEXT NOT NULL, service TEXT NOT NULL, env TEXT,
  client TEXT, account TEXT, method TEXT, path TEXT, status INTEGER, trace_id TEXT, what TEXT, sample TEXT
);
CREATE INDEX IF NOT EXISTS security_events_ts ON security_events(ts);
CREATE INDEX IF NOT EXISTS security_events_attack ON security_events(attack_id, ts);
CREATE INDEX IF NOT EXISTS security_events_client ON security_events(kind, client, ts);
CREATE INDEX IF NOT EXISTS security_events_account ON security_events(kind, account, ts);

-- 0.33.3: when each app last sent a sign-in with, and without, a caller to tie it to. Without one, guessing can't be seen.
CREATE TABLE IF NOT EXISTS sign_in_sight (service TEXT PRIMARY KEY, seen_ts INTEGER NOT NULL DEFAULT 0, unseen_ts INTEGER NOT NULL DEFAULT 0);

-- 0.33.2: the packages each instance has loaded (a list is shared by the instances that loaded the same), what the
-- advisory databases said about each name and version, and the vulnerabilities seen so far with what was decided.
CREATE TABLE IF NOT EXISTS package_lists (hash TEXT PRIMARY KEY, list TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS package_reports (
  service TEXT NOT NULL, env TEXT NOT NULL, instance TEXT NOT NULL, hash TEXT NOT NULL, node TEXT, bun TEXT, platform TEXT,
  imports INTEGER NOT NULL DEFAULT 1, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(service, env, instance)
);
CREATE TABLE IF NOT EXISTS package_checks (name TEXT NOT NULL, version TEXT NOT NULL, ts INTEGER NOT NULL, ids TEXT NOT NULL, PRIMARY KEY(name, version));
CREATE TABLE IF NOT EXISTS advisories (id TEXT PRIMARY KEY, modified TEXT, data TEXT, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vulnerabilities (name TEXT NOT NULL, advisory TEXT NOT NULL, first_seen INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', PRIMARY KEY(name, advisory));
CREATE TABLE IF NOT EXISTS vulnerability_issues (name TEXT PRIMARY KEY, issue_id INTEGER NOT NULL);
-- 0.33.4: the version each instance runs, and the SBOMs uploaded from CI for an app's versions ('' = for any).
CREATE TABLE IF NOT EXISTS app_versions (
  service TEXT NOT NULL, env TEXT NOT NULL, instance TEXT NOT NULL, version TEXT NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY(service, env, instance)
);
CREATE TABLE IF NOT EXISTS sboms (
  service TEXT NOT NULL, version TEXT NOT NULL, list TEXT NOT NULL, packages INTEGER NOT NULL, format TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(service, version)
);

-- Long-term roll-ups (see history.ts): hourly rows ('h'), merged into daily rows ('d') as they age.
CREATE TABLE IF NOT EXISTS history (
  res TEXT NOT NULL, series TEXT NOT NULL, t INTEGER NOT NULL, service TEXT NOT NULL, kind TEXT NOT NULL,
  name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '', n REAL NOT NULL DEFAULT 0, failed REAL NOT NULL DEFAULT 0,
  sum REAL NOT NULL DEFAULT 0, max REAL, hist TEXT, x TEXT,
  PRIMARY KEY (res, series, t, service, kind, name, version)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS history_name ON history(series, name, t);

-- 0.21: anomalies found without rules (see anomalies.ts). 'pending' rows are breaches not yet held long enough.
CREATE TABLE IF NOT EXISTS anomalies (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, signal TEXT NOT NULL, target TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL,
  system TEXT, direction TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, opened INTEGER, ended INTEGER, last_eval INTEGER NOT NULL,
  breaches INTEGER NOT NULL DEFAULT 0, normals INTEGER NOT NULL DEFAULT 0, value REAL NOT NULL, peak REAL NOT NULL, expected REAL NOT NULL,
  low REAL NOT NULL, high REAL NOT NULL, basis TEXT NOT NULL, samples INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
  version TEXT, detail TEXT
);
CREATE INDEX IF NOT EXISTS anomalies_state ON anomalies(state, key);
CREATE INDEX IF NOT EXISTS anomalies_target ON anomalies(target, service, name);

-- 0.30.0: forecasts (forecasts.ts): what is heading for a limit, and how it turned out.
CREATE TABLE IF NOT EXISTS forecasts (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, kind TEXT NOT NULL, service TEXT NOT NULL, instance TEXT, name TEXT NOT NULL,
  state TEXT NOT NULL, started INTEGER NOT NULL, formed INTEGER, ended INTEGER, last_eval INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0, value REAL NOT NULL, limit_value REAL NOT NULL, unit TEXT NOT NULL,
  slope REAL NOT NULL, eta INTEGER NOT NULL, first_eta INTEGER NOT NULL, confidence REAL NOT NULL, detail TEXT, outcome TEXT,
  anomaly_id INTEGER, notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS forecasts_state ON forecasts(state, key);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT DEFAULT 'open', severity TEXT DEFAULT 'medium',
  owner TEXT, due INTEGER, description TEXT, source_type TEXT, source_ref TEXT, service TEXT,
  created INTEGER, updated INTEGER, resolved_at INTEGER, fix_version TEXT, timeline TEXT DEFAULT '[]'
);
`;

/** The columns of the covering index the dashboard reads windows from. */
export const WINDOW_COLUMNS = 'kind, ts, duration, failed, status, service, name, method, env, queue_wait, user_id, sampled, tenant_id';

/** A span's place in a version's profile: a query (by statement), an outbound host, or a method. */
export const profileKey = (kind: string, name: string, statement: string | null, host: string | null): string =>
  kind === 'db' ? `query|${statement || name}` : kind === 'http' ? `outbound|${host || name}` : `method|${name}`;
const PROFILE_KEY_SQL = "CASE WHEN kind = 'db' THEN 'query|' || COALESCE(NULLIF(statement, ''), name) WHEN kind = 'http' THEN 'outbound|' || COALESCE(NULLIF(host, ''), name) ELSE 'method|' || name END";
/** Milliseconds as whole microseconds: sums of these are exact. */
export const micros = (ms: number): number => Math.round(ms * 1000);
const MICROS_SQL = (col: string) => `CAST(ROUND(${col} * 1000) AS INTEGER)`;

export const MINUTE = 60000;
/** The read cache's slot (see readWindow in queries.ts). */
export const SLOT_MS = 300000;
/** Bump the write marks of the slots these executions (rowids) are in. */
export function bumpSlotsOf(db: Db, ids: string): void {
  db.run(`INSERT INTO slot_marks(slot, v) SELECT DISTINCT CAST(ts / ${SLOT_MS} AS INTEGER) * ${SLOT_MS}, 1 FROM traces WHERE rowid IN (${ids}) ON CONFLICT(slot) DO UPDATE SET v = v + 1`);
}
/** Recompute the per-minute span totals of the minutes from `from` up to `to` from the spans still stored. */
export function rebuildSpanMinutes(db: Db, from: number, to: number): void {
  const lo = Number.isFinite(from) ? Math.floor(from / MINUTE) * MINUTE : -9e15;
  const hi = Number.isFinite(to) ? Math.ceil(to / MINUTE) * MINUTE : 9e15;
  db.run('DELETE FROM span_minutes WHERE t >= ? AND t < ?', lo, hi);
  db.run(`INSERT INTO span_minutes(operation, t, service, env, name, kind, calls, execs, self_us, total_us, traces)
    SELECT operation, CAST(ts / ${MINUTE} AS INTEGER) * ${MINUTE} m, service, COALESCE(env, ''), name, kind, COUNT(*), SUM(count), SUM(${MICROS_SQL('self')}), SUM(${MICROS_SQL('duration')}), COUNT(DISTINCT trace_row)
    FROM spans WHERE ts >= ? AND ts < ? AND operation IS NOT NULL GROUP BY operation, m, service, env, name, kind`, lo, hi);
}

/** Executions about to be deleted: take them out of their versions' totals. */
export function forgetTraces(db: Db, ids: string): void {
  for (const r of db.all<{ service: string; version: string; h: number; s: number }>(`SELECT service, version, SUM(kind = 'http') h, SUM(sampled = 1) s FROM traces WHERE id IN (${ids}) AND version IS NOT NULL GROUP BY service, version`)) {
    db.run('UPDATE trace_versions SET http_n = http_n - ?, sampled_n = sampled_n - ? WHERE service = ? AND version = ?', r.h, r.s, r.service, r.version);
  }
}

/** Spans about to be deleted (a WHERE clause over spans): take them out of their versions' profiles. */
export function forgetSpans(db: Db, where: string): void {
  for (const r of db.all<{ service: string; version: string; k: string; calls: number; us: number }>(
    `SELECT service, version, ${PROFILE_KEY_SQL} k, SUM(count) calls, SUM(${MICROS_SQL('self')}) us FROM spans WHERE ${where} AND version IS NOT NULL GROUP BY service, version, k`)) {
    db.run('UPDATE version_profile SET calls = calls - ?, self_us = self_us - ? WHERE service = ? AND version = ? AND key = ?', r.calls, r.us, r.service, r.version, r.k);
  }
  db.run('DELETE FROM version_profile WHERE calls <= 0');
}

const clean = (params: Param[]): SQLInputValue[] => params.map((p) => (p === undefined ? null : p));

/** Thin typed wrapper over node:sqlite's synchronous API. */
export class Db {
  readonly raw: DatabaseSync;

  /**
   * Another connection to a database the server already opened (for the background worker): no schema
   * changes and no checkpointing of its own, which stay with the server's connection.
   */
  static attach(file: string): Db {
    return new Db(file, true);
  }

  /** 0.33.0: the server's own encryption key for stored credentials, from its key file (vault.ts). */
  readonly fileKey: Key | null;

  constructor(file: string, attached = false) {
    this.fileKey = readFileKey(file);
    if (attached) {
      this.raw = new DatabaseSync(file);
      this.raw.exec('PRAGMA busy_timeout = 10000; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY; PRAGMA wal_autocheckpoint = 0;');
      return;
    }
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.raw = new DatabaseSync(file);
    // Before anything else: switching to WAL needs a lock, and another connection (a previous server's checkpoint
    // thread finishing, a backup) may hold it for a moment. Without this the open fails at once with "database is locked".
    this.raw.exec('PRAGMA busy_timeout = 10000;');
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
        pause: () => { this.paused = true; },
        resume: () => { this.paused = false; },
      });
    }
  }
  private file: string | null = null;
  /** True while the write-ahead log is being truncated: ingest holds its batches until it is done. */
  paused = false;
  /** The database file, or null in memory. */
  get path(): string | null { return this.file; }

  /** Columns added after a table first shipped; added in place so existing databases keep their data. */
  private migrate(): void {
    // Telemetry rows carry the environment they came from (0.11.1), so every view can filter by it.
    const ENV: Array<[string, string]> = [['env', 'TEXT']];
    const add: Record<string, Array<[string, string]>> = {
      traces: [...ENV, ['tenant_id', 'TEXT'], ['rpc_code', 'INTEGER']], spans: [...ENV, ['status', 'INTEGER'], ['rows', 'INTEGER'], ['error_text', 'TEXT'], ['rpc_code', 'INTEGER'], ['orm', 'TEXT'], ['via', 'TEXT'], ['pool_waiting', 'INTEGER'], ['pool_size', 'INTEGER'], ['session_id', 'INTEGER'], ['cache_hit', 'INTEGER']],
      // 0.21.1: anomalies that happened together share a group; links say why.
      // 0.22.2: where reading SQL Server's deadlock reports got to.
      mssql_servers: [['dl_file', 'TEXT'], ['dl_offset', 'INTEGER']],
      // 0.23.2: whose LLM call it was.
      llm_calls: [['user_id', 'TEXT'], ['tenant_id', 'TEXT'], ['service_tier', 'TEXT'], ['cache_write_1h_tokens', 'INTEGER']],
      // 0.23.3: LLM SLOs can be narrowed to one model.
      slos: [['model', 'TEXT']],
      // 0.26.4: the line of the app's code that leaked it.
      secret_groups: [['frame', 'TEXT']],
      // 0.30.2: the range a forecast first gave (for "came true within its range").
      forecasts: [['first_lo', 'INTEGER'], ['first_hi', 'INTEGER']],
      anomalies: [['group_id', 'INTEGER'], ['links', 'TEXT']], errors: [...ENV, ['tenant_id', 'TEXT']], logs: ENV, metrics: [...ENV, ['kind', 'TEXT'], ['instance', 'TEXT']],
      runtime: [...ENV,
        ['cpu_user', 'REAL'], ['cpu_system', 'REAL'], ['interval_ms', 'REAL'], ['cores', 'REAL'], ['cpu_limit', 'REAL'], ['heap_limit', 'REAL'], ['mem_limit', 'REAL'], ['tp_queue', 'REAL'], ['tp_threads', 'REAL'], ['platform', 'TEXT'],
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
    // 0.22.0: the SQL Server session (SPID) a statement ran on, so the collector's sessions lead to their requests.
    this.raw.exec('CREATE INDEX IF NOT EXISTS spans_session ON spans(session_id, ts) WHERE session_id IS NOT NULL');
    this.raw.exec('CREATE INDEX IF NOT EXISTS traces_env_ts ON traces(env, ts)');
    // 0.23.2: LLM spend by tenant and by user.
    this.raw.exec('CREATE INDEX IF NOT EXISTS llm_calls_tenant ON llm_calls(tenant_id, ts) WHERE tenant_id IS NOT NULL');
    this.raw.exec('CREATE INDEX IF NOT EXISTS llm_calls_user ON llm_calls(user_id, ts) WHERE user_id IS NOT NULL');
    // 0.18: tenants set by the app (getTenantId, setTenant, the OTLP tenant.id attribute).
    this.raw.exec('CREATE INDEX IF NOT EXISTS traces_tenant ON traces(tenant_id, ts) WHERE tenant_id IS NOT NULL');
    // 0.16: every column the dashboard's numbers need, so a window is read from this index alone (no table
    // rows, whose JSON detail makes them large). It starts with (kind, ts), so it replaces traces_kind_ts.
    // 0.18 added tenant_id to it: an older index is rebuilt once, under the same name.
    const win = this.raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'traces_window'").get() as { sql: string } | undefined;
    if (win && !win.sql.includes('tenant_id')) this.raw.exec('DROP INDEX traces_window');
    this.raw.exec(`CREATE INDEX IF NOT EXISTS traces_window ON traces(${WINDOW_COLUMNS})`);
    this.raw.exec('DROP INDEX IF EXISTS traces_kind_ts');
    // 0.16: per app version, totals kept at ingest (and taken back out by retention), so the release list and
    // verdicts don't scan every execution and span of every version: first/last execution, HTTP requests,
    // executions with span trees, and the span profile (calls and own time per query, outbound host, method).
    this.raw.exec(`CREATE TABLE IF NOT EXISTS trace_versions (service TEXT NOT NULL, version TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
      http_n INTEGER NOT NULL DEFAULT 0, http_first INTEGER, http_last INTEGER, sampled_n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(service, version))`);
    this.raw.exec(`CREATE TABLE IF NOT EXISTS version_profile (service TEXT NOT NULL, version TEXT NOT NULL, key TEXT NOT NULL,
      calls INTEGER NOT NULL, self_us INTEGER NOT NULL, PRIMARY KEY(service, version, key))`);
    if (!(this.raw.prepare("SELECT v FROM settings WHERE k = 'versions_backfill'").get())) {
      this.tx(() => {
        this.raw.exec(`INSERT OR REPLACE INTO trace_versions(service, version, first, last, http_n, http_first, http_last, sampled_n)
          SELECT service, version, MIN(ts), MAX(ts), SUM(kind = 'http'), MIN(CASE WHEN kind = 'http' THEN ts END), MAX(CASE WHEN kind = 'http' THEN ts END), SUM(sampled = 1)
          FROM traces WHERE version IS NOT NULL GROUP BY service, version`);
        this.raw.exec(`INSERT OR REPLACE INTO version_profile(service, version, key, calls, self_us)
          SELECT service, version, ${PROFILE_KEY_SQL} k, SUM(count), SUM(${MICROS_SQL('self')}) FROM spans WHERE version IS NOT NULL GROUP BY service, version, k`);
        this.raw.exec("INSERT INTO settings(k, v) VALUES('versions_backfill', '1') ON CONFLICT(k) DO NOTHING");
      });
    }
    // 0.16: a write mark per 5-minute slot of executions, bumped by every write or delete in the slot: the
    // read path keeps slots it has read in memory and reuses them while their mark is unchanged.
    this.raw.exec('CREATE TABLE IF NOT EXISTS slot_marks (slot INTEGER PRIMARY KEY, v INTEGER NOT NULL)');
    // 0.16: where each route's time goes (own time per span name), per minute, kept at ingest. A window reads
    // its whole minutes from here and only its partial first and last minute from the spans themselves.
    this.raw.exec(`CREATE TABLE IF NOT EXISTS span_minutes (operation TEXT NOT NULL, t INTEGER NOT NULL, service TEXT NOT NULL, env TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, calls INTEGER NOT NULL, execs INTEGER NOT NULL, self_us INTEGER NOT NULL, total_us INTEGER NOT NULL, traces INTEGER NOT NULL,
      PRIMARY KEY(operation, t, service, env, name, kind)) WITHOUT ROWID`);
    this.raw.exec('CREATE INDEX IF NOT EXISTS span_minutes_t ON span_minutes(t)');
    if (!(this.raw.prepare("SELECT v FROM settings WHERE k = 'span_minutes_backfill'").get())) {
      this.tx(() => {
        rebuildSpanMinutes(this, -Infinity, Infinity);
        this.raw.exec("INSERT INTO settings(k, v) VALUES('span_minutes_backfill', '1') ON CONFLICT(k) DO NOTHING");
      });
    }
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
    // IMMEDIATE: take the write lock up front. With two connections writing, a transaction that read first
    // could not upgrade to a write after the other one committed (SQLITE_BUSY_SNAPSHOT, not retried).
    this.raw.exec('BEGIN IMMEDIATE');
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

/** Settings that hold credentials are encrypted when there is a key (0.33.0, vault.ts). */
export function getSetting(db: Db, k: string): string | null {
  const v = db.get<{ v: string }>('SELECT v FROM settings WHERE k = ?', k)?.v ?? null;
  return v && SECRET_SETTINGS.has(k) ? open(v, `settings.${k}`, db) : v;
}

export function setSetting(db: Db, k: string, v: string): void {
  db.run('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, SECRET_SETTINGS.has(k) ? seal(v, `settings.${k}`, db) : v);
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
    add('Anomalies', 'anomaly', {});
    add('Went quiet', 'silence', { windowMin: 15 });
    add('Slow p95 latency', 'p95_latency', { mode: 'threshold', windowMin: 10, threshold: 1500, op: '>', minRequests: 20 });
    setSetting(db, 'starter_alerts', '1');
  }
  // Projects from before 0.21 get the in-app anomaly rule once (new projects get it with the starter rules above).
  if (!getSetting(db, 'anomaly_alert')) {
    if (!db.get("SELECT 1 FROM alert_rules WHERE type = 'anomaly'")) {
      db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin, create_issue) VALUES(?, ?, ?, ?, ?, 1, 0)', 'Anomalies', 'anomaly', '{}', '[{"type":"inapp"}]', Date.now());
    }
    setSetting(db, 'anomaly_alert', '1');
  }
  // 0.30.0: every project gets the forecast alert once (in the app only; add email or Slack to be told ahead).
  if (!getSetting(db, 'forecast_alert')) {
    if (!db.get("SELECT 1 FROM alert_rules WHERE type = 'forecast'")) {
      db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin, create_issue) VALUES(?, ?, ?, ?, ?, 1, 0)', 'Forecasts', 'forecast', '{"horizonHours":24}', '[{"type":"inapp"}]', Date.now());
    }
    setSetting(db, 'forecast_alert', '1');
  }
  // 0.33.1: every project gets the attack alert once.
  if (!getSetting(db, 'attack_alert')) {
    if (!db.get("SELECT 1 FROM alert_rules WHERE type = 'attack'")) {
      db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin, create_issue) VALUES(?, ?, ?, ?, ?, 1, 0)', 'Attack on an app', 'attack', '{}', '[{"type":"inapp"}]', Date.now());
    }
    setSetting(db, 'attack_alert', '1');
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

export function retention(db: Db, days: number, now = Date.now()): void {
  const cutoff = now - days * 86400000;
  // In slices of a few thousand rows, each its own transaction: ingest gets the write lock in between instead
  // of waiting behind an hour's worth of deletes. Versions' totals lose what each slice deletes.
  const slice = (table: string, cut: number) => {
    for (;;) {
      const ids = db.all<{ id: number }>(`SELECT rowid id FROM ${table} WHERE ts < ? LIMIT ${RETENTION_SLICE}`, cut).map((r) => r.id);
      if (!ids.length) return;
      const list = ids.join(',');
      db.tx(() => {
        if (table === 'traces') { forgetTraces(db, list); bumpSlotsOf(db, list); }
        if (table === 'spans') forgetSpans(db, `rowid IN (${list})`);
        db.run(`DELETE FROM ${table} WHERE rowid IN (${list})`);
      });
      if (ids.length < RETENTION_SLICE) return;
    }
  };
  // Features' tables (SQL Server, LLM calls) go with the same window.
  for (const t of ['traces', 'spans', 'errors', 'logs', 'runtime', 'metrics', 'alert_events', ...FEATURE_FACTS.flatMap((f) => f.tables)]) slice(t, cutoff);
  // Blocking episodes go with the window too (an open one is kept, however long it has lasted).
  db.run('DELETE FROM mssql_blocking WHERE ts < ? AND ended IS NOT NULL', cutoff);
  // Secret findings are evidence for a security fix: kept for at least 90 days whatever the raw retention.
  slice('secret_findings', Math.min(cutoff, now - 90 * 86400000));
  // Security events hold addresses: they go with the raw data, and failed sign-ins that never became an attack after a day.
  slice('security_events', cutoff);
  db.run('DELETE FROM security_events WHERE attack_id IS NULL AND ts < ?', now - 86400000);
  db.run('DELETE FROM attacks WHERE last_seen < ?', Math.min(cutoff, now - 30 * 86400000));
  db.run('DELETE FROM ingest_batches WHERE ts < ?', now - BATCH_IDS_KEPT_MS);
  db.tx(() => {
    db.run('DELETE FROM slot_marks WHERE slot < ?', cutoff - 86400000);
    // Span minutes: whole minutes before the cutoff go; the minute it falls in is recounted.
    db.run('DELETE FROM span_minutes WHERE t < ?', Math.floor(cutoff / MINUTE) * MINUTE);
    if (cutoff % MINUTE) rebuildSpanMinutes(db, cutoff, cutoff + 1);
    // Versions: gone with their last execution, otherwise starting at their oldest one still kept.
    db.run('DELETE FROM trace_versions WHERE last < ?', cutoff);
    db.run('DELETE FROM version_profile WHERE NOT EXISTS (SELECT 1 FROM trace_versions v WHERE v.service = version_profile.service AND v.version = version_profile.version)');
    db.run('UPDATE trace_versions SET first = (SELECT MIN(ts) FROM traces t WHERE t.service = trace_versions.service AND t.version = trace_versions.version) WHERE first < ?', cutoff);
    db.run(`UPDATE trace_versions SET http_first = (SELECT MIN(ts) FROM traces t WHERE t.service = trace_versions.service AND t.version = trace_versions.version AND t.kind = 'http'),
      http_last = CASE WHEN http_n > 0 THEN http_last END WHERE http_first < ?`, cutoff);
  });
}
const RETENTION_SLICE = 5000;
/** How long a batch id is remembered (0.32.9). */
export const BATCH_IDS_KEPT_MS = 86400000;

const batchId = (id: unknown): string | null => (typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null);
/** 0.32.9: whether this SDK batch was stored before (sent again after a timeout). Ids that aren't a short token aren't checked. */
export function batchStored(db: Db, id: unknown): boolean {
  const k = batchId(id);
  return !!k && !!db.get('SELECT 1 FROM ingest_batches WHERE id = ?', k);
}
/** Notes a batch as stored; call it inside the batch's transaction, so the id is kept only if the batch is. */
export function noteBatch(db: Db, id: unknown, now = Date.now()): void {
  const k = batchId(id);
  if (k) db.run('INSERT OR IGNORE INTO ingest_batches(id, ts) VALUES (?, ?)', k, now);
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
