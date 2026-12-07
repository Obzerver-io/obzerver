// Real LLM costs (0.24.1): what the providers billed, next to what Obzerver estimated from tokens and list prices.
// The bill comes from each provider's admin cost API (Anthropic's Usage and Cost Analytics API, OpenAI's organization
// costs), a day at a time, synced every 6 hours. Where a day is billed, totals and budgets use the bill; the cost of
// each call is scaled by its day's and model's billed-to-estimated ratio, so what tenants, users and routes spent adds
// up to the bill. Days the provider hasn't reported yet stay estimated.
import { getSetting, setSetting, type Db } from './db.js';
import { canonicalModel, priceOf } from './pricing.js';

export type BillingProvider = 'anthropic' | 'openai';
export const BILLING_PROVIDERS: BillingProvider[] = ['anthropic', 'openai'];

export interface BillingSource {
  /** An admin key: Anthropic `sk-ant-admin…` (or a key with read:analytics), OpenAI `sk-admin-…`. */
  key: string;
  /** Only these Anthropic workspaces / OpenAI projects (empty: the whole organization). */
  scope: string[];
  /** The demo's made-up bill: never synced. */
  demo?: boolean;
}
export interface BillingState { lastSync: number | null; refreshedAt: number | null; error: string | null; days: number }
export type BillingSettings = Partial<Record<BillingProvider, BillingSource>>;

const ENV: Record<BillingProvider, string> = { anthropic: 'OBZERVER_ANTHROPIC_ADMIN_KEY', openai: 'OBZERVER_OPENAI_ADMIN_KEY' };
const DEFAULT_URL: Record<BillingProvider, string> = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com' };

function stored(db: Db): BillingSettings {
  try { return JSON.parse(getSetting(db, 'llm_billing') ?? '{}') as BillingSettings; } catch { return {}; }
}

/** The sources in use: set in Settings, or (the default project) by OBZERVER_ANTHROPIC_ADMIN_KEY / OBZERVER_OPENAI_ADMIN_KEY. */
export function sourcesOf(db: Db, project = 'default'): Partial<Record<BillingProvider, BillingSource & { from: 'env' | 'settings' }>> {
  const s = stored(db);
  const out: Partial<Record<BillingProvider, BillingSource & { from: 'env' | 'settings' }>> = {};
  for (const p of BILLING_PROVIDERS) {
    const env = project === 'default' ? process.env[ENV[p]]?.trim() : undefined;
    if (env) out[p] = { key: env, scope: (process.env[`${ENV[p]}_SCOPE`] ?? '').split(',').map((x) => x.trim()).filter(Boolean), from: 'env' };
    else if (s[p]?.key) out[p] = { key: s[p]!.key, scope: s[p]!.scope ?? [], from: 'settings', ...(s[p]!.demo ? { demo: true } : {}) };
  }
  return out;
}

const mask = (k: string) => (k.length > 12 ? `${k.slice(0, 10)}…${k.slice(-4)}` : '…');

/** What Settings shows: never the key itself. */
export function billingSettings(db: Db, project = 'default') {
  const src = sourcesOf(db, project);
  return Object.fromEntries(BILLING_PROVIDERS.map((p) => [p, {
    connected: !!src[p], key: src[p] ? mask(src[p]!.key) : null, scope: src[p]?.scope ?? [], from: src[p]?.from ?? null, env: ENV[p], demo: !!src[p]?.demo, ...stateOf(db, p),
  }]));
}

export function saveBillingSource(db: Db, p: BillingProvider, v: { key?: string | null; scope?: string[] } | null): void {
  if (!BILLING_PROVIDERS.includes(p)) throw new Error(`Unknown provider ${p}`);
  const s = stored(db);
  if (v === null || v.key === null) { delete s[p]; db.run('DELETE FROM llm_billed WHERE provider = ?', p); setState(db, p, { lastSync: null, refreshedAt: null, error: null, days: 0 }); }
  else {
    const key = (v.key ?? s[p]?.key ?? '').trim();
    if (!key) throw new Error('An admin key is needed');
    if (p === 'anthropic' && !/^sk-ant-/.test(key)) throw new Error('An Anthropic admin key starts with sk-ant-admin');
    if (p === 'openai' && !/^sk-/.test(key)) throw new Error('An OpenAI admin key starts with sk-admin-');
    s[p] = { key, scope: (v.scope ?? s[p]?.scope ?? []).map((x) => String(x).trim()).filter(Boolean).slice(0, 100) };
  }
  setSetting(db, 'llm_billing', JSON.stringify(s));
}

function stateOf(db: Db, p: BillingProvider): BillingState {
  try { return { lastSync: null, refreshedAt: null, error: null, days: 0, ...(JSON.parse(getSetting(db, `llm_billing_state_${p}`) ?? '{}') as Partial<BillingState>) }; } catch { return { lastSync: null, refreshedAt: null, error: null, days: 0 }; }
}
const setState = (db: Db, p: BillingProvider, s: BillingState) => setSetting(db, `llm_billing_state_${p}`, JSON.stringify(s));

// ---------------------------------------------------------------- fetching

/** One provider's bill: a row per day, model, kind of charge (tokens, web search…) and tier, in US dollars. */
export interface BilledRow { day: string; model: string; kind: string; tier: string; amount: number; listAmount: number | null; requests: number | null }

type Fetch = typeof fetch;
const DAY = 86400e3;
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Anthropic's Usage and Cost Analytics API: amounts in cents, at most 31 days per request. */
export async function fetchAnthropic(src: BillingSource, from: number, to: number, f: Fetch = fetch, base = DEFAULT_URL.anthropic): Promise<{ rows: BilledRow[]; refreshedAt: number | null }> {
  const rows: BilledRow[] = [];
  let refreshedAt: number | null = null;
  for (let a = Math.max(from, Date.parse('2026-01-01T00:00:00Z')); a < to; a += 31 * DAY) {
    const b = Math.min(to, a + 31 * DAY);
    let page: string | null = null;
    do {
      const q = new URLSearchParams({ starting_at: new Date(a).toISOString(), ending_at: new Date(b).toISOString(), time_bucket_width: '1d', limit: '1000' });
      for (const g of ['model', 'service_tier', 'cost_type']) q.append('group_by[]', g);
      for (const w of src.scope) q.append('workspace_ids[]', w);
      if (page) q.set('page', page);
      const url = `${base}/v1/organizations/analytics/cost?${q}`;
      const head = { 'anthropic-version': '2026-10-21', 'anthropic-beta': 'analytics-usage-cost-2026-08-24' };
      // The docs show a bearer token; admin keys have long been sent as x-api-key. Try one, then the other.
      let res = await f(url, { headers: { ...head, authorization: `Bearer ${src.key}` } });
      if (res.status === 401) res = await f(url, { headers: { ...head, 'x-api-key': src.key } });
      const j = await res.json().catch(() => ({})) as { data?: Array<Record<string, any>>; has_more?: boolean; next_page?: string | null; data_refreshed_at?: string | null; error?: { message?: string } };
      if (!res.ok) throw new Error(`Anthropic: ${j.error?.message ?? `HTTP ${res.status}`}`);
      if (j.data_refreshed_at) refreshedAt = Math.min(refreshedAt ?? Infinity, Date.parse(j.data_refreshed_at));
      for (const r of j.data ?? []) {
        const g = r.group ?? {};
        rows.push({
          day: String(r.starting_at).slice(0, 10), model: g.model ?? '(other)', kind: g.cost_type ?? 'tokens', tier: g.service_tier ?? 'standard',
          amount: Number(r.cost?.amount ?? 0) / 100, listAmount: r.cost?.list_amount != null ? Number(r.cost.list_amount) / 100 : null, requests: typeof r.cost?.requests === 'number' ? r.cost.requests : null,
        });
      }
      page = j.has_more ? j.next_page ?? null : null;
    } while (page);
  }
  return { rows, refreshedAt };
}

/** OpenAI's organization costs: amounts in dollars, by line item ("gpt-5.5, input", "web search tool calls"). */
export async function fetchOpenAI(src: BillingSource, from: number, to: number, f: Fetch = fetch, base = DEFAULT_URL.openai): Promise<{ rows: BilledRow[]; refreshedAt: number | null }> {
  const rows: BilledRow[] = [];
  let page: string | null = null;
  do {
    const q = new URLSearchParams({ start_time: String(Math.floor(from / 1000)), end_time: String(Math.floor(to / 1000)), bucket_width: '1d', limit: '180' });
    q.append('group_by[]', 'line_item');
    for (const p of src.scope) q.append('project_ids[]', p);
    if (page) q.set('page', page);
    const res = await f(`${base}/v1/organization/costs?${q}`, { headers: { authorization: `Bearer ${src.key}`, 'content-type': 'application/json' } });
    const j = await res.json().catch(() => ({})) as { data?: Array<{ start_time: number; results?: Array<Record<string, any>> }>; has_more?: boolean; next_page?: string | null; error?: { message?: string } };
    if (!res.ok) throw new Error(`OpenAI: ${j.error?.message ?? `HTTP ${res.status}`}`);
    for (const b of j.data ?? []) {
      for (const r of b.results ?? []) {
        const item = String(r.line_item ?? '');
        const [head, what] = item.split(/,\s*/);
        // "gpt-5.5, input" is a model's tokens; anything else ("web search tool calls") is its own kind of charge.
        const tokens = !!what && /input|output|cached|audio|image|text/i.test(what);
        rows.push({ day: dayOf(b.start_time * 1000), model: r.model ?? (tokens ? head : '(other)'), kind: tokens ? 'tokens' : item || 'other', tier: 'standard',
          amount: Number(r.amount?.value ?? 0), listAmount: null, requests: null });
      }
    }
    page = j.has_more ? j.next_page ?? null : null;
  } while (page);
  // OpenAI doesn't say how fresh it is: yesterday and before are taken as final.
  return { rows, refreshedAt: Math.floor(to / DAY) * DAY };
}

/** Sync one project's bills: the last 35 days, replacing what was stored for them. */
export async function syncBilling(db: Db, project = 'default', opts: { now?: number; fetch?: Fetch; urls?: Partial<Record<BillingProvider, string>>; days?: number } = {}): Promise<Partial<Record<BillingProvider, BillingState>>> {
  const now = opts.now ?? Date.now();
  const to = Math.floor(now / DAY) * DAY + DAY;
  const from = to - (opts.days ?? 35) * DAY;
  const out: Partial<Record<BillingProvider, BillingState>> = {};
  for (const [p, src] of Object.entries(sourcesOf(db, project)) as Array<[BillingProvider, BillingSource]>) {
    if (src.demo) continue;
    const prev = stateOf(db, p);
    try {
      const got = await (p === 'anthropic' ? fetchAnthropic : fetchOpenAI)(src, from, to, opts.fetch ?? fetch, opts.urls?.[p]);
      // Rows are summed per key: a provider may split one day and model across tiers we fold, or pages.
      const sum = new Map<string, BilledRow>();
      for (const r of got.rows) {
        const k = [r.day, r.model, r.kind, r.tier].join('\u0000');
        const cur = sum.get(k);
        if (cur) { cur.amount += r.amount; cur.listAmount = cur.listAmount == null || r.listAmount == null ? null : cur.listAmount + r.listAmount; cur.requests = cur.requests == null || r.requests == null ? null : cur.requests + r.requests; }
        else sum.set(k, { ...r });
      }
      db.tx(() => {
        db.run('DELETE FROM llm_billed WHERE provider = ? AND day >= ?', p, dayOf(from));
        for (const r of sum.values()) {
          db.run('INSERT INTO llm_billed(day, provider, model, model_key, kind, tier, amount, list_amount, requests) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
            r.day, p, r.model, keyOf(r.model), r.kind, r.tier, r.amount, r.listAmount, r.requests);
        }
      });
      out[p] = { lastSync: now, refreshedAt: got.refreshedAt, error: null, days: new Set([...sum.values()].map((r) => r.day)).size };
    } catch (e) {
      out[p] = { ...prev, lastSync: now, error: (e as Error).message.slice(0, 300) };
    }
    setState(db, p, out[p]!);
  }
  return out;
}

/** Calls and bills are joined on the model as priced ("claude-sonnet-5-5-20261001" and "claude-sonnet-5-5" are one). */
export const keyOf = (model: string | null): string => (model ? priceOf(model)?.key ?? canonicalModel(model) : '(other)');

// ---------------------------------------------------------------- reconciling

/** Which providers' calls a bill covers: OpenAI's bill is api.openai.com (not Azure, not compatible APIs). */
const CALLS_OF: Record<BillingProvider, string[]> = { anthropic: ['anthropic'], openai: ['openai'] };

/** The last day each provider has fully reported: days after it stay estimated. */
function billedThrough(db: Db, p: BillingProvider): string | null {
  const s = stateOf(db, p);
  if (!s.refreshedAt) return null;
  // The day the refresh fell in may be partial: the day before is the last complete one.
  return dayOf(s.refreshedAt - DAY);
}

export interface ModelRow { provider: BillingProvider; model: string; billed: number; estimated: number; calls: number; gap: number; note: 'not_seen' | 'not_billed' | null }

/** Billed against estimated in a window: totals, per model, other charges, and per day. Only billed days count. */
export function reconcile(db: Db, q: { from: number; to: number }) {
  const providers = BILLING_PROVIDERS.map((p) => ({ provider: p, ...stateOf(db, p), connected: !!sourcesOf(db)[p] || !!stored(db)[p], through: billedThrough(db, p) }));
  const rows: ModelRow[] = [];
  const other: Array<{ provider: BillingProvider; kind: string; amount: number }> = [];
  const days = new Map<string, { day: string; billed: number; estimated: number }>();
  const tiers: Array<{ provider: BillingProvider; tier: string; amount: number }> = [];
  for (const pv of providers) {
    if (!pv.through) continue;
    const a = dayOf(q.from), b = [dayOf(q.to), pv.through].sort()[0];
    if (b < a) continue;
    const bill = new Map<string, number>();
    for (const r of db.all<{ k: string; amount: number }>("SELECT model_key k, SUM(amount) amount FROM llm_billed WHERE provider = ? AND kind = 'tokens' AND day >= ? AND day <= ? GROUP BY k", pv.provider, a, b)) bill.set(r.k, r.amount);
    for (const r of db.all<{ kind: string; amount: number }>("SELECT kind, SUM(amount) amount FROM llm_billed WHERE provider = ? AND kind != 'tokens' AND day >= ? AND day <= ? GROUP BY kind HAVING amount > 0", pv.provider, a, b)) other.push({ provider: pv.provider, ...r });
    for (const r of db.all<{ tier: string; amount: number }>('SELECT tier, SUM(amount) amount FROM llm_billed WHERE provider = ? AND day >= ? AND day <= ? GROUP BY tier HAVING amount > 0', pv.provider, a, b)) tiers.push({ provider: pv.provider, ...r });
    const calls = new Map<string, { est: number; n: number }>();
    const prov = CALLS_OF[pv.provider].map(() => '?').join(', ');
    const lo = Date.parse(`${a}T00:00:00Z`), hi = Date.parse(`${b}T00:00:00Z`) + DAY;
    for (const r of db.all<{ model: string | null; est: number | null; n: number }>(`SELECT model, SUM(cost) est, COUNT(*) n FROM llm_calls WHERE provider IN (${prov}) AND ts >= ? AND ts < ? GROUP BY model`, ...CALLS_OF[pv.provider], lo, hi)) {
      const k = keyOf(r.model);
      const c = calls.get(k) ?? { est: 0, n: 0 };
      c.est += r.est ?? 0; c.n += r.n;
      calls.set(k, c);
    }
    for (const k of new Set([...bill.keys(), ...calls.keys()])) {
      const billed = bill.get(k) ?? 0, c = calls.get(k) ?? { est: 0, n: 0 };
      if (!billed && !c.est) continue;
      rows.push({ provider: pv.provider, model: k, billed, estimated: c.est, calls: c.n, gap: billed - c.est, note: billed && !c.n ? 'not_seen' : !billed && c.n ? 'not_billed' : null });
    }
    for (const r of db.all<{ day: string; amount: number }>('SELECT day, SUM(amount) amount FROM llm_billed WHERE provider = ? AND day >= ? AND day <= ? GROUP BY day', pv.provider, a, b)) {
      const d = days.get(r.day) ?? { day: r.day, billed: 0, estimated: 0 };
      d.billed += r.amount; days.set(r.day, d);
    }
    for (const r of db.all<{ day: string; est: number | null }>(`SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') day, SUM(cost) est FROM llm_calls WHERE provider IN (${prov}) AND ts >= ? AND ts < ? GROUP BY day`, ...CALLS_OF[pv.provider], lo, hi)) {
      const d = days.get(r.day) ?? { day: r.day, billed: 0, estimated: 0 };
      d.estimated += r.est ?? 0; days.set(r.day, d);
    }
  }
  rows.sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap));
  const billed = rows.reduce((s, r) => s + r.billed, 0) + other.reduce((s, r) => s + r.amount, 0);
  const estimated = rows.reduce((s, r) => s + r.estimated, 0);
  return {
    providers: providers.map(({ provider, connected, lastSync, refreshedAt, error, through }) => ({ provider, connected, lastSync, refreshedAt, error, through })),
    totals: { billed, estimated, gap: billed - estimated, gapPct: estimated ? ((billed - estimated) / estimated) * 100 : null },
    rows, other: other.sort((x, y) => y.amount - x.amount), tiers: tiers.sort((x, y) => y.amount - x.amount),
    days: [...days.values()].sort((x, y) => x.day.localeCompare(y.day)),
  };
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

/**
 * The demo's bills, made from its own calls: Sonnet billed a little above the estimate, some web search each day, an
 * Opus line no demo app made (another team on the key), GPT-5.4 mini on the flex tier at half price. Marked as demo
 * data, so nothing is ever fetched with its made-up keys.
 */
export function seedDemoBilling(db: Db, now = Date.now()): void {
  if (stored(db).anthropic || stored(db).openai) return;
  const through = Math.floor(now / DAY) * DAY; // start of today: every whole day before it is billed
  const days = db.all<{ day: string; provider: string; model: string | null; c: number | null }>(
    "SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') day, provider, model, SUM(cost) c FROM llm_calls WHERE ts < ? AND provider IN ('anthropic', 'openai') AND cost IS NOT NULL GROUP BY day, provider, model", through);
  if (!days.length) return;
  let seed = 7;
  const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  db.tx(() => {
    for (const d of days) {
      const p = d.provider as BillingProvider, k = keyOf(d.model);
      const flex = p === 'openai' && k.includes('mini');
      const amount = (d.c ?? 0) * (flex ? 0.5 : p === 'anthropic' ? 1.03 + r() * 0.02 : 1);
      db.run('INSERT INTO llm_billed(day, provider, model, model_key, kind, tier, amount, list_amount, requests) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)', d.day, p, k, k, 'tokens', flex ? 'flex' : 'standard', amount, d.c, null);
    }
    for (const day of new Set(days.filter((d) => d.provider === 'anthropic').map((d) => d.day))) {
      db.run("INSERT INTO llm_billed(day, provider, model, model_key, kind, tier, amount, list_amount, requests) VALUES(?, 'anthropic', 'claude-sonnet-5-5', 'claude-sonnet-5-5', 'web_search', 'standard', ?, ?, ?)", day, 0.04 + r() * 0.04, null, null);
      db.run("INSERT INTO llm_billed(day, provider, model, model_key, kind, tier, amount, list_amount, requests) VALUES(?, 'anthropic', 'claude-opus-5-5', 'claude-opus-5-5', 'tokens', 'standard', ?, ?, ?)", day, 0.15 + r() * 0.1, null, null);
    }
  });
  setSetting(db, 'llm_billing', JSON.stringify({ anthropic: { key: 'sk-ant-admin01-demo-demo-demo-0000', scope: [], demo: true }, openai: { key: 'sk-admin-demo-demo-demo-demo-0000', scope: [], demo: true } }));
  for (const p of BILLING_PROVIDERS) setState(db, p, { lastSync: now - 2 * 3600e3, refreshedAt: through, error: null, days: 30 });
}
