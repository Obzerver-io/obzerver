// Service level objectives: good-event ratio over a rolling window, error budget,
// burn rates, and multi-window burn-rate alerts (Google SRE workbook style).
import type { Db, Row } from './db.js';
import type { Channel } from './alerts.js';
import { openChannels, sealChannels } from './vault.js';

export interface Slo {
  id: number;
  name: string;
  description: string | null;
  /** 'http' requests, 'job' runs, or (0.23.3) 'llm' calls */
  kind: 'http' | 'job' | 'llm';
  service: string | null;
  /** route or job name; null = every operation of the service */
  operation: string | null;
  /** target percentage of good events, e.g. 99.5 */
  target: number;
  /** if set, an event is only good when it is also faster than this. For LLM calls: the time to the first token when
   *  streamed (what a user waits for), the whole call otherwise. */
  latencyMs: number | null;
  /** LLM SLOs: only calls to this model; null = every model */
  model: string | null;
  windowDays: number;
  channels: Channel[];
  created: number;
  updated: number;
}

export interface SloInput {
  name?: string; description?: string | null; kind?: string; service?: string | null; operation?: string | null;
  target?: number; latencyMs?: number | null; windowDays?: number; channels?: Channel[]; model?: string | null;
}

export type SloState = 'healthy' | 'at_risk' | 'burning' | 'exhausted' | 'no_data';

export interface BurnRates { m5: number | null; m30: number | null; h1: number | null; h6: number | null; d1: number | null }

export interface SloStatus {
  slo: Slo;
  state: SloState;
  total: number;
  bad: number;
  /** achieved good ratio, percent */
  sli: number | null;
  /** fraction of the error budget left: 1 = untouched, 0 = spent, negative = overspent */
  budgetRemaining: number | null;
  /** bad events still allowed in this window */
  budgetEventsLeft: number | null;
  burn: BurnRates;
  /** true when retention is shorter than the SLO window */
  partialWindow: boolean;
  dataSince: number | null;
}

/** Fast burn pages, slow burn tickets: thresholds from the SRE workbook for a 30-day budget. */
export const BURN_ALERTS = {
  fast: { long: 3600e3, short: 5 * 60e3, factor: 14.4, label: 'fast burn (1h & 5m)' },
  slow: { long: 6 * 3600e3, short: 30 * 60e3, factor: 6, label: 'slow burn (6h & 30m)' },
} as const;
export type BurnSpeed = keyof typeof BURN_ALERTS;

const parse = <T>(s: unknown, fb: T): T => { try { return typeof s === 'string' ? (JSON.parse(s) as T) : fb; } catch { return fb; } };
const round = (v: number | null, d = 3): number | null => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export function toSlo(r: Row): Slo {
  return {
    id: r.id, name: r.name, description: r.description, kind: r.kind === 'job' || r.kind === 'llm' ? r.kind : 'http', service: r.service, operation: r.operation, model: r.model ?? null,
    target: r.target, latencyMs: r.latency_ms, windowDays: r.window_days, channels: parse<Channel[]>(openChannels(r.channels, 'slos'), [{ type: 'inapp' }]), created: r.created, updated: r.updated,
  };
}

export function validateSlo(b: SloInput): string | null {
  if (!b.name || !String(b.name).trim()) return 'name is required';
  const t = Number(b.target);
  if (!Number.isFinite(t) || t <= 0 || t >= 100) return 'target must be between 0 and 100 (exclusive), e.g. 99.5';
  const w = Number(b.windowDays ?? 7);
  if (!Number.isInteger(w) || w < 1 || w > 90) return 'windowDays must be a whole number between 1 and 90';
  if (b.latencyMs != null && (!Number.isFinite(Number(b.latencyMs)) || Number(b.latencyMs) <= 0)) return 'latencyMs must be a positive number';
  return null;
}

/** Where an SLO's events are: requests and jobs in traces, LLM calls in llm_calls (every call, sampled or not). */
const tableOf = (slo: Slo) => (slo.kind === 'llm' ? 'llm_calls' : 'traces');

function scope(slo: Slo): { sql: string; args: Array<string | number> } {
  if (slo.kind === 'llm') {
    let sql = '1 = 1';
    const args: Array<string | number> = [];
    if (slo.service) { sql += ' AND service = ?'; args.push(slo.service); }
    if (slo.operation) { sql += ' AND operation = ?'; args.push(slo.operation); }
    if (slo.model) { sql += ' AND model = ?'; args.push(slo.model); }
    return { sql, args };
  }
  let sql = 'kind = ?';
  const args: Array<string | number> = [slo.kind];
  if (slo.service) { sql += ' AND service = ?'; args.push(slo.service); }
  if (slo.operation) { sql += ' AND name = ?'; args.push(slo.operation); }
  return { sql, args };
}

/** SQL expression that is 1 for a bad event. */
function badExpr(slo: Slo): { sql: string; args: number[] } {
  // An LLM call is bad when it failed (429s included: the user got no answer) or kept the user waiting too long.
  if (slo.kind === 'llm') {
    if (slo.latencyMs) return { sql: '(CASE WHEN error IS NOT NULL OR COALESCE(ttft_ms, duration) > ? THEN 1 ELSE 0 END)', args: [slo.latencyMs] };
    return { sql: '(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END)', args: [] };
  }
  if (slo.latencyMs) return { sql: '(CASE WHEN failed = 1 OR status >= 500 OR duration > ? THEN 1 ELSE 0 END)', args: [slo.latencyMs] };
  return { sql: '(CASE WHEN failed = 1 OR status >= 500 THEN 1 ELSE 0 END)', args: [] };
}

export function counts(db: Db, slo: Slo, from: number, to: number): { total: number; bad: number } {
  const s = scope(slo);
  const b = badExpr(slo);
  const r = db.get<{ total: number; bad: number | null }>(`SELECT COUNT(*) total, SUM(${b.sql}) bad FROM ${tableOf(slo)} WHERE ${s.sql} AND ts > ? AND ts <= ?`, ...b.args, ...s.args, from, to)!;
  return { total: r.total, bad: r.bad || 0 };
}

/** Error rate over the lookback divided by the allowed error rate. */
export function burnRate(db: Db, slo: Slo, lookbackMs: number, now = Date.now()): { rate: number | null; total: number } {
  const c = counts(db, slo, now - lookbackMs, now);
  if (!c.total) return { rate: null, total: 0 };
  return { rate: c.bad / c.total / (1 - slo.target / 100), total: c.total };
}

export function sloStatus(db: Db, slo: Slo, now = Date.now(), firing = false): SloStatus {
  const windowMs = slo.windowDays * 86400e3;
  const { total, bad } = counts(db, slo, now - windowMs, now);
  const allowedBad = total * (1 - slo.target / 100);
  const s = scope(slo);
  const since = db.get<{ first: number | null }>(`SELECT MIN(ts) first FROM ${tableOf(slo)} WHERE ${s.sql}`, ...s.args)!.first;
  const burn: BurnRates = {
    m5: round(burnRate(db, slo, 5 * 60e3, now).rate, 2),
    m30: round(burnRate(db, slo, 30 * 60e3, now).rate, 2),
    h1: round(burnRate(db, slo, 3600e3, now).rate, 2),
    h6: round(burnRate(db, slo, 6 * 3600e3, now).rate, 2),
    d1: round(burnRate(db, slo, 86400e3, now).rate, 2),
  };
  const budgetRemaining = total ? (allowedBad > 0 ? 1 - bad / allowedBad : bad ? -1 : 1) : null;
  let state: SloState = 'healthy';
  if (!total) state = 'no_data';
  else if (budgetRemaining! <= 0) state = 'exhausted';
  else if (firing || (burn.h1 ?? 0) > BURN_ALERTS.fast.factor) state = 'burning';
  else if (budgetRemaining! < 0.25 || (burn.h6 ?? 0) > BURN_ALERTS.slow.factor) state = 'at_risk';
  return {
    slo, state, total, bad,
    sli: total ? round((1 - bad / total) * 100, 3) : null,
    budgetRemaining: round(budgetRemaining, 4),
    budgetEventsLeft: total ? Math.floor(allowedBad - bad) : null,
    burn,
    partialWindow: !since || since > now - windowMs,
    dataSince: since,
  };
}

/** Per-bucket SLI and the budget burn-down across the window. */
export function sloHistory(db: Db, slo: Slo, now = Date.now()) {
  const windowMs = slo.windowDays * 86400e3;
  const from = now - windowMs;
  const bucket = slo.windowDays <= 2 ? 3600e3 / 2 : slo.windowDays <= 7 ? 3600e3 : slo.windowDays <= 30 ? 6 * 3600e3 : 86400e3;
  const s = scope(slo);
  const b = badExpr(slo);
  const rows = db.all<{ k: number; total: number; bad: number | null }>(
    `SELECT CAST((ts - ?) / ? AS INTEGER) k, COUNT(*) total, SUM(${b.sql}) bad FROM ${tableOf(slo)} WHERE ${s.sql} AND ts > ? AND ts <= ? GROUP BY k ORDER BY k`,
    from, bucket, ...b.args, ...s.args, from, now);
  const byK = new Map(rows.map((r) => [r.k, r]));
  const n = Math.ceil(windowMs / bucket);
  const grandTotal = rows.reduce((a, r) => a + r.total, 0);
  const allowed = grandTotal * (1 - slo.target / 100);
  let cumBad = 0;
  const firstK = rows.length ? rows[0].k : n;
  const points = [];
  for (let k = 0; k < n; k++) {
    const r = byK.get(k);
    const total = r?.total ?? 0;
    const bad = r?.bad ?? 0;
    cumBad += bad;
    points.push({
      t: from + k * bucket,
      total, bad,
      sli: total ? round((1 - bad / total) * 100, 3) : null,
      // No line before the first event: an empty past is not an unspent budget.
      budget: k < firstK ? null : allowed > 0 ? round((1 - cumBad / allowed) * 100, 2) : cumBad ? -100 : 100,
    });
  }
  return { bucketMs: bucket, points };
}

// ------------------------------------------------------------------ persistence

/** Burn-rate alert rules are owned by the SLO and kept in step with it. */
export function syncBurnRules(db: Db, slo: Slo): void {
  const existing = db.all<{ id: number; params: string }>("SELECT id, params FROM alert_rules WHERE type = 'slo_burn'")
    .filter((r) => parse<{ sloId?: number }>(r.params, {}).sloId === slo.id);
  for (const speed of Object.keys(BURN_ALERTS) as BurnSpeed[]) {
    const cfg = BURN_ALERTS[speed];
    const params = JSON.stringify({ sloId: slo.id, speed, threshold: cfg.factor, op: '>', minRequests: 10 });
    const name = `SLO ${slo.name}: ${cfg.label}`;
    const row = existing.find((r) => parse<{ speed?: string }>(r.params, {}).speed === speed);
    if (row) db.run('UPDATE alert_rules SET name = ?, params = ?, channels = ? WHERE id = ?', name, params, sealChannels(slo.channels, 'alert_rules', db), row.id);
    else db.run('INSERT INTO alert_rules(name, type, params, channels, created, builtin) VALUES(?, ?, ?, ?, ?, 1)', name, 'slo_burn', params, sealChannels(slo.channels, 'alert_rules', db), Date.now());
  }
}

export function burnRulesFor(db: Db, sloId: number): Row[] {
  return db.all("SELECT * FROM alert_rules WHERE type = 'slo_burn'").filter((r) => parse<{ sloId?: number }>(r.params, {}).sloId === sloId);
}

export function saveSlo(db: Db, b: SloInput, id?: number): number {
  const now = Date.now();
  const vals = [
    String(b.name).trim(), b.description ?? null, b.kind === 'job' || b.kind === 'llm' ? b.kind : 'http', b.service || null, b.operation || null,
    Number(b.target), b.latencyMs ? Number(b.latencyMs) : null, Number(b.windowDays ?? 7), sealChannels(b.channels?.length ? b.channels : [{ type: 'inapp' }], 'slos', db),
    b.kind === 'llm' ? (b.model || null) : null,
  ];
  let sloId = id;
  if (id) db.run('UPDATE slos SET name = ?, description = ?, kind = ?, service = ?, operation = ?, target = ?, latency_ms = ?, window_days = ?, channels = ?, model = ?, updated = ? WHERE id = ?', ...vals, now, id);
  else sloId = db.run('INSERT INTO slos(name, description, kind, service, operation, target, latency_ms, window_days, channels, model, created, updated) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...vals, now, now).lastId;
  syncBurnRules(db, toSlo(db.get('SELECT * FROM slos WHERE id = ?', sloId)!));
  return sloId!;
}

export function deleteSlo(db: Db, id: number): void {
  for (const r of burnRulesFor(db, id)) db.run('DELETE FROM alert_rules WHERE id = ?', r.id);
  db.run('DELETE FROM slos WHERE id = ?', id);
}

export function listSlos(db: Db, now = Date.now()): SloStatus[] {
  return db.all('SELECT * FROM slos ORDER BY name').map((r) => {
    const slo = toSlo(r);
    const firing = burnRulesFor(db, slo.id).some((x) => x.state === 'firing');
    return sloStatus(db, slo, now, firing);
  });
}
