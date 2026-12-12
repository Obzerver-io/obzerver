// Cost control for Ask Obzeri. The assistant runs on your own model key, so every question costs tokens:
// each step re-sends the instructions, the tool list and everything read so far. This module
//   - counts the tokens the provider reports on every model call (estimated when it reports none),
//   - caps one question (the model is asked to answer with what it has once the cap is reached),
//   - keeps a daily and a monthly budget, in tokens or in dollars when prices are set,
//   - limits questions per hour per signed-in browser, so a loop or a bug can't drain the budget,
//   - emails up to five thresholds of the monthly budget.
// MCP clients cost nothing here: they bring their own model and only run the tools.

import { getSetting, setSetting, type Db } from './db.js';
import { RateLimiter } from './ratelimit.js';
import { dayKey, monthKey, nextMonth } from './usage.js';

export interface Tokens { input: number; output: number }
export const tokenTotal = (t: Tokens) => t.input + t.output;

export interface AiLimits {
  /** Tokens one question may use before the model has to answer with what it has. */
  perQuestion: number;
  /** Questions per hour per signed-in browser; 0 = no limit. */
  perHour: number;
  /** Budgets per UTC day and calendar month (UTC), in budgetUnit; null = none. */
  daily: number | null;
  monthly: number | null;
  budgetUnit: 'tokens' | 'usd';
  /** USD per million tokens. Needed for dollar budgets; also shows the cost of each answer. */
  prices: { input: number | null; output: number | null };
  /** Up to five thresholds, in % of the monthly budget, each emailed once a month. */
  thresholds: number[];
  notify: string;
  /** Earlier turns sent with each question (each side counts as one). */
  historyTurns: number;
  /** 0.27.4: what one person may use per UTC day, in budgetUnit; null = no limit per person. */
  perPersonDaily: number | null;
}

export const DEFAULT_LIMITS: AiLimits = {
  perQuestion: 150_000, perHour: 30, daily: null, monthly: null, budgetUnit: 'tokens',
  prices: { input: null, output: null }, thresholds: [50, 80, 100], notify: '', historyTurns: 6, perPersonDaily: null,
};
/** Each earlier turn is cut to this many characters before it is sent again. */
export const HISTORY_CHARS = 1500;

export type AiBlock = { status: number; error: string; kind: 'rate' | 'daily' | 'monthly' | 'person'; retryAfter?: number };

const DAY = 86400000;

/** Something only Obzerver Plus does: answered 402. */
export class AiPlusError extends Error {}

export class AiMeter {
  private limiter: RateLimiter | null = null;
  private limiterRate = -1;

  /** 0.28.1: governance per person (a daily share each, the by-person view) is Obzerver Plus; use is still recorded. */
  governance: () => boolean = () => true;

  constructor(private root: Db, private opts: { log?: (m: string) => void; email?: (to: string, subject: string, text: string) => Promise<void> } = {}) {
    // 0.27.4: the same counts per person (signed-in questions only).
    root.exec('CREATE TABLE IF NOT EXISTS ai_usage_person_daily (day TEXT NOT NULL, user_id INTEGER NOT NULL, questions INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, user_id))');
  }

  limits(): AiLimits {
    let s: Partial<AiLimits> = {};
    try { s = JSON.parse(getSetting(this.root, 'ai_limits') || '{}') as Partial<AiLimits>; } catch { s = {}; }
    return { ...DEFAULT_LIMITS, ...s, prices: { ...DEFAULT_LIMITS.prices, ...(s.prices || {}) } };
  }

  /** Validates and stores a change; throws an Error with a message for the user. */
  save(patch: Partial<AiLimits>): AiLimits {
    const next: AiLimits = { ...this.limits() };
    const num = (v: unknown, what: string, min = 0): number | null => {
      if (v === null || v === '' || v === undefined) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min) throw new Error(`${what} must be a number, ${min} or more`);
      return n;
    };
    if (patch.perQuestion !== undefined) {
      const n = num(patch.perQuestion, 'Tokens per question', 10_000);
      if (n === null) throw new Error('Tokens per question needs a number (10,000 or more)');
      next.perQuestion = Math.round(n);
    }
    if (patch.perHour !== undefined) next.perHour = Math.round(num(patch.perHour, 'Questions per hour') ?? 0);
    if (patch.budgetUnit !== undefined) {
      if (patch.budgetUnit !== 'tokens' && patch.budgetUnit !== 'usd') throw new Error('Budgets are in tokens or usd');
      next.budgetUnit = patch.budgetUnit;
    }
    if (patch.daily !== undefined) next.daily = num(patch.daily, 'The daily budget');
    if (patch.perPersonDaily !== undefined) {
      next.perPersonDaily = num(patch.perPersonDaily, 'The daily budget per person');
      if (next.perPersonDaily != null && !this.governance()) throw new AiPlusError('A daily share per person is part of Obzerver Plus: Settings → Plus.');
    }
    if (patch.monthly !== undefined) next.monthly = num(patch.monthly, 'The monthly budget');
    if (patch.prices) next.prices = { input: num(patch.prices.input, 'The input price'), output: num(patch.prices.output, 'The output price') };
    if (patch.thresholds !== undefined) {
      const t = [...new Set((Array.isArray(patch.thresholds) ? patch.thresholds : []).map(Number))].filter((x) => x > 0 && x <= 1000).sort((a, b) => a - b);
      if (t.length > 5) throw new Error('Up to 5 notification thresholds');
      next.thresholds = t.map((x) => Math.round(x));
    }
    if (patch.notify !== undefined) next.notify = String(patch.notify || '').slice(0, 1000);
    if (patch.historyTurns !== undefined) next.historyTurns = Math.max(0, Math.min(20, Math.round(Number(patch.historyTurns) || 0)));
    if (next.budgetUnit === 'usd' && (next.daily != null || next.monthly != null || next.perPersonDaily != null) && !this.priced(next)) {
      throw new Error('Dollar budgets need both prices (USD per million input and output tokens)');
    }
    setSetting(this.root, 'ai_limits', JSON.stringify(next));
    this.limiterRate = -1;
    return next;
  }

  private priced(l = this.limits()): boolean { return l.prices.input != null && l.prices.output != null; }

  /** Dollars for these tokens, or null without prices. */
  cost(t: Tokens, l = this.limits()): number | null {
    if (!this.priced(l)) return null;
    return (t.input * (l.prices.input as number) + t.output * (l.prices.output as number)) / 1e6;
  }

  /** Tokens or dollars, whichever the budgets are in. */
  private spend(t: Tokens, l: AiLimits): number { return l.budgetUnit === 'usd' ? this.cost(t, l) ?? 0 : tokenTotal(t); }

  private sum(from: string, to?: string): Tokens & { questions: number } {
    const r = this.root.get<{ i: number | null; o: number | null; q: number | null }>(
      `SELECT SUM(input) i, SUM(output) o, SUM(questions) q FROM ai_usage_daily WHERE day >= ?${to ? ' AND day <= ?' : ''}`, ...(to ? [from, to] : [from]));
    return { input: r?.i ?? 0, output: r?.o ?? 0, questions: r?.q ?? 0 };
  }
  today(now = Date.now()) { const d = dayKey(now); return this.sum(d, d); }
  month(now = Date.now()) { return this.sum(`${monthKey(now)}-01`); }

  /** One person's use today. */
  personToday(userId: number, now = Date.now()): Tokens & { questions: number } {
    const r = this.root.get<{ i: number; o: number; q: number }>('SELECT input i, output o, questions q FROM ai_usage_person_daily WHERE day = ? AND user_id = ?', dayKey(now), userId);
    return { input: r?.i ?? 0, output: r?.o ?? 0, questions: r?.q ?? 0 };
  }

  /** Why a new question can't start right now, or null. `who` identifies the signed-in browser; `userId` the person. */
  check(who: string, now = Date.now(), userId: number | null = null): AiBlock | null {
    const l = this.limits();
    const budget = this.overBudget(now, l);
    if (budget) return budget;
    if (userId != null && l.perPersonDaily != null && this.governance() && this.spend(this.personToday(userId, now), l) >= l.perPersonDaily) {
      const share = l.budgetUnit === 'usd' ? `$${l.perPersonDaily.toFixed(2)}` : `${Math.round(l.perPersonDaily).toLocaleString('en-US')} tokens`;
      return { status: 402, kind: 'person', error: `You've used your daily share of Ask Obzeri (${share}). It's back at 00:00 UTC, or an admin can raise it in Usage → Ask Obzeri.` };
    }
    if (l.perHour > 0) {
      if (this.limiterRate !== l.perHour || !this.limiter) {
        this.limiter = new RateLimiter({ capacity: l.perHour, perSecond: l.perHour / 3600 });
        this.limiterRate = l.perHour;
      }
      const wait = this.limiter.take(who, now);
      if (wait > 0) {
        const mins = Math.max(1, Math.ceil(wait / 60));
        return { status: 429, kind: 'rate', retryAfter: wait, error: `That's ${l.perHour} questions in the last hour from this browser, the limit set in Usage → Ask Obzeri. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` };
      }
    }
    return null;
  }

  /** The daily or monthly budget is used up. */
  overBudget(now = Date.now(), l = this.limits()): AiBlock | null {
    const unit = (n: number) => (l.budgetUnit === 'usd' ? `$${n.toFixed(2)}` : `${Math.round(n).toLocaleString('en-US')} tokens`);
    if (l.monthly != null && this.spend(this.month(now), l) >= l.monthly) {
      return { status: 402, kind: 'monthly', error: `Ask Obzeri used this month's budget (${unit(l.monthly)}). It's back on the 1st, or raise the budget in Usage → Ask Obzeri.` };
    }
    if (l.daily != null && this.spend(this.today(now), l) >= l.daily) {
      return { status: 402, kind: 'daily', error: `Ask Obzeri used today's budget (${unit(l.daily)}). It's back at 00:00 UTC, or raise the budget in Usage → Ask Obzeri.` };
    }
    return null;
  }

  /** Count one model call as it happens (so a stopped question still counts). */
  record(project: string, model: string, t: Tokens, question: boolean, now = Date.now(), userId: number | null = null): void {
    if (userId != null) {
      this.root.run(`INSERT INTO ai_usage_person_daily(day, user_id, questions, input, output) VALUES(?, ?, ?, ?, ?)
        ON CONFLICT(day, user_id) DO UPDATE SET questions = questions + excluded.questions, input = input + excluded.input, output = output + excluded.output`,
        dayKey(now), userId, question ? 1 : 0, Math.round(t.input), Math.round(t.output));
    }
    this.root.run(`INSERT INTO ai_usage_daily(day, project, model, questions, input, output) VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, project, model) DO UPDATE SET questions = questions + excluded.questions, input = input + excluded.input, output = output + excluded.output`,
      dayKey(now), project, model, question ? 1 : 0, Math.round(t.input), Math.round(t.output));
    this.checkThresholds(now);
  }

  private checkThresholds(now: number): void {
    const l = this.limits();
    if (l.monthly == null || !l.thresholds.length) return;
    const spent = this.spend(this.month(now), l);
    const pct = (spent / l.monthly) * 100;
    let per: { month: string; notified: number[] } = { month: '', notified: [] };
    try { per = JSON.parse(getSetting(this.root, 'ai_period') || 'null') ?? per; } catch { /* reset */ }
    if (per.month !== monthKey(now)) per = { month: monthKey(now), notified: [] };
    const crossed = l.thresholds.filter((t) => pct >= t && !per.notified.includes(t));
    if (!crossed.length) return;
    per.notified.push(...crossed);
    setSetting(this.root, 'ai_period', JSON.stringify(per));
    const top = Math.max(...crossed);
    this.opts.log?.(`Ask Obzeri passed ${top}% of its monthly budget`);
    const to = l.notify.trim();
    if (to && this.opts.email) {
      const what = l.budgetUnit === 'usd' ? `$${spent.toFixed(2)} of $${l.monthly.toFixed(2)}` : `${Math.round(spent).toLocaleString('en-US')} of ${l.monthly.toLocaleString('en-US')} tokens`;
      this.opts.email(to, `Obzerver: Ask Obzeri used ${top}% of its monthly budget`,
        `Ask Obzeri has used ${what} this month (${Math.floor(pct)}%).${top >= 100 ? ' New questions wait for the 1st, or for a higher budget in Usage → Ask Obzeri.' : ''}`)
        .catch((e: Error) => this.opts.log?.(`Ask Obzeri budget email: ${e.message}`));
    }
  }

  notified(now = Date.now()): number[] {
    try { const p = JSON.parse(getSetting(this.root, 'ai_period') || 'null'); return p?.month === monthKey(now) ? p.notified : []; } catch { return []; }
  }

  /** Everything the Usage page shows for the assistant. */
  report(now = Date.now(), nameOf: (id: number) => string | null = () => null) {
    const l = this.limits();
    const month = this.month(now);
    const today = this.today(now);
    const from = `${monthKey(now)}-01`;
    const rows = this.root.all<{ day: string; project: string; model: string; questions: number; input: number; output: number }>('SELECT * FROM ai_usage_daily WHERE day >= ?', from);
    const daily: { day: string; tokens: number; questions: number; cost: number | null }[] = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); t < nextMonth(now); t += DAY) {
      const k = dayKey(t);
      const tk = rows.filter((r) => r.day === k).reduce((a, r) => ({ input: a.input + r.input, output: a.output + r.output, questions: a.questions + r.questions }), { input: 0, output: 0, questions: 0 });
      daily.push({ day: k, tokens: tokenTotal(tk), questions: tk.questions, cost: this.cost(tk, l) });
    }
    const group = (key: 'project' | 'model') => {
      const m = new Map<string, Tokens & { questions: number }>();
      for (const r of rows) { const g = m.get(r[key]) ?? { input: 0, output: 0, questions: 0 }; g.input += r.input; g.output += r.output; g.questions += r.questions; m.set(r[key], g); }
      return [...m].map(([name, t]) => ({ name, ...t, tokens: tokenTotal(t), cost: this.cost(t, l) })).sort((a, b) => b.tokens - a.tokens);
    };
    const spent = { month: this.spend(month, l), today: this.spend(today, l) };
    const block = this.overBudget(now, l);
    return {
      limits: l, month: { ...month, tokens: tokenTotal(month), cost: this.cost(month, l) }, today: { ...today, tokens: tokenTotal(today), cost: this.cost(today, l) },
      perQuestion: month.questions ? Math.round(tokenTotal(month) / month.questions) : null,
      spent, pct: { month: l.monthly ? (spent.month / l.monthly) * 100 : null, today: l.daily ? (spent.today / l.daily) * 100 : null },
      blocked: block ? { kind: block.kind, error: block.error } : null, notified: this.notified(now),
      daily, byProject: group('project'), byModel: group('model'), resetsAt: nextMonth(now),
      // 0.27.4: this month per person, and today's use against the per-person share.
      governance: this.governance(),
      byPerson: !this.governance() ? null : this.root.all<{ user_id: number; q: number; i: number; o: number }>('SELECT user_id, SUM(questions) q, SUM(input) i, SUM(output) o FROM ai_usage_person_daily WHERE day >= ? GROUP BY user_id', from)
        .map((r) => {
          const t = { input: r.i, output: r.o };
          const td = this.personToday(r.user_id, now);
          return { userId: r.user_id, name: nameOf(r.user_id) ?? `Removed account #${r.user_id}`, questions: r.q, ...t, tokens: tokenTotal(t), cost: this.cost(t, l), today: this.spend(td, l) };
        }).sort((a, b) => b.tokens - a.tokens),
    };
  }
}

/** A rough count for providers that report no usage (some local models): about four characters a token. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);
