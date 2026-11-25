// Usage metering in Observability Events (OEs), the same model as NestJS Observe:
// one event per request, background job run, error, log entry or trace span an app reports.
// Events add up: a request that ran through three of your own methods, wrote two log lines and raised
// one error is seven events. Database-query and outbound-HTTP spans don't count (they are detail about
// a method span that already counts), and neither do runtime samples or custom metrics.
//
// A plan sets the monthly allowance, the retention window and which features are on. The default plan
// is "Self-hosted": no allowance, your own retention, everything on.

import type { IngestPayload, WireTrace } from '@obzerver/node/protocol';
import { getSetting, setSetting, forgetSpans, rebuildSpanMinutes, MINUTE, type Db } from './db.js';

export type PlanId = 'self-hosted' | 'free' | 'pro' | 'scale' | 'enterprise';
export type Feature = 'logs' | 'alerts' | 'slos';
export const FEATURES: Feature[] = ['logs', 'alerts', 'slos'];

export interface Plan {
  id: PlanId;
  name: string;
  /** Included events per month; null = no allowance (self-hosted). */
  included: number | null;
  /** Raw-data retention in days; null = the server's OBZERVER_RETENTION_DAYS. */
  retentionDays: number | null;
  features: Record<Feature, boolean>;
  /** What happens past the allowance: Free reduces detail in stages, paid plans allow overage. */
  overage: 'none' | 'reduce' | 'billed';
  /** Spike protection default: on, on for the first month on the plan, or off. */
  spikeDefault: 'on' | 'first-month' | 'off';
}

const ALL_ON: Record<Feature, boolean> = { logs: true, alerts: true, slos: true };

export const PLANS: Record<PlanId, Plan> = {
  'self-hosted': { id: 'self-hosted', name: 'Self-hosted', included: null, retentionDays: null, features: ALL_ON, overage: 'none', spikeDefault: 'off' },
  free: { id: 'free', name: 'Free', included: 300_000, retentionDays: 3, features: { logs: false, alerts: false, slos: false }, overage: 'reduce', spikeDefault: 'off' },
  pro: { id: 'pro', name: 'Pro', included: 25_000_000, retentionDays: 30, features: { logs: true, alerts: true, slos: false }, overage: 'billed', spikeDefault: 'on' },
  scale: { id: 'scale', name: 'Scale', included: 200_000_000, retentionDays: 90, features: ALL_ON, overage: 'billed', spikeDefault: 'first-month' },
  enterprise: { id: 'enterprise', name: 'Enterprise', included: 1_000_000_000, retentionDays: 365, features: ALL_ON, overage: 'billed', spikeDefault: 'off' },
};
export const PLAN_IDS = Object.keys(PLANS) as PlanId[];
export const isPlanId = (v: unknown): v is PlanId => typeof v === 'string' && v in PLANS;

/** Free: after this many events in one UTC day, most trace waterfalls pause until 00:00 UTC. */
export const FREE_DAILY_PACE = 30_000;
/** Free: at this multiple of the allowance, new telemetry is refused (429) until next month. */
export const FREE_REFUSE_AT = 2;
/** On plans with retention past this, the span tree of a fast, successful execution is dropped after it. */
export const SPAN_TREE_DAYS = 7;
/** Executions slower than this keep full traces when detail is reduced or overage is paused. */
export const SLOW_MS = 1000;
export const MAX_THRESHOLDS = 5;

export interface UsageSettings {
  plan: PlanId;
  /** When the current plan was chosen (Scale's spike protection defaults on for its first month). */
  planSince: number;
  /** Enterprise: negotiated allowance and retention. */
  enterprise: { included: number; retentionDays: number };
  /** Monthly overage budget in events beyond the allowance; null = none, 0 = collect nothing beyond. */
  budget: number | null;
  /** null = the plan's default. */
  spikeProtection: boolean | null;
  /** Up to five quota-notification thresholds, in % of the allowance. */
  thresholds: number[];
  /** Who gets the quota emails (comma-separated). */
  notify: string;
  /** Optional price per million overage events (USD), to show cost and size spike protection like NestJS's $50 rule. */
  overageRate: number | null;
}

export const DEFAULT_SETTINGS: UsageSettings = {
  plan: 'self-hosted', planSince: 0, enterprise: { included: 1_000_000_000, retentionDays: 365 },
  budget: null, spikeProtection: null, thresholds: [50, 80, 100], notify: '', overageRate: null,
};

interface Period {
  month: string;
  notified: { pct: number; ts: number; used: number }[];
  /** Overage paused by hand. */
  pausedAt: number | null;
  /** Overage paused by spike protection. */
  spikeAt: number | null;
  /** Resumed this month: spike protection won't trip again until the 1st. */
  resumed: boolean;
}

export type UsageState = 'unlimited' | 'ok' | 'paced' | 'reduced' | 'refused' | 'overage' | 'paused';

export interface EventCounts { requests: number; jobs: number; errors: number; logs: number; spans: number }
export const total = (c: EventCounts) => c.requests + c.jobs + c.errors + c.logs + c.spans;
const zero = (): EventCounts => ({ requests: 0, jobs: 0, errors: 0, logs: 0, spans: 0 });

const DAY = 86400000;
export const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
export const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);
export function monthStart(t: number): number { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
export function nextMonth(t: number): number { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
const nextDay = (t: number) => Math.floor(t / DAY) * DAY + DAY;

// ---------------------------------------------------------------- what counts

const validTrace = (t: WireTrace | null | undefined): t is WireTrace => !!t && typeof t.traceId === 'string' && typeof t.duration === 'number' && Number.isFinite(t.duration);
/** Spans of the app's own code: everything but the root (the request/job itself), database queries and outbound HTTP. */
const billableSpans = (t: WireTrace): number => {
  let n = 0;
  for (const s of Array.isArray(t.spans) ? t.spans : []) if (s && s.parentId && s.kind !== 'db' && s.kind !== 'http') n += Math.max(1, Math.floor(Number(s.count) || 1));
  return n;
};
/** A 5xx response or a failed job. */
const serverError = (t: WireTrace) => !!t.failed && (t.kind === 'job' || !t.status || t.status >= 500);
/** Keeps its full trace when detail is reduced: server errors, failed jobs, anything slower than 1 s. */
const keepsDetail = (t: WireTrace) => serverError(t) || t.duration > SLOW_MS;

/** The events in an SDK batch, the way they are metered. */
export function countEvents(p: IngestPayload): EventCounts {
  const c = zero();
  for (const t of Array.isArray(p.traces) ? p.traces : []) {
    if (!validTrace(t)) continue;
    if (t.kind === 'job') c.jobs++; else c.requests++;
    c.spans += billableSpans(t);
  }
  for (const e of Array.isArray(p.errors) ? p.errors : []) if (e && e.fingerprint) c.errors++;
  for (const l of Array.isArray(p.logs) ? p.logs : []) if (l) c.logs++;
  return c;
}

export type Admit =
  | { refuse: true; seconds: number; error: string }
  | { refuse: false; payload: IngestPayload; billed: EventCounts; unbilled: EventCounts; dropped: number; state: UsageState };

// ---------------------------------------------------------------- the meter

export interface MeterOptions {
  /** Every project's database, for month totals and the per-project breakdown. */
  projects: () => { slug: string; name: string; db: Db }[];
  /** Plan for a server that has none stored yet (OBZERVER_PLAN). */
  defaultPlan?: string | null;
  log?: (m: string) => void;
  /** Sends a quota email; rejects when email isn't set up. */
  email?: (to: string, subject: string, text: string) => Promise<void>;
}

export class UsageMeter {
  private cache: { month: string; day: string; billed: number; dayBilled: number } | null = null;
  /** Billed events per minute over the last hour, for spike protection's "current pace". */
  private minutes = new Map<number, number>();

  constructor(private root: Db, private opts: MeterOptions) {
    if (!getSetting(root, 'usage_settings') && opts.defaultPlan) {
      const id = String(opts.defaultPlan).toLowerCase();
      if (isPlanId(id)) this.save({ plan: id });
      else opts.log?.(`OBZERVER_PLAN "${opts.defaultPlan}" is not a plan (${PLAN_IDS.join(', ')}); using Self-hosted`);
    }
  }

  settings(): UsageSettings {
    let s: Partial<UsageSettings> = {};
    try { s = JSON.parse(getSetting(this.root, 'usage_settings') || '{}') as Partial<UsageSettings>; } catch { s = {}; }
    return { ...DEFAULT_SETTINGS, ...s, enterprise: { ...DEFAULT_SETTINGS.enterprise, ...(s.enterprise || {}) } };
  }

  /** Validates and stores a settings change; returns the new settings or throws an Error with a message for the user. */
  save(patch: Partial<UsageSettings>, now = Date.now()): UsageSettings {
    const cur = this.settings();
    const next: UsageSettings = { ...cur };
    if (patch.plan !== undefined) {
      if (!isPlanId(patch.plan)) throw new Error(`Unknown plan. Use one of: ${PLAN_IDS.join(', ')}`);
      if (patch.plan !== cur.plan) { next.plan = patch.plan; next.planSince = now; next.spikeProtection = null; }
    }
    if (patch.enterprise) {
      const inc = Number(patch.enterprise.included ?? cur.enterprise.included);
      const ret = Number(patch.enterprise.retentionDays ?? cur.enterprise.retentionDays);
      if (!(inc > 0) || !(ret >= 1 && ret <= 3650)) throw new Error('Enterprise needs an allowance above 0 and 1–3650 days of retention');
      next.enterprise = { included: Math.round(inc), retentionDays: Math.round(ret) };
    }
    if (patch.budget !== undefined) {
      if (patch.budget === null || (patch.budget as unknown) === '') next.budget = null;
      else { const b = Number(patch.budget); if (!(b >= 0)) throw new Error('The overage budget is a number of events, 0 or more'); next.budget = Math.round(b); }
    }
    if (patch.spikeProtection !== undefined) next.spikeProtection = patch.spikeProtection === null ? null : !!patch.spikeProtection;
    if (patch.thresholds !== undefined) {
      const t = [...new Set((Array.isArray(patch.thresholds) ? patch.thresholds : []).map(Number))].filter((x) => x > 0 && x <= 1000).sort((a, b) => a - b);
      if (t.length > MAX_THRESHOLDS) throw new Error(`Up to ${MAX_THRESHOLDS} notification thresholds`);
      next.thresholds = t.map((x) => Math.round(x));
    }
    if (patch.notify !== undefined) next.notify = String(patch.notify || '').slice(0, 1000);
    if (patch.overageRate !== undefined) {
      const r = patch.overageRate === null || (patch.overageRate as unknown) === '' ? null : Number(patch.overageRate);
      if (r !== null && !(r >= 0)) throw new Error('The overage rate is a price per million events, 0 or more');
      next.overageRate = r;
    }
    setSetting(this.root, 'usage_settings', JSON.stringify(next));
    return next;
  }

  plan(): Plan {
    const s = this.settings();
    const p = PLANS[s.plan];
    return s.plan === 'enterprise' ? { ...p, included: s.enterprise.included, retentionDays: s.enterprise.retentionDays } : p;
  }

  feature(f: Feature): boolean { return this.plan().features[f]; }

  /** Raw-data retention for the plan, or the server's own setting on Self-hosted. */
  retentionDays(serverDays: number): number { return this.plan().retentionDays ?? serverDays; }

  spikeProtectionOn(now = Date.now()): boolean {
    const s = this.settings();
    if (s.spikeProtection !== null) return s.spikeProtection;
    const d = PLANS[s.plan].spikeDefault;
    return d === 'on' || (d === 'first-month' && now - s.planSince < 31 * DAY);
  }

  private period(now: number): Period {
    const month = monthKey(now);
    let p: Period | null = null;
    try { p = JSON.parse(getSetting(this.root, 'usage_period') || 'null') as Period | null; } catch { p = null; }
    if (!p || p.month !== month) p = { month, notified: [], pausedAt: null, spikeAt: null, resumed: false };
    return p;
  }
  private savePeriod(p: Period): void { setSetting(this.root, 'usage_period', JSON.stringify(p)); }

  /** Forget the cached month totals (after a project is removed). */
  invalidate(): void { this.cache = null; }

  private totals(now: number): { billed: number; dayBilled: number } {
    const month = monthKey(now);
    const day = dayKey(now);
    if (!this.cache || this.cache.month !== month) {
      let billed = 0;
      let dayBilled = 0;
      for (const { db } of this.opts.projects()) {
        billed += db.get<{ n: number | null }>('SELECT SUM(billed) n FROM usage_daily WHERE day >= ?', `${month}-01`)?.n ?? 0;
        dayBilled += db.get<{ n: number | null }>('SELECT SUM(billed) n FROM usage_daily WHERE day = ?', day)?.n ?? 0;
      }
      this.cache = { month, day, billed, dayBilled };
      this.minutes.clear();
    } else if (this.cache.day !== day) {
      this.cache.day = day;
      this.cache.dayBilled = 0;
    }
    return this.cache;
  }

  /** Where this month stands, and why. */
  state(now = Date.now()): { state: UsageState; reason: string | null } {
    const plan = this.plan();
    if (plan.included == null) return { state: 'unlimited', reason: null };
    const { billed, dayBilled } = this.totals(now);
    if (plan.overage === 'reduce') {
      if (billed >= plan.included * FREE_REFUSE_AT) return { state: 'refused', reason: `${fmt(plan.included * FREE_REFUSE_AT)} events this month: new telemetry is refused until the 1st` };
      if (billed >= plan.included) return { state: 'reduced', reason: 'Past the monthly allowance: charts stay live, most traces arrive without spans' };
      if (dayBilled >= FREE_DAILY_PACE) return { state: 'paced', reason: `${fmt(FREE_DAILY_PACE)} events today: most trace waterfalls pause until 00:00 UTC` };
      return { state: 'ok', reason: null };
    }
    if (billed < plan.included) return { state: 'ok', reason: null };
    const s = this.settings();
    const p = this.period(now);
    if (p.pausedAt) return { state: 'paused', reason: 'Overage paused by hand' };
    if (s.budget !== null && billed - plan.included >= s.budget) return { state: 'paused', reason: s.budget === 0 ? 'The overage budget is 0: nothing is collected beyond the allowance' : 'The monthly overage budget is used up' };
    if (p.spikeAt) return { state: 'paused', reason: 'Spike protection paused overage' };
    return { state: 'overage', reason: null };
  }

  /** Spike protection: pause overage when the current pace would push this month's overage past the limit. */
  private spikeLimit(): number {
    const s = this.settings();
    const inc = this.plan().included ?? 0;
    return s.overageRate ? Math.round((50 / s.overageRate) * 1e6) : Math.round(inc * 0.5);
  }
  private pacePerMs(now: number): number {
    const cut = Math.floor(now / 60000) - 60;
    let n = 0;
    for (const [m, c] of this.minutes) { if (m <= cut) this.minutes.delete(m); else n += c; }
    return n / (60 * 60000);
  }
  projectedOverage(now = Date.now()): number {
    const inc = this.plan().included;
    if (inc == null) return 0;
    const { billed } = this.totals(now);
    return Math.max(0, billed + this.pacePerMs(now) * (nextMonth(now) - now) - inc);
  }

  /** Decide what of a batch is kept, before it is stored. */
  admit(payload: IngestPayload, now = Date.now()): Admit {
    const plan = this.plan();
    const all = countEvents(payload);
    let { state } = this.state(now);
    const p: IngestPayload = { ...payload };
    if (state === 'refused') {
      const seconds = Math.max(1, Math.ceil((nextMonth(now) - now) / 1000));
      return { refuse: true, seconds, error: `This month's events are past ${FREE_REFUSE_AT}× the Free plan's allowance. New telemetry is refused until the 1st (UTC). Upgrade the plan in Usage to keep collecting.` };
    }
    if (state === 'overage' && this.spikeProtectionOn(now) && !this.period(now).resumed) {
      const projected = this.projectedOverage(now) + total(all);
      if (projected >= this.spikeLimit()) {
        const per = this.period(now);
        per.spikeAt = now;
        this.savePeriod(per);
        state = 'paused';
        this.opts.log?.(`spike protection paused overage (projected ${fmt(projected)} overage events this month)`);
        void this.mail('Obzerver: spike protection paused overage', `A surge would have pushed this month's overage to about ${fmt(projected)} events at the current pace, so Obzerver paused overage. Server errors, failed jobs, runtime and custom metrics are still collected. Resume, change the budget or upgrade from the Usage page.`);
      }
    }
    if (!plan.features.logs) p.logs = [];
    const traces = (Array.isArray(p.traces) ? p.traces : []);
    if (state === 'paced' || state === 'reduced') {
      p.traces = traces.map((t) => (validTrace(t) && !keepsDetail(t) && t.spans ? { ...t, spans: undefined } : t));
    }
    let unbilled = zero();
    if (state === 'paused') {
      // Unbilled while paused: server errors, failed jobs, runtime and custom metrics. Everything else waits for the 1st.
      p.traces = traces.filter((t) => validTrace(t) && serverError(t));
      p.errors = (Array.isArray(p.errors) ? p.errors : []).filter((e) => e && !e.handled);
      p.logs = [];
      unbilled = countEvents(p);
    }
    const billed = state === 'paused' ? zero() : countEvents(p);
    return { refuse: false, payload: p, billed, unbilled, dropped: Math.max(0, total(all) - total(billed) - total(unbilled)), state };
  }

  /** Add a stored batch to the project's usage, then send any quota notifications it crossed. */
  record(db: Db, service: string, env: string | null, a: Extract<Admit, { refuse: false }>, now = Date.now()): void {
    const b = a.billed;
    const n = total(b);
    db.run(`INSERT INTO usage_daily(day, service, env, requests, jobs, errors, logs, spans, billed, unbilled, dropped) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, service, env) DO UPDATE SET requests = requests + excluded.requests, jobs = jobs + excluded.jobs, errors = errors + excluded.errors,
        logs = logs + excluded.logs, spans = spans + excluded.spans, billed = billed + excluded.billed, unbilled = unbilled + excluded.unbilled, dropped = dropped + excluded.dropped`,
      dayKey(now), service, env ?? '', b.requests, b.jobs, b.errors, b.logs, b.spans, n, total(a.unbilled), a.dropped);
    const t = this.totals(now);
    t.billed += n;
    t.dayBilled += n;
    const m = Math.floor(now / 60000);
    this.minutes.set(m, (this.minutes.get(m) ?? 0) + n);
    this.checkThresholds(now);
  }

  private checkThresholds(now: number): void {
    const inc = this.plan().included;
    if (inc == null) return;
    const used = this.totals(now).billed;
    const pct = (used / inc) * 100;
    const per = this.period(now);
    const crossed = this.settings().thresholds.filter((t) => pct >= t && !per.notified.some((x) => x.pct === t));
    if (!crossed.length) return;
    for (const t of crossed) per.notified.push({ pct: t, ts: now, used });
    this.savePeriod(per);
    const top = Math.max(...crossed);
    this.opts.log?.(`usage passed ${top}% of this month's ${fmt(inc)} events`);
    void this.mail(`Obzerver: ${top}% of this month's events used`, `Your apps have reported ${fmt(used)} of the ${fmt(inc)} events included in the ${this.plan().name} plan this month (${Math.floor(pct)}%). ${this.afterAllowance()}`);
  }

  private afterAllowance(): string {
    const plan = this.plan();
    if (plan.overage === 'reduce') return `Past the allowance, charts stay live but most traces arrive without spans; at ${FREE_REFUSE_AT}× new telemetry is refused until the 1st.`;
    return 'Past the allowance, overage is collected within your spend controls.';
  }

  private async mail(subject: string, text: string): Promise<void> {
    const to = this.settings().notify.trim();
    if (!to || !this.opts.email) return;
    try { await this.opts.email(to, subject, text); } catch (e) { this.opts.log?.(`usage email: ${(e as Error).message}`); }
  }

  pause(now = Date.now()): void { const p = this.period(now); p.pausedAt = now; this.savePeriod(p); }
  resume(now = Date.now()): void { const p = this.period(now); p.pausedAt = null; p.spikeAt = null; p.resumed = true; this.savePeriod(p); }

  /** The short form for /api/meta: plan, features and the month's state. */
  summary(now = Date.now()) {
    const plan = this.plan();
    const { state, reason } = this.state(now);
    const used = this.totals(now).billed;
    return { plan: plan.id, name: plan.name, features: plan.features, included: plan.included, used, pct: plan.included ? (used / plan.included) * 100 : null, state, reason };
  }

  /** Everything the Usage page shows. */
  report(now = Date.now()) {
    const plan = this.plan();
    const s = this.settings();
    const per = this.period(now);
    const from = `${monthKey(now)}-01`;
    const days = new Map<string, EventCounts & { unbilled: number; dropped: number }>();
    const byProject: { slug: string; name: string; billed: number; unbilled: number; dropped: number; apps: { service: string; env: string | null; billed: number; requests: number; jobs: number; errors: number; logs: number; spans: number }[] }[] = [];
    const kinds = zero();
    let unbilled = 0;
    let dropped = 0;
    for (const { slug, name, db } of this.opts.projects()) {
      const rows = db.all<{ day: string; service: string; env: string; requests: number; jobs: number; errors: number; logs: number; spans: number; billed: number; unbilled: number; dropped: number }>(
        'SELECT * FROM usage_daily WHERE day >= ?', from);
      const apps = new Map<string, { service: string; env: string | null; billed: number; requests: number; jobs: number; errors: number; logs: number; spans: number }>();
      let pb = 0, pu = 0, pd = 0;
      for (const r of rows) {
        const d = days.get(r.day) ?? { ...zero(), unbilled: 0, dropped: 0 };
        for (const k of ['requests', 'jobs', 'errors', 'logs', 'spans'] as const) { d[k] += r[k]; kinds[k] += r[k]; }
        d.unbilled += r.unbilled; d.dropped += r.dropped;
        days.set(r.day, d);
        const key = `${r.service}\u0000${r.env}`;
        const a = apps.get(key) ?? { service: r.service, env: r.env || null, billed: 0, requests: 0, jobs: 0, errors: 0, logs: 0, spans: 0 };
        a.billed += r.billed; a.requests += r.requests; a.jobs += r.jobs; a.errors += r.errors; a.logs += r.logs; a.spans += r.spans;
        apps.set(key, a);
        pb += r.billed; pu += r.unbilled; pd += r.dropped;
      }
      unbilled += pu; dropped += pd;
      byProject.push({ slug, name, billed: pb, unbilled: pu, dropped: pd, apps: [...apps.values()].sort((a, b) => b.billed - a.billed) });
    }
    byProject.sort((a, b) => b.billed - a.billed);
    const start = monthStart(now);
    const end = nextMonth(now);
    const daily: { day: string; events: number; unbilled: number; dropped: number }[] = [];
    for (let t = start; t < end; t += DAY) {
      const k = dayKey(t);
      const d = days.get(k);
      daily.push({ day: k, events: d ? total(d) : 0, unbilled: d?.unbilled ?? 0, dropped: d?.dropped ?? 0 });
    }
    const used = byProject.reduce((n, p) => n + p.billed, 0);
    const { state, reason } = this.state(now);
    const elapsed = Math.max(1, now - start);
    const projected = Math.round(used + (used / elapsed) * (end - now));
    return {
      plan, plans: PLAN_IDS.map((id) => PLANS[id]), settings: s,
      month: monthKey(now), resetsAt: end, used, included: plan.included,
      pct: plan.included ? (used / plan.included) * 100 : null,
      today: this.totals(now).dayBilled, projected,
      overage: plan.included != null ? Math.max(0, used - plan.included) : 0,
      unbilled, dropped, kinds, state, reason,
      spikeProtection: { on: this.spikeProtectionOn(now), limit: plan.overage === 'billed' ? this.spikeLimit() : null, tripped: per.spikeAt, resumed: per.resumed },
      pausedAt: per.pausedAt, notified: per.notified,
      limits: { dailyPace: plan.overage === 'reduce' ? FREE_DAILY_PACE : null, refuseAt: plan.overage === 'reduce' && plan.included ? plan.included * FREE_REFUSE_AT : null, spanTreeDays: (plan.retentionDays ?? 0) > SPAN_TREE_DAYS ? SPAN_TREE_DAYS : null },
      daily, byProject,
    };
  }
}

/** Plans with retention past 7 days drop the span tree of fast, successful executions after 7 days. */
export function pruneSpanTrees(db: Db, now = Date.now()): number {
  const cut = now - SPAN_TREE_DAYS * DAY;
  let n = 0;
  // A slice of executions at a time, so ingest isn't kept waiting for the write lock.
  for (;;) {
    const ids = db.all<{ id: number }>('SELECT id FROM traces WHERE ts < ? AND sampled = 1 AND failed = 0 AND duration <= ? LIMIT 2000', cut, SLOW_MS).map((r) => r.id);
    if (!ids.length) return n;
    const list = ids.join(',');
    db.tx(() => {
      // Their versions keep counting them as executions, but no longer as span trees.
      forgetSpans(db, `trace_row IN (${list})`);
      for (const r of db.all<{ service: string; version: string; n: number }>(`SELECT service, version, COUNT(*) n FROM traces WHERE id IN (${list}) AND version IS NOT NULL GROUP BY service, version`)) {
        db.run('UPDATE trace_versions SET sampled_n = sampled_n - ? WHERE service = ? AND version = ?', r.n, r.service, r.version);
      }
      const minutes = db.all<{ m: number }>(`SELECT DISTINCT CAST(ts / ${MINUTE} AS INTEGER) * ${MINUTE} m FROM traces WHERE id IN (${list})`).map((r) => r.m);
      n += db.run(`DELETE FROM spans WHERE trace_row IN (${list})`).changes;
      db.run(`UPDATE traces SET sampled = 0, data = json_remove(data, '$.spans') WHERE id IN (${list})`);
      for (const m of minutes) rebuildSpanMinutes(db, m, m + 1);
    });
  }
}

export const fmt = (n: number): string => {
  if (n >= 1e9) return `${+(n / 1e9).toFixed(n % 1e9 ? 1 : 0)}B`;
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(n % 1e3 ? 1 : 0)}k`;
  return String(Math.round(n));
};
export { nextDay };
