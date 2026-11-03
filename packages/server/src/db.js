import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS keys (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE NOT NULL,
  created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY, first_seen INTEGER, last_seen INTEGER, environment TEXT,
  sdk TEXT, node TEXT, frameworks TEXT, instances TEXT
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

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT DEFAULT 'open', severity TEXT DEFAULT 'medium',
  owner TEXT, due INTEGER, description TEXT, source_type TEXT, source_ref TEXT, service TEXT,
  created INTEGER, updated INTEGER, resolved_at INTEGER, fix_version TEXT, timeline TEXT DEFAULT '[]'
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

export function getSetting(db, k, fallback = null) {
  const r = db.prepare('SELECT v FROM settings WHERE k = ?').get(k);
  return r ? r.v : fallback;
}

export function setSetting(db, k, v) {
  db.prepare('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
}

export const randomKey = (prefix) => `${prefix}_${crypto.randomBytes(18).toString('base64url')}`;

/** First run: create a default ingest key, MCP token, session secret and starter alerts. */
export function bootstrap(db, { defaultKey } = {}) {
  const created = [];
  if (!db.prepare('SELECT 1 FROM keys LIMIT 1').get()) {
    const key = defaultKey || randomKey('tb_live');
    db.prepare('INSERT INTO keys(name, key, created) VALUES(?, ?, ?)').run('default', key, Date.now());
    created.push({ type: 'key', key });
  }
  if (!getSetting(db, 'mcp_token')) setSetting(db, 'mcp_token', randomKey('tb_mcp'));
  if (!getSetting(db, 'session_secret')) setSetting(db, 'session_secret', crypto.randomBytes(32).toString('hex'));
  if (!getSetting(db, 'starter_alerts')) {
    const ins = db.prepare('INSERT INTO alert_rules(name, type, params, channels, created, builtin) VALUES(?, ?, ?, ?, ?, 1)');
    const now = Date.now();
    ins.run('Unusual error rate', 'error_rate', JSON.stringify({ mode: 'anomaly', windowMin: 15, minRequests: 20, threshold: 2 }), '[{"type":"inapp"}]', now);
    ins.run('New error group', 'new_error_group', JSON.stringify({}), '[{"type":"inapp"}]', now);
    ins.run('Went quiet', 'silence', JSON.stringify({ windowMin: 15 }), '[{"type":"inapp"}]', now);
    ins.run('Slow p95 latency', 'p95_latency', JSON.stringify({ mode: 'threshold', windowMin: 10, threshold: 1500, op: '>', minRequests: 20 }), '[{"type":"inapp"}]', now);
    setSetting(db, 'starter_alerts', '1');
  }
  return created;
}

export function retention(db, days) {
  const cutoff = Date.now() - days * 86400000;
  db.exec('BEGIN');
  try {
    for (const t of ['traces', 'spans', 'errors', 'logs', 'runtime', 'metrics']) db.prepare(`DELETE FROM ${t} WHERE ts < ?`).run(cutoff);
    db.prepare('DELETE FROM alert_events WHERE ts < ?').run(cutoff);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
