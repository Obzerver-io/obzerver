import { withProject } from './projects.js';
import { percentile, readColumns } from './queries.js';
import { maxOf, minOf } from './mathutil.js';
import { baseline, type Baseline } from './history.js';
import { describeLeak, type SecretGroupEvent } from './secrets.js';
import { describeAttack, type AttackEvent } from './attacks.js';
import { describeVulnerability, linkVulnIssue, packageTitle, type Finding, type VulnEvent, type VulnPackage } from './vulnerabilities.js';
import type { Db, Row } from './db.js';
import { openChannels } from './vault.js';
import type { NewErrorGroup } from './ingest.js';
import { view as anomalyView, type Transition as AnomalyTransition } from './anomalies.js';
import { LIKELY, view as forecastView, type ForecastTransition } from './forecasts.js';
import { investigation } from './investigation.js';
import { alertEmail, parseRecipients, sendMail } from './mailer.js';
import { BURN_ALERTS, burnRate, toSlo, type BurnSpeed } from './slos.js';

export type RuleType =
  | 'error_rate' | 'p95_latency' | 'avg_latency' | 'throughput' | 'job_failure_rate' | 'job_queue_wait'
  | 'silence' | 'job_silence' | 'log_pattern' | 'new_error_group' | 'event_loop_delay' | 'memory' | 'cpu' | 'custom_metric' | 'slo_burn'
  | 'secret_leak' | 'attack' | 'vulnerability' | 'anomaly' | 'rate_limited' | 'rate_limited_users'
  // 0.30.0: forecasts.
  | 'forecast'
  // 0.23.3: LLM calls.
  | 'llm_cost' | 'llm_error_rate' | 'llm_rate_limited' | 'llm_ttft';

export const RULE_TYPES: Record<RuleType, { label: string; unit: string; family: string }> = {
  error_rate: { label: 'Request error rate (5xx %)', unit: '%', family: 'Request' },
  p95_latency: { label: 'Request p95 latency', unit: 'ms', family: 'Request' },
  avg_latency: { label: 'Request average latency', unit: 'ms', family: 'Request' },
  throughput: { label: 'Request throughput', unit: 'rpm', family: 'Request' },
  job_failure_rate: { label: 'Job failure rate', unit: '%', family: 'Job' },
  job_queue_wait: { label: 'Job p95 queue wait', unit: 'ms', family: 'Job' },
  silence: { label: 'Telemetry silence', unit: 'min', family: 'Absence' },
  job_silence: { label: 'Job silence', unit: 'min', family: 'Absence' },
  log_pattern: { label: 'Matching log lines', unit: 'lines', family: 'Logs' },
  new_error_group: { label: 'New error group', unit: '', family: 'Errors' },
  event_loop_delay: { label: 'Event loop delay p99', unit: 'ms', family: 'Runtime' },
  memory: { label: 'Memory (RSS)', unit: 'MB', family: 'Runtime' },
  cpu: { label: 'CPU', unit: '%', family: 'Runtime' },
  custom_metric: { label: 'Custom metric', unit: '', family: 'Custom' },
  slo_burn: { label: 'SLO burn rate', unit: '×', family: 'SLO' },
  secret_leak: { label: 'Secret leaked (logs, errors, LLM prompts)', unit: '', family: 'Security' },
  attack: { label: 'Attack on an app', unit: '', family: 'Security' },
  vulnerability: { label: 'Known vulnerability in a package', unit: '', family: 'Security' },
  anomaly: { label: 'Anomaly detected', unit: '', family: 'Anomalies' },
  forecast: { label: 'Forecast: something will run out', unit: '', family: 'Anomalies' },
  rate_limited: { label: 'Rate-limited requests (429 %)', unit: '%', family: 'Request' },
  rate_limited_users: { label: 'Users rate-limited (429)', unit: 'users', family: 'Request' },
  llm_cost: { label: 'LLM cost', unit: 'USD', family: 'LLM' },
  llm_error_rate: { label: 'LLM call failure rate', unit: '%', family: 'LLM' },
  llm_rate_limited: { label: 'LLM calls rate-limited by the provider (429 %)', unit: '%', family: 'LLM' },
  llm_ttft: { label: 'LLM time to first token, p95', unit: 'ms', family: 'LLM' },
};

export const isRuleType = (t: unknown): t is RuleType => typeof t === 'string' && t in RULE_TYPES;

export interface RuleParams {
  mode?: 'threshold' | 'anomaly';
  /** Anomaly mode only: also require the value to be unusual for this hour of the week (default true). */
  seasonal?: boolean;
  threshold?: number;
  op?: '>' | '<';
  windowMin?: number;
  minRequests?: number;
  service?: string;
  route?: string;
  pattern?: string;
  levels?: string[];
  logger?: string;
  metric?: string;
  agg?: 'sum' | 'avg' | 'max' | 'min';
  labels?: Record<string, string>;
  mute?: { from?: number; to?: number; days?: number[] };
  /** slo_burn rules (managed by the SLO) */
  sloId?: number;
  speed?: BurnSpeed;
  /** anomaly rules: only these signals (all when empty). */
  signals?: string[];
  /** anomaly rules: one notification per group of anomalies that happen together (default true). */
  grouped?: boolean;
  /** forecast rules: only these kinds (memory, pool, slo, capacity; all when empty), and only when likely and due within this many hours (default 24). */
  kinds?: string[];
  horizonHours?: number;
  /** LLM rules: only calls to this model (as asked for). */
  model?: string;
  /** attack rules: `serious` (default) or `every`, scanners that found nothing included. */
  attacks?: 'serious' | 'every';
  /** Rules created from Simple mode's "Tell me when…" switches. */
  preset?: string;
}

export interface Channel { type: 'inapp' | 'slack' | 'webhook' | 'email'; url?: string; /** email: comma-separated recipients */ to?: string }

export interface Rule {
  id: number;
  name: string;
  type: RuleType;
  params: RuleParams;
  channels: Channel[];
  enabled: boolean;
  state: 'ok' | 'firing';
  create_issue: boolean;
}

export interface Delivery { type: string; ok: boolean; status?: number; error?: string }

const parse = <T>(s: unknown, fb: T): T => { try { return typeof s === 'string' ? (JSON.parse(s) as T) : fb; } catch { return fb; } };

export const toRule = (r: Row): Rule => ({
  id: r.id, name: r.name, type: r.type, params: parse<RuleParams>(r.params, {}), channels: parse<Channel[]>(openChannels(r.channels, 'alert_rules'), []),
  enabled: !!r.enabled, state: r.state === 'firing' ? 'firing' : 'ok', create_issue: !!r.create_issue,
});

interface Measurement { value: number; n: number; extra?: number }

function scopeSql(p: RuleParams): { sql: string; args: string[] } {
  const cond: string[] = [];
  const args: string[] = [];
  if (p.service) { cond.push('service = ?'); args.push(p.service); }
  if (p.route) { cond.push('name = ?'); args.push(p.route); }
  return { sql: cond.length ? ` AND ${cond.join(' AND ')}` : '', args };
}

const SEASONAL: Partial<Record<RuleType, [string, keyof Pick<Baseline, 'failureRate' | 'p95' | 'avg' | 'callsPerHour' | 'queueWaitP95'>, number]>> = {
  error_rate: ['http', 'failureRate', 1], p95_latency: ['http', 'p95', 1], avg_latency: ['http', 'avg', 1],
  throughput: ['http', 'callsPerHour', 1 / 60], job_failure_rate: ['job', 'failureRate', 1], job_queue_wait: ['job', 'queueWaitP95', 1],
};

/** The normal range for this rule's metric at this hour, learned from earlier weeks or days; null without enough history. */
export function seasonalRange(db: Db, type: RuleType, p: RuleParams, at: number): { expected: number; high: number; description: string } | null {
  const m = SEASONAL[type];
  if (!m || p.seasonal === false) return null;
  const b = baseline(db, { series: 'op', kind: m[0], service: p.service || null, name: p.route || null }, at);
  const r = b[m[1]];
  if (!b.basis || !r) return null;
  return { expected: r.expected * m[2], high: r.high * m[2], description: b.description };
}

/** The rule's metric for the window ending at `to`, or null if there is nothing to judge. */
function measure(db: Db, type: RuleType, p: RuleParams, to: number): Measurement | null {
  const windowMs = (Number(p.windowMin) || 10) * 60000;
  const from = to - windowMs;
  const sc = scopeSql(p);
  // Sorted values from the covering index, as a Float64Array (no row objects).
  const durations = (kind: string, col = 'duration'): Float64Array => {
    const c = readColumns(db, `kind = ? AND ts > ? AND ts <= ?${sc.sql}`, [kind, from, to, ...sc.args], { queueWait: col === 'queue_wait' });
    const v = col === 'queue_wait' ? c.qw! : c.d;
    return v.filter((x) => !Number.isNaN(x)).sort();
  };
  switch (type) {
    case 'error_rate': {
      const r = db.get<{ n: number; f: number | null }>(`SELECT COUNT(*) n, SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) f FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`, from, to, ...sc.args)!;
      return { value: r.n ? ((r.f || 0) / r.n) * 100 : 0, n: r.n, extra: r.f || 0 };
    }
    case 'rate_limited': {
      const r = db.get<{ n: number; f: number | null }>(`SELECT COUNT(*) n, SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) f FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`, from, to, ...sc.args)!;
      return { value: r.n ? ((r.f || 0) / r.n) * 100 : 0, n: r.n, extra: r.f || 0 };
    }
    case 'rate_limited_users': {
      const r = db.get<{ u: number; n: number }>(`SELECT COUNT(DISTINCT user_id) u, COUNT(*) n FROM traces WHERE kind = 'http' AND status = 429 AND user_id IS NOT NULL AND ts > ? AND ts <= ?${sc.sql}`, from, to, ...sc.args)!;
      return { value: r.u, n: r.n };
    }
    // 0.23.3: LLM calls, from llm_calls (every call, sampled or not). The route is the operation that made the call.
    case 'llm_cost':
    case 'llm_error_rate':
    case 'llm_rate_limited':
    case 'llm_ttft': {
      const cond: string[] = ['ts > ?', 'ts <= ?'];
      const args: Array<string | number> = [from, to];
      if (p.service) { cond.push('service = ?'); args.push(p.service); }
      if (p.route) { cond.push('operation = ?'); args.push(p.route); }
      if (p.model) { cond.push('model = ?'); args.push(p.model); }
      const where = cond.join(' AND ');
      if (type === 'llm_ttft') {
        const v = db.all<{ v: number }>(`SELECT ttft_ms v FROM llm_calls WHERE ${where} AND ttft_ms IS NOT NULL ORDER BY ttft_ms`, ...args).map((r) => r.v);
        return { value: v.length ? percentile(v, 95) ?? 0 : 0, n: v.length };
      }
      const r = db.get<{ n: number; f: number | null; rl: number | null; c: number | null }>(
        `SELECT COUNT(*) n, SUM(error IS NOT NULL) f, SUM(status = 429) rl, SUM(cost) c FROM llm_calls WHERE ${where}`, ...args)!;
      if (type === 'llm_cost') return { value: r.c ?? 0, n: r.n };
      const bad = (type === 'llm_rate_limited' ? r.rl : r.f) || 0;
      return { value: r.n ? (bad / r.n) * 100 : 0, n: r.n, extra: bad };
    }
    case 'p95_latency':
    case 'avg_latency': {
      const d = durations('http');
      if (!d.length) return { value: 0, n: 0 };
      return { value: type === 'p95_latency' ? percentile(d as unknown as number[], 95) ?? 0 : d.reduce((a, b) => a + b, 0) / d.length, n: d.length };
    }
    case 'throughput': {
      const r = db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces WHERE kind = 'http' AND ts > ? AND ts <= ?${sc.sql}`, from, to, ...sc.args)!;
      return { value: r.n / (windowMs / 60000), n: r.n };
    }
    case 'job_failure_rate': {
      const r = db.get<{ n: number; f: number | null }>(`SELECT COUNT(*) n, SUM(failed) f FROM traces WHERE kind = 'job' AND ts > ? AND ts <= ?${sc.sql}`, from, to, ...sc.args)!;
      return { value: r.n ? ((r.f || 0) / r.n) * 100 : 0, n: r.n };
    }
    case 'job_queue_wait': {
      const d = durations('job', 'queue_wait');
      return { value: percentile(d as unknown as number[], 95) ?? 0, n: d.length };
    }
    case 'silence':
    case 'job_silence': {
      const kind = type === 'job_silence' ? " AND kind = 'job'" : '';
      const last = db.get<{ last: number | null }>(`SELECT MAX(ts) last FROM traces WHERE 1=1${kind}${sc.sql}`, ...sc.args)!.last;
      if (!last) return null; // never reported: silence never fires
      return { value: (to - last) / 60000, n: 1 };
    }
    case 'log_pattern': {
      const cond: string[] = [];
      const args: Array<string | number> = [from, to];
      if (p.service) { cond.push('service = ?'); args.push(p.service); }
      if (p.levels?.length) { cond.push(`level IN (${p.levels.map(() => '?').join(',')})`); args.push(...p.levels); }
      if (p.logger) { cond.push('logger = ?'); args.push(p.logger); }
      if (p.pattern) { cond.push('message LIKE ?'); args.push(`%${p.pattern}%`); }
      const r = db.get<{ n: number }>(`SELECT COUNT(*) n FROM logs WHERE ts > ? AND ts <= ?${cond.length ? ` AND ${cond.join(' AND ')}` : ''}`, ...args)!;
      return { value: r.n, n: r.n };
    }
    case 'event_loop_delay':
    case 'memory':
    case 'cpu': {
      const col = type === 'event_loop_delay' ? 'el_p99' : type === 'memory' ? 'rss / 1048576.0' : 'cpu';
      const svc = p.service ? ' AND service = ?' : '';
      const r = db.get<{ v: number | null; n: number }>(`SELECT MAX(v) v, COUNT(*) n FROM (SELECT instance, AVG(${col}) v FROM runtime WHERE ts > ? AND ts <= ?${svc} GROUP BY instance)`, from, to, ...(p.service ? [p.service] : []))!;
      return r.v == null ? { value: 0, n: 0 } : { value: r.v, n: r.n };
    }
    case 'custom_metric': {
      if (!p.metric) return null;
      const rows = db.all<{ type: string; kind: string | null; value: number | null; labels: string | null }>('SELECT type, kind, value, labels FROM metrics WHERE name = ? AND ts > ? AND ts <= ?', p.metric, from, to)
        .filter((r) => !p.labels || Object.entries(p.labels).every(([k, v]) => parse<Record<string, string>>(r.labels, {})[k] === v));
      if (!rows.length) return { value: 0, n: 0 };
      const vals = rows.map((r) => r.value || 0);
      // Default: a counter sums, a peak gauge takes the highest, any other gauge or summary averages.
      const agg = p.agg || (rows[0].type === 'counter' ? 'sum' : rows.some((r) => r.kind === 'peak') ? 'max' : 'avg');
      const total = vals.reduce((a, b) => a + b, 0);
      const value = agg === 'sum' ? total : agg === 'max' ? maxOf(vals) : agg === 'min' ? minOf(vals) : total / vals.length;
      return { value, n: rows.length };
    }
    case 'slo_burn': {
      const row = p.sloId ? db.get('SELECT * FROM slos WHERE id = ?', p.sloId) : undefined;
      if (!row) return null;
      const slo = toSlo(row);
      const cfg = BURN_ALERTS[p.speed === 'slow' ? 'slow' : 'fast'];
      // Both windows must burn: the long one proves it matters, the short one that it is still happening.
      const long = burnRate(db, slo, cfg.long, to);
      const short = burnRate(db, slo, cfg.short, to);
      if (long.rate == null || short.rate == null) return { value: 0, n: 0 };
      return { value: Math.min(long.rate, short.rate), n: long.total };
    }
    case 'new_error_group':
    case 'attack':
    case 'vulnerability':
    case 'secret_leak':
    case 'anomaly':
    case 'forecast':
      return null;
  }
}

function describe(rule: Rule, value: number | null): string {
  const t = RULE_TYPES[rule.type];
  if (rule.type === 'slo_burn') return `${rule.name}: error budget burning at ${value == null ? 'n/a' : `${Math.round(value * 10) / 10}×`} the sustainable rate`;
  const v = value == null ? 'n/a' : t.unit === 'USD' ? `$${value < 10 ? value.toFixed(2) : Math.round(value).toLocaleString('en-US')}` : `${Math.round(value * 100) / 100}${t.unit ? ` ${t.unit}` : ''}`;
  const scope = [rule.params.service, rule.params.route, rule.params.model].filter(Boolean).join(' ');
  // Cost is a sum: it means nothing without its window.
  const over = rule.type === 'llm_cost' ? ` in the last ${Number(rule.params.windowMin) || 10} minutes` : '';
  return `${t.label}${scope ? ` (${scope})` : ''} is ${v}${over}`;
}

function inMute(rule: Rule, now = new Date()): boolean {
  const m = rule.params.mute;
  if (!m || m.from == null || m.to == null) return false;
  const h = now.getUTCHours() + now.getUTCMinutes() / 60;
  if (!(m.days || [0, 1, 2, 3, 4, 5, 6]).includes(now.getUTCDay())) return false;
  return m.from <= m.to ? h >= m.from && h < m.to : h >= m.from || h < m.to;
}

export interface Alerts {
  evaluate(now?: number): Promise<void>;
  onAnomaly(t: AnomalyTransition): Promise<void>;
  /** 0.30.0: a forecast formed (or ended, after it was announced). Also called each run for ones still forming, when they become likely and due soon. */
  onForecast(t: ForecastTransition): Promise<void>;
  onNewErrorGroup(g: NewErrorGroup): Promise<void>;
  onSecretLeak(e: SecretGroupEvent): Promise<void>;
  /** 0.33.1: an attack began, or got worse (it got in, reached the database, found a file). */
  onAttack(e: AttackEvent): Promise<void>;
  /** 0.33.2: a check for known vulnerabilities found something new. */
  onVulnerability(e: VulnEvent): Promise<void>;
  /** Opens an issue for a package to upgrade (or adds to the one it has); returns its number. */
  vulnerabilityIssue(p: VulnPackage, news: Finding[], note: string): number;
  test(rule: Rule): Promise<Delivery[]>;
}

export function createAlerts(db: Db, { publicUrl, log, onIssueOpened, mailDb, enabled, investigate }: {
  publicUrl?: string | null; log?: (m: string) => void; onIssueOpened?: (issueId: number) => void;
  /** 0.32.9: works out an anomaly group's investigation; the server has its read worker do it, off the event loop. */
  investigate?: (groupId: number, now: number) => Promise<ReturnType<typeof investigation>>;
  /** Plan features: alerts off evaluates nothing; SLOs off skips SLO burn-rate rules. */
  enabled?: (feature: 'alerts' | 'slos') => boolean;
  /** Where SMTP settings live (server-wide); defaults to `db`. */
  mailDb?: Db;
} = {}): Alerts {
  const loadRules = (): Rule[] => {
    if (enabled && !enabled('alerts')) return [];
    const rules = db.all('SELECT * FROM alert_rules WHERE enabled = 1').map(toRule);
    return enabled && !enabled('slos') ? rules.filter((r) => r.type !== 'slo_burn') : rules;
  };

  async function deliver(rule: Rule, state: string, value: number | null, message: string, link: string | null): Promise<Delivery[]> {
    const deliveries: Delivery[] = [];
    for (const ch of rule.channels) {
      if (ch.type === 'inapp') { deliveries.push({ type: 'inapp', ok: true }); continue; }
      if (ch.type === 'email') {
        try {
          const to = parseRecipients(ch.to);
          await sendMail(mailDb ?? db, { to, ...alertEmail({ ruleName: rule.name, state, message, link, ts: Date.now() }) });
          deliveries.push({ type: 'email', ok: true });
        } catch (e) {
          deliveries.push({ type: 'email', ok: false, error: (e as Error).message });
        }
        continue;
      }
      if (!ch.url) continue;
      const body = ch.type === 'slack'
        ? { text: `${state === 'firing' ? ':rotating_light:' : ':white_check_mark:'} *${rule.name}* — ${state.toUpperCase()}\n${message}${link ? `\n<${link}|Open in Obzerver>` : ''}` }
        : { rule: { id: rule.id, name: rule.name, type: rule.type }, state, value, message, link, ts: Date.now() };
      try {
        const res = await fetch(ch.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        deliveries.push({ type: ch.type, ok: res.ok, status: res.status });
      } catch (e) {
        deliveries.push({ type: ch.type, ok: false, error: (e as Error).message });
      }
    }
    return deliveries;
  }

  function openIssue(title: string, description: string, sourceType: string, sourceRef: string, service: string | null | undefined, note: string): void {
    const now = Date.now();
    const r = db.run(`INSERT INTO issues(title, status, severity, description, source_type, source_ref, service, created, updated, timeline) VALUES(?, 'open', 'high', ?, ?, ?, ?, ?, ?, ?)`,
      title, description, sourceType, sourceRef, service ?? null, now, now, JSON.stringify([{ ts: now, text: note }]));
    onIssueOpened?.(Number(r.lastId));
  }

  async function transition(rule: Rule, state: 'firing' | 'resolved', value: number, message: string): Promise<void> {
    const now = Date.now();
    db.run('UPDATE alert_rules SET state = ?, last_change = ?, last_value = ? WHERE id = ?', state === 'firing' ? 'firing' : 'ok', now, value, rule.id);
    const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, state, value, message, '[]');
    const deliveries = await deliver(rule, state, value, message, publicUrl ? withProject(`${publicUrl}/alerts?rule=${rule.id}`) : null);
    db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
    if (state === 'firing' && rule.create_issue) openIssue(`Alert: ${rule.name}`, message, 'alert', String(rule.id), rule.params.service, `Opened by alert "${rule.name}": ${message}`);
    log?.(`alert ${rule.name} -> ${state}: ${message}`);
  }

  async function evaluate(now = Date.now()): Promise<void> {
    for (const rule of loadRules()) {
      if (rule.type === 'new_error_group' || rule.type === 'secret_leak' || rule.type === 'attack' || rule.type === 'vulnerability' || rule.type === 'anomaly' || rule.type === 'forecast') continue;
      try {
        const p = rule.params;
        const m = measure(db, rule.type, p, now);
        if (!m) { db.run('UPDATE alert_rules SET last_eval = ? WHERE id = ?', now, rule.id); continue; }
        const value = m.value;
        const minN = Number(p.minRequests) || 0;
        let fire = false;
        let note = '';
        if (p.mode === 'anomaly') {
          // Compare against the same metric over the preceding 12 windows.
          const windowMs = (Number(p.windowMin) || 15) * 60000;
          const hist: number[] = [];
          for (let i = 1; i <= 12; i++) { const h = measure(db, rule.type, p, now - i * windowMs); if (h && h.n >= Math.max(1, minN / 2)) hist.push(h.value); }
          const mean = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
          const sd = hist.length > 1 ? Math.sqrt(hist.reduce((a, b) => a + (b - mean) ** 2, 0) / (hist.length - 1)) : 0;
          const floor = Number(p.threshold) || 0; // minimum absolute value worth alerting on
          fire = m.n >= minN && value > floor && value > mean + 3 * Math.max(sd, mean * 0.1, 0.5) && (!['error_rate', 'rate_limited', 'llm_error_rate', 'llm_rate_limited'].includes(rule.type) || (m.extra || 0) >= 5);
          // A jump that happens at this hour every week (the 09:00 rush) is not an anomaly.
          const season = fire ? seasonalRange(db, rule.type, p, now) : null;
          if (season && value <= season.high) fire = false;
          if (season) note = ` (usual for this hour: ~${Math.round(season.expected * 100) / 100}, normal up to ${Math.round(season.high * 100) / 100}; ${season.description})`;
        } else if (rule.type === 'silence' || rule.type === 'job_silence') {
          fire = value >= (Number(p.windowMin) || 15);
        } else {
          const thr = Number(p.threshold);
          const op = p.op || (rule.type === 'throughput' ? '<' : '>');
          if (Number.isFinite(thr)) fire = m.n >= minN && (op === '<' ? value < thr : value > thr);
        }
        if (inMute(rule)) fire = false;
        db.run('UPDATE alert_rules SET last_eval = ?, last_value = ? WHERE id = ?', now, value, rule.id);
        if (fire && rule.state !== 'firing') await transition(rule, 'firing', value, describe(rule, value) + note);
        else if (!fire && rule.state === 'firing') await transition(rule, 'resolved', value, `${describe(rule, value)} — back to normal`);
      } catch (e) {
        log?.(`alert evaluation failed for ${rule.name}: ${(e as Error).message}`);
      }
    }
  }

  async function onNewErrorGroup(g: NewErrorGroup): Promise<void> {
    for (const rule of loadRules().filter((r) => r.type === 'new_error_group')) {
      if ((rule.params.service && rule.params.service !== g.service) || inMute(rule)) continue;
      const msg = `New error group in ${g.service}: ${g.class}: ${String(g.message).slice(0, 200)}${g.operation ? ` (at ${g.operation})` : ''}${g.version ? ` — first seen in ${g.version}` : ''}`;
      const now = Date.now();
      const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, 'firing', 1, msg, '[]');
      db.run('UPDATE alert_rules SET last_change = ?, last_eval = ? WHERE id = ?', now, now, rule.id);
      const deliveries = await deliver(rule, 'firing', 1, msg, publicUrl ? withProject(`${publicUrl}/errors/${g.fingerprint}`) : null);
      db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
      if (rule.create_issue) openIssue(`${g.class}: ${String(g.message).slice(0, 120)}`, msg, 'error', g.fingerprint, g.service, 'Opened by new-error-group alert');
    }
  }

  /**
   * A secret reached a log line or an error message (already redacted). Always opens (or reopens) a
   * critical issue, whatever the alert rules say, and notifies every enabled "secret leaked" rule at once.
   */
  async function onSecretLeak(e: SecretGroupEvent): Promise<void> {
    const what = describeLeak(e);
    const msg = `${e.kind === 'reopened' ? 'Leaked again after being marked fixed' : 'Leaked'}: ${what}${e.version ? ` — version ${e.version}` : ''}. `
      + (e.source === 'llm-prompt'
        ? `Obzerver stored it redacted, but your app sent it to the LLM provider: rotate it, and fix the code that puts it in the prompt (or mask it before the call).`
        : e.source === 'llm-response'
          ? `The LLM returned it in a response (Obzerver stored it redacted): find where the model got it (a document, a tool result, an earlier prompt), and rotate it.`
          : `It was redacted ${e.detectedBy === 'sdk' ? 'by the SDK before leaving the process' : 'by the server before being stored'}; fix the code that logs it, and rotate the secret if it may have been exposed elsewhere.`);
    const link = publicUrl ? withProject(`${publicUrl}/security?tab=secrets&fp=${e.fingerprint}`) : null;
    const now = Date.now();
    const g = db.get<{ issue_id: number | null }>('SELECT issue_id FROM secret_groups WHERE fingerprint = ?', e.fingerprint);
    const issue = g?.issue_id ? db.get<{ id: number; status: string; timeline: string }>('SELECT id, status, timeline FROM issues WHERE id = ?', g.issue_id) : null;
    if (issue) {
      const tl = (() => { try { return JSON.parse(issue.timeline || '[]'); } catch { return []; } })();
      tl.push({ ts: now, text: msg });
      db.run("UPDATE issues SET status = CASE WHEN status IN ('resolved', 'closed') THEN 'open' ELSE status END, updated = ?, timeline = ? WHERE id = ?", now, JSON.stringify(tl), issue.id);
    } else {
      const r = db.run(`INSERT INTO issues(title, status, severity, description, source_type, source_ref, service, created, updated, timeline) VALUES(?, 'open', 'critical', ?, 'secret', ?, ?, ?, ?, ?)`,
        `Secret leak: ${what}`.slice(0, 200), `${msg}\n\nExample (redacted): ${e.sample}`, e.fingerprint, e.service, now, now, JSON.stringify([{ ts: now, text: `Opened automatically: ${e.source === 'llm-prompt' ? 'a secret was sent to an LLM' : e.source === 'llm-response' ? 'an LLM returned a secret' : 'a secret reached the logs'}` }]));
      db.run('UPDATE secret_groups SET issue_id = ? WHERE fingerprint = ?', Number(r.lastId), e.fingerprint);
      onIssueOpened?.(Number(r.lastId));
    }
    for (const rule of loadRules().filter((r) => r.type === 'secret_leak')) {
      if ((rule.params.service && rule.params.service !== e.service) || inMute(rule)) continue;
      const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, 'firing', e.count, msg, '[]');
      db.run("UPDATE alert_rules SET last_change = ?, last_eval = ?, last_value = ? WHERE id = ?", now, now, e.count, rule.id);
      const deliveries = await deliver(rule, 'firing', e.count, msg, link);
      db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
    }
    log?.(`secret leak: ${what}`);
  }

  /** Scanners that found nothing and suspicious input that did nothing wait on the Security page, unless a rule asks for every attack. */
  async function onAttack(e: AttackEvent): Promise<void> {
    const now = Date.now();
    const d = describeAttack(e.attack);
    const msg = `${d.title} (${e.attack.service}). ${d.advice}`;
    const link = publicUrl ? withProject(`${publicUrl}/security?id=${e.attack.id}`) : null;
    for (const rule of loadRules().filter((r) => r.type === 'attack')) {
      if ((rule.params.service && rule.params.service !== e.attack.service) || inMute(rule)) continue;
      if (e.attack.severity === 'info' && rule.params.attacks !== 'every') continue;
      const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, 'firing', e.attack.count, msg, '[]');
      db.run('UPDATE alert_rules SET last_change = ?, last_eval = ?, last_value = ? WHERE id = ?', now, now, e.attack.count, rule.id);
      const deliveries = await deliver(rule, 'firing', e.attack.count, msg, link);
      db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
    }
  }

  function vulnerabilityIssue(p: VulnPackage, news: Finding[], note: string): number {
    const now = Date.now();
    const msg = describeVulnerability(p, news);
    const had = p.issueId ? db.get<{ id: number; timeline: string }>('SELECT id, timeline FROM issues WHERE id = ?', p.issueId) : null;
    if (had) {
      const tl = parse<Array<{ ts: number; text: string }>>(had.timeline, []);
      tl.push({ ts: now, text: msg });
      db.run("UPDATE issues SET status = CASE WHEN status IN ('resolved', 'closed') THEN 'open' ELSE status END, updated = ?, timeline = ? WHERE id = ?", now, JSON.stringify(tl), had.id);
      return had.id;
    }
    const lines = news.slice(0, 20).map((x) => `- ${x.cve ?? x.id} (${x.severity}): ${x.summary}${x.fixedIn.length ? `. Fixed in ${x.fixedIn.join(' and ')}` : ''}. ${x.url}`);
    const services = [...new Set(p.apps.map((a) => a.service))];
    const r = db.run(`INSERT INTO issues(title, status, severity, description, source_type, source_ref, service, created, updated, timeline) VALUES(?, 'open', ?, ?, 'vulnerability', ?, ?, ?, ?, ?)`,
      (p.malicious ? `Remove ${packageTitle(p)}` : p.upgrade ? `Upgrade ${packageTitle(p)} to ${p.upgrade}` : `Known vulnerability in ${packageTitle(p)}`).slice(0, 200), p.severity === 'critical' ? 'critical' : p.severity === 'high' ? 'high' : 'medium',
      `${p.advice}\n\nRunning now in ${p.apps.map((a) => `${a.service}${a.env ? ` (${a.env})` : ''} ${a.version}`).slice(0, 20).join(', ')}.\n\n${lines.join('\n')}`, p.id, services.length === 1 ? services[0] : null, now, now, JSON.stringify([{ ts: now, text: note }]));
    linkVulnIssue(db, p.id, Number(r.lastId));
    onIssueOpened?.(Number(r.lastId));
    return Number(r.lastId);
  }

  async function onVulnerability(e: VulnEvent): Promise<void> {
    const now = Date.now();
    const tell: Array<{ msg: string; apps: string[]; n: number; path: string }> = [];
    if (e.first) {
      const ps = e.first.packages, names = ps.slice(0, 4).map(packageTitle);
      tell.push({ msg: `First check of what ${e.first.apps ? `${e.first.apps.slice(0, 4).join(', ')}${e.first.apps.length > 4 ? ` and ${e.first.apps.length - 4} more` : ''} ${e.first.apps.length > 1 ? 'run' : 'runs'} with` : 'your apps load'}: ${ps.length} package${ps.length === 1 ? ' has' : 's have'} a critical or high known vulnerability (${names.join(', ')}${ps.length > 4 ? ` and ${ps.length - 4} more` : ''}). From now on each new one gets its own alert and issue.`,
        apps: ps.flatMap((p) => p.apps.map((a) => a.service)), n: ps.length, path: '/security?tab=vulnerabilities' });
    }
    for (const { pkg, news } of e.found) {
      const open = news.filter((x) => x.status === 'open');
      if (!open.length) continue;
      vulnerabilityIssue(pkg, open, 'Opened automatically: a package your apps run with has a known vulnerability');
      tell.push({ msg: describeVulnerability(pkg, open), apps: pkg.apps.map((a) => a.service), n: open.length, path: `/security?tab=vulnerabilities&package=${encodeURIComponent(pkg.id)}` });
    }
    for (const t of tell) {
      for (const rule of loadRules().filter((r) => r.type === 'vulnerability')) {
        if ((rule.params.service && !t.apps.includes(rule.params.service)) || inMute(rule)) continue;
        const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, 'firing', t.n, t.msg, '[]');
        db.run('UPDATE alert_rules SET last_change = ?, last_eval = ?, last_value = ? WHERE id = ?', now, now, t.n, rule.id);
        const deliveries = await deliver(rule, 'firing', t.n, t.msg, publicUrl ? withProject(`${publicUrl}${t.path}`) : null);
        db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
      }
      log?.(`vulnerability: ${t.msg}`);
    }
  }

  /**
   * An anomaly opened or closed: every matching "anomaly" rule fires on open and resolves when none is left open.
   * Grouped (the default), a rule notifies once per group of anomalies that happen together: not again when
   * another member opens while one it matches is open, and "back to normal" only when the whole group is over.
   */
  async function onAnomaly(t: AnomalyTransition): Promise<void> {
    const a = anomalyView(t.anomaly);
    const now = Date.now();
    for (const rule of loadRules().filter((r) => r.type === 'anomaly')) {
      const p = rule.params;
      const matches = (o: { service: string; signal: string }) => (!p.service || o.service === p.service) && (!p.signals?.length || p.signals.includes(o.signal));
      if (!matches(a) || inMute(rule)) continue;
      // Its group as it is now: groups merge when later members open, so the one in the transition may be stale.
      const gid = db.get<{ g: number }>('SELECT COALESCE(group_id, id) g FROM anomalies WHERE id = ?', a.id)?.g ?? a.id;
      const others = p.grouped === false ? [] : db.all<{ id: number; service: string; signal: string; opened: number | null; ended: number | null; started: number }>(
        "SELECT id, service, signal, opened, ended, started FROM anomalies WHERE COALESCE(group_id, id) = ? AND id != ? AND state != 'pending'", gid, a.id).filter(matches);
      // Its group was already announced (or is announced by a member that opened before it, or with it but older).
      if (t.kind === 'opened' && others.some((o) => o.opened != null && o.ended == null && (o.opened < a.opened || (o.opened === a.opened && o.id < a.id)))) continue;
      // Part of the group is still unusual, or closes after it (or with it, and is newer): that one says it's over.
      if (t.kind === 'closed' && others.some((o) => o.ended == null || o.ended > (a.ended ?? 0) || (o.ended === a.ended && o.id > a.id))) continue;
      // 0.26.0: an opening links to its investigation and says what it found; a closing to the anomaly.
      const inv = t.kind === 'opened' ? await (async () => { try { return investigate ? await investigate(gid, now) : investigation(db, gid, now); } catch { return null; } })() : null;
      const link = publicUrl ? withProject(inv ? `${publicUrl}/investigations/${gid}` : `${publicUrl}/anomalies?id=${a.id}`) : null;
      const state = t.kind === 'opened' ? 'firing' : 'resolved';
      const size = others.length + 1;
      const since = Math.min(a.opened, ...others.map((o) => o.opened ?? o.started));
      const msg = t.kind === 'opened'
        ? `${a.title} (${a.service}): ${a.summary}. Compared with ${a.basisText}.${inv && inv.state !== 'unexplained' ? ` Investigation: ${inv.summary}` : ''}`
        : size > 1
          ? `Back to normal: all ${size} anomalies that happened together in ${[...new Set([a.service, ...others.map((o) => o.service)])].join(', ')}, after ${Math.max(1, Math.round(((a.ended ?? now) - since) / 60000))} min.`
          : `Back to normal: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)} (${a.service}), after ${Math.max(1, Math.round(((a.ended ?? now) - a.opened) / 60000))} min.`;
      const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, state, a.value, msg, '[]');
      const stillOpen = db.all<{ service: string; signal: string }>("SELECT service, signal FROM anomalies WHERE state = 'open'")
        .some((o) => (!p.service || o.service === p.service) && (!p.signals?.length || p.signals.includes(o.signal)));
      db.run('UPDATE alert_rules SET state = ?, last_change = ?, last_eval = ?, last_value = ? WHERE id = ?', stillOpen ? 'firing' : 'ok', now, now, a.value, rule.id);
      const deliveries = await deliver(rule, state, a.value, msg, link);
      db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
      if (t.kind === 'opened' && rule.create_issue) openIssue(a.title, msg, 'anomaly', String(a.id), a.service, `Opened by anomaly alert "${rule.name}"`);
    }
    log?.(`anomaly ${t.kind}: ${a.title} (${a.service})`);
  }

  // 0.30.0: forecasts notify once, when likely and due within the rule's horizon (24 hours by default), and again
  // when they end (it happened, went away, or was dismissed). Less certain or further off: shown, not sent.
  async function onForecast(t: ForecastTransition): Promise<void> {
    const now = Date.now();
    const f = forecastView(t.forecast, now);
    const notified = !!t.forecast.notified;
    for (const rule of loadRules().filter((r) => r.type === 'forecast')) {
      const p = rule.params;
      if ((p.service && f.service !== p.service) || (p.kinds?.length && !p.kinds.includes(f.kind)) || inMute(rule)) continue;
      const horizon = (Number(p.horizonHours) || 24) * 3600e3;
      let state: string, msg: string;
      if (t.kind === 'formed') {
        if (notified || f.state !== 'forming' || f.confidence < LIKELY || f.inMs > horizon) continue;
        state = 'firing';
        msg = `${f.title} (${Math.round(f.confidence * 100)}% sure). ${f.basis} ${f.action}`;
      } else {
        if (!notified) continue;
        state = 'resolved';
        msg = f.state === 'came_true' ? `It happened: ${f.what.charAt(0).toLowerCase()}${f.what.slice(1)}. ${f.outcome ?? ''}`.trim()
          : `No longer expected: ${f.what.replace(/^./, (c) => c.toLowerCase())}. ${f.outcome ?? ''}`.trim();
      }
      const link = publicUrl ? withProject(`${publicUrl}/anomalies?tab=forming&forecast=${f.id}`) : null;
      const ev = db.run('INSERT INTO alert_events(rule_id, ts, state, value, message, deliveries) VALUES(?, ?, ?, ?, ?, ?)', rule.id, now, state, f.value, msg, '[]');
      const still = db.all<{ id: number; kind: string; service: string }>("SELECT id, kind, service FROM forecasts WHERE state = 'forming' AND notified = 1")
        .some((o) => o.id !== f.id && (!p.service || o.service === p.service) && (!p.kinds?.length || p.kinds.includes(o.kind)));
      db.run('UPDATE alert_rules SET state = ?, last_change = ?, last_eval = ?, last_value = ? WHERE id = ?', state === 'firing' || still ? 'firing' : 'ok', now, now, f.value, rule.id);
      const deliveries = await deliver(rule, state, f.value, msg, link);
      db.run('UPDATE alert_events SET deliveries = ? WHERE id = ?', JSON.stringify(deliveries), ev.lastId);
      log?.(`forecast ${state}: ${msg.slice(0, 160)}`);
      if (state === 'firing') {
        db.run('UPDATE forecasts SET notified = 1 WHERE id = ?', f.id);
        if (rule.create_issue) openIssue(f.title, msg, 'forecast', String(f.id), f.service, `Opened by forecast alert "${rule.name}"`);
      }
    }
  }

  return {
    evaluate,
    onAnomaly,
    onForecast,
    onNewErrorGroup,
    onSecretLeak,
    onAttack,
    onVulnerability,
    vulnerabilityIssue,
    test: (rule) => deliver(rule, 'test', 0, `Test notification for "${rule.name}"`, publicUrl ?? null),
  };
}
