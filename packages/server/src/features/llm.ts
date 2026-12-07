// LLM calls (0.23): routes, the MCP tool, and the budget check after LLM calls arrive.
import * as LLM from '../llm.js';
import * as BILL from '../llmbilling.js';
import * as Q from '../queries.js';
import { setSetting } from '../db.js';
import { BUILT_IN_PRICES, PRICES_AS_OF, overridesOf, type Price } from '../pricing.js';
import { schema } from '../mcpschema.js';
import type { Tool } from '../mcp.js';
import { CATALOG } from './catalog.js';
import type { ServerFeature, FeatureContext, WQ, IdParam } from './types.js';

/** 0.23.2: LLM budgets, checked after LLM calls arrive (at most every 30 seconds per project); crossings are emailed. */
const budgetChecked = new Map<string, number>();

function afterIngest(ctx: FeatureContext, slug: string, counts: { llm?: number }): void {
  if (!counts.llm) return;
  const now = Date.now();
  if (now - (budgetChecked.get(slug) ?? 0) < (ctx.config.llmBudgetCheckMs ?? 30_000)) return;
  budgetChecked.set(slug, now);
  try {
    const db = ctx.projects.db(slug);
    const notices = LLM.checkBudget(db, slug, now);
    const to = LLM.budgetOf(db).notify.trim();
    for (const n of notices) {
      ctx.app.log.info(n.subject);
      if (to) void ctx.mail(to, n.subject, n.text, '/usage').catch((e: Error) => ctx.app.log.warn(`llm budget email: ${e.message}`));
    }
  } catch (e) { ctx.app.log.warn(`llm budget: ${(e as Error).message}`); }
}

function routes(ctx: FeatureContext): void {
  const { app, db, read, w, currentProjectSlug } = ctx;
  // 0.24.1: what the providers billed. Admin keys are kept server-side and never sent back.
  app.get('/api/llm/billing', async () => BILL.billingSettings(db, currentProjectSlug()));
  app.put<{ Params: { provider: string }; Body: { key?: string | null; scope?: string[] } }>('/api/llm/billing/:provider', async (req, reply) => {
    const p = req.params.provider as BILL.BillingProvider;
    if (!BILL.BILLING_PROVIDERS.includes(p)) return reply.code(404).send({ error: 'Unknown provider' });
    try { BILL.saveBillingSource(db, p, req.body ?? {}); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    // Sync right away: the answer says whether the key works.
    await BILL.syncBilling(db, currentProjectSlug(), { urls: ctx.config.llmBillingUrls });
    return BILL.billingSettings(db, currentProjectSlug());
  });
  app.delete<{ Params: { provider: string } }>('/api/llm/billing/:provider', async (req, reply) => {
    const p = req.params.provider as BILL.BillingProvider;
    if (!BILL.BILLING_PROVIDERS.includes(p)) return reply.code(404).send({ error: 'Unknown provider' });
    BILL.saveBillingSource(db, p, null);
    return BILL.billingSettings(db, currentProjectSlug());
  });
  app.post('/api/llm/billing/sync', async () => { await BILL.syncBilling(db, currentProjectSlug(), { urls: ctx.config.llmBillingUrls }); return BILL.billingSettings(db, currentProjectSlug()); });
  app.get<WQ>('/api/llm/reconcile', async (req) => { const x = w(req.query); return BILL.reconcile(db, { from: x.from, to: x.to }); });
  app.get<IdParam>('/api/executions/:id/llm', async (req) => await read('llm', 'forExecution', Number(req.params.id)));
  const llmWin = (q: Q.WindowQuery) => { const x = w(q); return { from: x.from, to: x.to, service: x.service, env: x.env, tenant: x.tenant, tenantGuessed: x.tenantGuessed, user: x.user }; };
  app.get<WQ & { Querystring: { by?: LLM.UsageBy } }>('/api/llm/usage', async (req) => await read('llm', 'usage', { ...llmWin(req.query), by: req.query.by }));
  // 0.23.2: who spends (tenants, users, routes and jobs), the budgets, and what is kept of conversations.
  app.get<WQ & { Querystring: { by?: 'tenant' | 'user' | 'operation' } }>('/api/llm/spend', async (req) =>
    await read('llm', 'spend', { ...llmWin(req.query), by: req.query.by === 'user' || req.query.by === 'operation' ? req.query.by : 'tenant' }));
  app.get('/api/llm/budget', async () => await read('llm', 'budgetReport'));
  app.put<{ Body: Partial<LLM.LlmBudget> }>('/api/llm/budget', async (req, reply) => {
    try { LLM.saveBudget(db, req.body ?? {}); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    budgetChecked.delete(currentProjectSlug());
    return LLM.budgetReport(db);
  });
  app.get('/api/llm/content', async () => LLM.contentSetting(db));
  app.put<{ Body: Partial<LLM.ContentSetting> }>('/api/llm/content', async (req, reply) => {
    try { return LLM.saveContentSetting(db, req.body ?? {}); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.get<WQ>('/api/llm/overview', async (req) => await read('llm', 'overview', llmWin(req.query)));
  app.get<WQ & { Querystring: { sort?: 'recent' | 'slow' | 'cost' | 'failed'; model?: string; operation?: string; tenant?: string; user?: string } }>('/api/llm/calls', async (req) =>
    await read('llm', 'recentCalls', { ...llmWin(req.query), sort: req.query.sort, model: req.query.model || null, operation: req.query.operation || null, tenant: req.query.tenant || null, user: req.query.user || null, limit: 200 }));
  // Prices: the built-in table and this project's overrides (USD per million tokens). Already-stored calls keep their cost.
  app.get('/api/llm/prices', async () => ({ asOf: PRICES_AS_OF, builtIn: BUILT_IN_PRICES, overrides: overridesOf(db),
    // Models called in the last 30 days with no price: what to add.
    unpriced: db.all<{ model: string; calls: number }>('SELECT model, COUNT(*) calls FROM llm_calls WHERE cost IS NULL AND model IS NOT NULL AND ts > ? GROUP BY model ORDER BY calls DESC LIMIT 50', Date.now() - 30 * 86400e3) }));
  app.put<{ Body: Record<string, Price> }>('/api/llm/prices', async (req, reply) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    for (const [k, p] of Object.entries(body)) {
      if (!k.trim() || !p || ![p.input, p.output].every((x) => typeof x === 'number' && x >= 0 && Number.isFinite(x))) return reply.code(400).send({ error: `${k || '(empty)'}: input and output must be USD per million tokens` });
    }
    setSetting(db, 'llm_prices', JSON.stringify(Object.fromEntries(Object.entries(body).map(([k, p]) => [k.trim().toLowerCase(), p]))));
    return { overrides: overridesOf(db) };
  });
}

const tools: Tool[] = [
  {
    name: 'llm_usage',
    description: 'LLM calls (OpenAI, Anthropic, Google, Vercel AI SDK, or OpenTelemetry gen_ai spans): calls, failures, provider 429s, tokens (input, output, cached) and cost in USD, by model, by operation (the route or job that made them), by tenant or by user, most expensive first, with p50/p95 latency and time to first token. calls: "slow" | "cost" | "failed" | "recent" also lists single calls with the request that made them. Cost is null for models with no known price.',
    inputSchema: schema({ minutes: { type: 'number', description: 'Default 1440' }, by: { type: 'string', enum: ['model', 'operation', 'tenant', 'user'] }, budget: { type: 'boolean', description: "Also this month's spend against the LLM budgets (monthly, per tenant, per user) and the forecast" }, billing: { type: 'boolean', description: 'Also what the providers billed against the estimate in the window (when an Anthropic or OpenAI admin key is connected): per model, other charges such as web search, and models billed that no app reported' }, calls: { type: 'string', enum: ['recent', 'slow', 'cost', 'failed'] } }),
    run: (db, a) => {
      const now = Date.now(); const q = { from: now - (Number(a.minutes) || 1440) * 60000, to: now };
      const u = LLM.usage(db, { ...q, by: (['operation', 'tenant', 'user'] as const).find((x) => x === a.by) ?? 'model' });
      return { ...u, ...(a.budget ? { budget: LLM.budgetReport(db) } : {}), ...(a.billing ? { billing: BILL.reconcile(db, q) } : {}), ...(a.calls ? { calls: LLM.recentCalls(db, { ...q, sort: a.calls, limit: 20 }).map((c) => ({ ...c, executionId: c.executionId ?? undefined })) } : {}) };
    },
  },
];

/** Bills synced every 6 hours, for projects with a provider connected. */
const background: ServerFeature['background'] = [{
  label: 'llm billing', everyMs: 6 * 3600e3, firstAfterMs: 60_000,
  run: async (ctx, slug) => { const db = ctx.projects.db(slug); if (Object.keys(BILL.sourcesOf(db, slug)).length) await BILL.syncBilling(db, slug, { urls: ctx.config.llmBillingUrls }); },
}];

export const llm: ServerFeature = { ...CATALOG.llm, routes, tools, afterIngest, background };
