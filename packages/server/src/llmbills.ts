// What the providers billed for LLM calls, as stored (0.24.1): read here so totals, spend and budgets use the bill
// where a provider has reported a day, and estimates after it. Fetching the bills (provider admin keys, the sync) is
// part of Obzerver Plus since 0.28.1; without it no bills are stored and every cost stays estimated.
import { getSetting, setSetting, type Db } from './db.js';
import { canonicalModel, priceOf } from './pricing.js';

export type BillingProvider = 'anthropic' | 'openai';
export const BILLING_PROVIDERS: BillingProvider[] = ['anthropic', 'openai'];
export interface BillingState { lastSync: number | null; refreshedAt: number | null; error: string | null; days: number }

export const DAY = 86400e3;
export const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

export function stateOf(db: Db, p: BillingProvider): BillingState {
  try { return { lastSync: null, refreshedAt: null, error: null, days: 0, ...(JSON.parse(getSetting(db, `llm_billing_state_${p}`) ?? '{}') as Partial<BillingState>) }; } catch { return { lastSync: null, refreshedAt: null, error: null, days: 0 }; }
}
export const setState = (db: Db, p: BillingProvider, s: BillingState) => setSetting(db, `llm_billing_state_${p}`, JSON.stringify(s));

/** Calls and bills are joined on the model as priced ("claude-sonnet-5-5-20261001" and "claude-sonnet-5-5" are one). */
export const keyOf = (model: string | null): string => (model ? priceOf(model)?.key ?? canonicalModel(model) : '(other)');

/** Which providers' calls a bill covers: OpenAI's bill is api.openai.com (not Azure, not compatible APIs). */
export const CALLS_OF: Record<BillingProvider, string[]> = { anthropic: ['anthropic'], openai: ['openai'] };

/** The last day each provider has fully reported: days after it stay estimated. */
export function billedThrough(db: Db, p: BillingProvider): string | null {
  const s = stateOf(db, p);
  if (!s.refreshedAt) return null;
  // The day the refresh fell in may be partial: the day before is the last complete one.
  return dayOf(s.refreshedAt - DAY);
}

/**
 * Billed-to-estimated ratios by day, provider and model, for scaling calls' costs to the bill. Only where both are
 * known: a model not billed keeps its estimate, and charges that aren't tokens (web search…) are spread over the day's
 * calls to that provider in proportion to their cost.
 */
export function factors(db: Db, from: number, to: number): (day: string, provider: string, model: string | null) => number {
  const f = new Map<string, number>();
  for (const p of BILLING_PROVIDERS) {
    const through = billedThrough(db, p);
    if (!through) continue;
    const a = dayOf(from), b = [dayOf(to), through].sort()[0];
    if (b < a) continue;
    const bill = new Map<string, number>(), extra = new Map<string, number>();
    for (const r of db.all<{ day: string; k: string; kind: string; amount: number }>('SELECT day, model_key k, kind, SUM(amount) amount FROM llm_billed WHERE provider = ? AND day >= ? AND day <= ? GROUP BY day, k, kind', p, a, b)) {
      if (r.kind === 'tokens') bill.set(`${r.day}|${r.k}`, r.amount);
      else extra.set(r.day, (extra.get(r.day) ?? 0) + r.amount);
    }
    const est = new Map<string, number>(), dayEst = new Map<string, number>();
    const prov = CALLS_OF[p].map(() => '?').join(', ');
    for (const r of db.all<{ day: string; model: string | null; est: number | null }>(`SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') day, model, SUM(cost) est FROM llm_calls WHERE provider IN (${prov}) AND ts >= ? AND ts < ? AND cost IS NOT NULL GROUP BY day, model`,
      ...CALLS_OF[p], Date.parse(`${a}T00:00:00Z`), Date.parse(`${b}T00:00:00Z`) + DAY)) {
      const k = `${r.day}|${keyOf(r.model)}`;
      est.set(k, (est.get(k) ?? 0) + (r.est ?? 0));
      dayEst.set(r.day, (dayEst.get(r.day) ?? 0) + (r.est ?? 0));
    }
    for (const [k, e] of est) {
      if (e <= 0) continue;
      const day = k.slice(0, 10);
      const tokens = bill.has(k) ? bill.get(k)! / e : 1;
      const share = (extra.get(day) ?? 0) / (dayEst.get(day) || Infinity);
      f.set(`${p}|${k}`, tokens + share);
    }
  }
  return (day, provider, model) => {
    const p = BILLING_PROVIDERS.find((x) => CALLS_OF[x].includes(provider));
    return p ? f.get(`${p}|${day}|${keyOf(model)}`) ?? 1 : 1;
  };
}

/** Whether any provider's bill covers some of the window (so totals there are billed, not estimated). */
export const hasBills = (db: Db): boolean => BILLING_PROVIDERS.some((p) => !!billedThrough(db, p));
