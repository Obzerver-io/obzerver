// LLM calls on the server (0.23.0): each call's usage kept in llm_calls (from the Node SDK's usage records, which
// come for every call, or from the llm spans of OpenTelemetry traces), priced at ingest; llm spans in traces get
// their cost too, for the waterfall. Reads: one request's (or job's) LLM total, and usage by model and operation.
import { getSetting, setSetting, type Db } from './db.js';
import { priceOf, costOf, type Price } from './pricing.js';
import { bucketFor, tenantWhere } from './queries.js';
import { factors, hasBills } from './llmbills.js';

export interface LlmEntry {
  ts: number; durationMs: number; traceId: string | null; spanId: string | null; operation: string | null;
  provider: string; api: string; model: string | null; responseModel: string | null; stream: boolean;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  estimated: boolean; finishReason: string | null; toolCalls: number; ttftMs: number | null; status: number | null; error: string | null;
  userId: string | null; tenantId: string | null;
  serviceTier: string | null; cacheWrite1hTokens: number | null;
}

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
const s = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);

// ---------------------------------------------------------------- content controls (0.23.2)

/** What the server keeps of LLM conversations: all, only failed calls', or none (tokens, cost and timing always). */
export type ContentKeep = 'all' | 'failed' | 'none';
export interface ContentSetting { keep: ContentKeep }
export function contentSetting(db: Db): ContentSetting {
  try { const v = JSON.parse(getSetting(db, 'llm_content') ?? '{}') as Partial<ContentSetting>; return { keep: v.keep === 'failed' || v.keep === 'none' ? v.keep : 'all' }; } catch { return { keep: 'all' }; }
}
export function saveContentSetting(db: Db, patch: Partial<ContentSetting>): ContentSetting {
  if (patch.keep !== undefined && !['all', 'failed', 'none'].includes(patch.keep)) throw new Error('keep is all, failed or none');
  const next = { ...contentSetting(db), ...patch };
  setSetting(db, 'llm_content', JSON.stringify(next));
  return next;
}

/** A usage record from the SDK, checked. */
export function entryOf(x: Record<string, unknown>): LlmEntry | null {
  const ts = n(x.ts);
  if (ts == null) return null;
  return {
    ts, durationMs: Math.max(0, n(x.durationMs) ?? 0), traceId: s(x.traceId, 64), spanId: s(x.spanId, 32), operation: s(x.operation, 300),
    provider: s(x.provider, 60) ?? 'unknown', api: s(x.api, 30) ?? 'chat', model: s(x.model, 120), responseModel: s(x.responseModel, 120), stream: !!x.stream,
    inputTokens: n(x.inputTokens), outputTokens: n(x.outputTokens), cacheReadTokens: n(x.cacheReadTokens), cacheWriteTokens: n(x.cacheWriteTokens), reasoningTokens: n(x.reasoningTokens),
    estimated: !!x.estimated, finishReason: s(x.finishReason, 40), toolCalls: Math.max(0, n(x.toolCalls) ?? 0), ttftMs: n(x.ttftMs), status: n(x.status), error: s(x.error, 500),
    userId: s(x.userId, 200), tenantId: s(x.tenantId, 200),
    serviceTier: s(x.serviceTier, 40), cacheWrite1hTokens: n(x.cacheWrite1hTokens),
  };
}

/** An llm span from an OpenTelemetry trace, as a usage record (those come with their traces, not apart). */
export function entryOfSpan(t: { traceId: string; ts: number; name: string; userId?: string | null; tenantId?: string | null }, span: { id: string; start: number; duration: number; attrs?: Record<string, unknown>; error?: string }): LlmEntry | null {
  const a = span.attrs ?? {};
  return entryOf({ ...a, ts: t.ts + (n(span.start) ?? 0), durationMs: span.duration, traceId: t.traceId, spanId: span.id, operation: t.name, error: span.error ?? a.error ?? null, userId: t.userId ?? null, tenantId: t.tenantId ?? null });
}

/** The model a call is priced as: what was asked for, else what answered. */
const modelOf = (e: Pick<LlmEntry, 'model' | 'responseModel'>) => e.model ?? e.responseModel;

export function priceEntry(e: LlmEntry, overrides: Record<string, Price>): { cost: number | null; priced: string | null } {
  const p = priceOf(modelOf(e), overrides) ?? (e.responseModel && e.responseModel !== e.model ? priceOf(e.responseModel, overrides) : null);
  return { cost: costOf(p?.price, e), priced: p?.key ?? null };
}

/** Put the cost on an llm span (shown in the waterfall). */
export function priceSpan(span: { kind?: string; attrs?: Record<string, unknown> }, overrides: Record<string, Price>): void {
  if (span.kind !== 'llm' || !span.attrs) return;
  const a = span.attrs;
  const p = priceEntry({ model: s(a.model, 120), responseModel: s(a.responseModel, 120), inputTokens: n(a.inputTokens), outputTokens: n(a.outputTokens), cacheReadTokens: n(a.cacheReadTokens), cacheWriteTokens: n(a.cacheWriteTokens), cacheWrite1hTokens: n(a.cacheWrite1hTokens) } as LlmEntry, overrides);
  a.cost = p.cost;
  a.pricedAs = p.priced;
}

export function insertLlm(db: Db, ctx: { service: string; env: string | null; version: string | null }, entries: LlmEntry[], overrides: Record<string, Price>): number {
  let k = 0;
  for (const e of entries) {
    const p = priceEntry(e, overrides);
    db.run(`INSERT INTO llm_calls(ts, service, env, version, trace_id, span_id, operation, provider, api, model, response_model, stream, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated, finish_reason, tool_calls, ttft_ms, duration, status, error, cost, priced_as, user_id, tenant_id, service_tier, cache_write_1h_tokens)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    e.ts, ctx.service, ctx.env, ctx.version, e.traceId, e.spanId, e.operation, e.provider, e.api, modelOf(e), e.responseModel, e.stream ? 1 : 0, e.inputTokens, e.outputTokens,
    e.cacheReadTokens, e.cacheWriteTokens, e.reasoningTokens, e.estimated ? 1 : 0, e.finishReason, e.toolCalls, e.ttftMs, e.durationMs, e.status, e.error, p.cost, p.priced, e.userId, e.tenantId, e.serviceTier, e.cacheWrite1hTokens);
    k++;
  }
  return k;
}

// ---------------------------------------------------------------- reads

export interface LlmTotal {
  calls: number; failed: number; cost: number | null; unpriced: number; inputTokens: number; outputTokens: number; cacheReadTokens: number;
  durationMs: number; models: Array<{ model: string; calls: number; cost: number | null }>;
}

/** One request's (or job's) LLM calls, added up: shown at the top of its page. */
export function forExecution(db: Db, executionId: number): LlmTotal | null {
  const t = db.get<{ trace_id: string }>('SELECT trace_id FROM traces WHERE id = ?', executionId);
  if (!t) return null;
  const rows = db.all<{ model: string | null; cost: number | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; duration: number; error: string | null }>(
    'SELECT model, cost, input_tokens, output_tokens, cache_read_tokens, duration, error FROM llm_calls WHERE trace_id = ?', t.trace_id);
  if (!rows.length) return null;
  const by = new Map<string, { calls: number; cost: number | null }>();
  for (const r of rows) {
    const m = by.get(r.model ?? '?') ?? { calls: 0, cost: null };
    m.calls++;
    if (r.cost != null) m.cost = (m.cost ?? 0) + r.cost;
    by.set(r.model ?? '?', m);
  }
  const priced = rows.filter((r) => r.cost != null);
  return {
    calls: rows.length, failed: rows.filter((r) => r.error).length, cost: priced.length ? priced.reduce((a, r) => a + (r.cost ?? 0), 0) : null, unpriced: rows.length - priced.length,
    inputTokens: rows.reduce((a, r) => a + (r.input_tokens ?? 0), 0), outputTokens: rows.reduce((a, r) => a + (r.output_tokens ?? 0), 0),
    cacheReadTokens: rows.reduce((a, r) => a + (r.cache_read_tokens ?? 0), 0), durationMs: rows.reduce((a, r) => a + r.duration, 0),
    models: [...by.entries()].map(([model, x]) => ({ model, ...x })).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.calls - a.calls),
  };
}

export interface UsageRow {
  key: string; provider: string | null; calls: number; failed: number; rateLimited: number; cost: number | null; unpriced: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; p50Ms: number | null; p95Ms: number | null; ttftP50Ms: number | null;
  pricedAs?: string | null; services?: number;
}
export type UsageTotal = Omit<UsageRow, 'key' | 'provider' | 'p50Ms' | 'p95Ms' | 'ttftP50Ms'>;

/** The dashboard's window: time, and optionally one application and one environment. */
export interface LlmWindow { from: number; to: number; service?: string | null; env?: string | null; tenant?: string | null; tenantGuessed?: boolean; user?: string | null }

function whereOf(q: LlmWindow, extra = ''): { where: string; args: Array<string | number> } {
  const parts = ['ts > ?', 'ts <= ?'];
  const args: Array<string | number> = [q.from, q.to];
  if (q.service) { parts.push('service = ?'); args.push(q.service); }
  if (q.env) { parts.push('env = ?'); args.push(q.env); }
  // The dashboard's tenant and user pickers (0.23.2: calls carry both).
  if (q.tenant) { const t = tenantWhere(q.tenant, !!q.tenantGuessed); parts.push(t.sql); args.push(...t.args); }
  if (q.user) { parts.push('user_id = ?'); args.push(q.user); }
  return { where: parts.join(' AND ') + extra, args };
}

export type UsageBy = 'model' | 'operation' | 'tenant' | 'user';
const BY: Record<UsageBy, string> = {
  model: "COALESCE(model, '?')", operation: "COALESCE(operation, '(outside a request)')", tenant: "COALESCE(tenant_id, '(no tenant)')", user: "COALESCE(user_id, '(no user)')",
};

/** Usage in a window, by model, operation (route/job), tenant or user, most expensive first. */
export function usage(db: Db, q: LlmWindow & { by?: UsageBy }): { total: UsageTotal; rows: UsageRow[] } {
  const by = BY[q.by ?? 'model'] ?? BY.model;
  const { where, args } = whereOf(q);
  const rows = db.all<{ k: string; provider: string | null; calls: number; failed: number; rl: number; cost: number | null; unpriced: number; i: number; o: number; c: number; pa: string | null; svc: number }>(
    `SELECT ${by} k, MAX(provider) provider, COUNT(*) calls, SUM(error IS NOT NULL) failed, SUM(status = 429) rl, SUM(cost) cost, SUM(cost IS NULL) unpriced,
      SUM(COALESCE(input_tokens, 0)) i, SUM(COALESCE(output_tokens, 0)) o, SUM(COALESCE(cache_read_tokens, 0)) c, MAX(priced_as) pa, COUNT(DISTINCT service) svc
      FROM llm_calls WHERE ${where} GROUP BY k`, ...args);
  const pct = (k: string, col: 'duration' | 'ttft_ms', p: number): number | null => {
    const v = db.all<{ v: number }>(`SELECT ${col} v FROM llm_calls WHERE ${where} AND ${by} = ? AND ${col} IS NOT NULL ORDER BY ${col}`, ...args, k).map((r) => r.v);
    return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
  };
  const out: UsageRow[] = rows.map((r) => ({
    key: r.k, provider: r.provider, calls: r.calls, failed: r.failed, rateLimited: r.rl, cost: r.cost, unpriced: r.unpriced, inputTokens: r.i, outputTokens: r.o, cacheReadTokens: r.c,
    p50Ms: pct(r.k, 'duration', 0.5), p95Ms: pct(r.k, 'duration', 0.95), ttftP50Ms: pct(r.k, 'ttft_ms', 0.5), pricedAs: (q.by ?? 'model') === 'model' ? r.pa : undefined, services: r.svc,
  })).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.calls - a.calls);
  const sum = (f: (r: UsageRow) => number) => out.reduce((a, r) => a + f(r), 0);
  return {
    total: { calls: sum((r) => r.calls), failed: sum((r) => r.failed), rateLimited: sum((r) => r.rateLimited), cost: out.some((r) => r.cost != null) ? sum((r) => r.cost ?? 0) : null,
      unpriced: sum((r) => r.unpriced), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens), cacheReadTokens: sum((r) => r.cacheReadTokens) },
    rows: out,
  };
}

/** The LLM calls page's top: totals, the same for the window before (for the change), p50 time to first token,
 *  and cost, calls and failures over time with the most expensive models split out. */
export function overview(db: Db, q: LlmWindow): Record<string, unknown> {
  const len = q.to - q.from;
  const cur = usage(db, q);
  const prev = usage(db, { ...q, from: q.from - len, to: q.from }).total;
  const { where, args } = whereOf(q);
  const ttft = db.all<{ v: number }>(`SELECT ttft_ms v FROM llm_calls WHERE ${where} AND ttft_ms IS NOT NULL ORDER BY ttft_ms`, ...args).map((r) => r.v);
  const size = bucketFor(q.from, q.to);
  const start = Math.floor(q.from / size) * size;
  const n = Math.ceil((q.to - start) / size);
  const top = cur.rows.filter((r) => r.cost).slice(0, 4).map((r) => r.key);
  // 0.24.1: the cost card and chart follow the bill where the providers have reported (the Models tab stays estimated).
  const billed = hasBills(db);
  const f = billed ? factors(db, q.from - len, q.to) : null;
  const total = { ...cur.total }, previous = { ...prev };
  if (billed) {
    const pw = whereOf({ ...q, from: q.from - len, to: q.from });
    if (total.cost != null) total.cost = costBy(db, where, args, null, q.from, q.to).by.get('') ?? 0;
    if (previous.cost != null) previous.cost = costBy(db, pw.where, pw.args, null, q.from - len, q.from).by.get('') ?? 0;
  }
  const pts = Array.from({ length: n }, (_, i) => ({ t: start + i * size, calls: 0, failed: 0, cost: 0, tokens: 0, ...Object.fromEntries([...top, 'other'].map((m) => [`m:${m}`, 0])) } as Record<string, number>));
  for (const r of db.all<{ ts: number; provider: string; model: string | null; cost: number | null; error: string | null; i: number | null; o: number | null }>(
    `SELECT ts, provider, model, cost, error, input_tokens i, output_tokens o FROM llm_calls WHERE ${where}`, ...args)) {
    const i = Math.floor((r.ts - start) / size);
    if (i < 0 || i >= n) continue;
    const p = pts[i];
    const c = (r.cost ?? 0) * (f && r.cost ? f(new Date(r.ts).toISOString().slice(0, 10), r.provider, r.model) : 1);
    p.calls++; if (r.error) p.failed++; p.cost += c; p.tokens += (r.i ?? 0) + (r.o ?? 0);
    p[`m:${r.model && top.includes(r.model) ? r.model : 'other'}`] += c;
  }
  return { total, previous, billed, ttftP50Ms: ttft.length ? ttft[Math.floor(ttft.length / 2)] : null, bucketMs: size, models: top, points: pts };
}

/** Single calls, newest (or slowest, most expensive, failed) first, each with its request. */
export function recentCalls(db: Db, q: LlmWindow & { sort?: 'recent' | 'slow' | 'cost' | 'failed'; model?: string | null; operation?: string | null; tenant?: string | null; user?: string | null; limit?: number }): Array<Record<string, unknown>> {
  const order = q.sort === 'slow' ? 'duration DESC' : q.sort === 'cost' ? 'cost IS NULL, cost DESC' : 'ts DESC';
  const { where, args } = whereOf(q, (q.sort === 'failed' ? ' AND error IS NOT NULL' : '') + (q.model ? ' AND model = ?' : '') + (q.operation ? ' AND operation = ?' : '') + (q.tenant ? ' AND tenant_id = ?' : '') + (q.user ? ' AND user_id = ?' : ''));
  if (q.model) args.push(q.model);
  if (q.operation) args.push(q.operation);
  if (q.tenant) args.push(q.tenant);
  if (q.user) args.push(q.user);
  return db.all<Record<string, unknown>>(`SELECT l.ts, l.service, l.env, l.operation, l.provider, l.model, l.api, l.stream, l.input_tokens inputTokens, l.output_tokens outputTokens,
    l.cache_read_tokens cacheReadTokens, l.cost, l.user_id userId, l.tenant_id tenantId, l.duration durationMs, l.ttft_ms ttftMs, l.finish_reason finishReason, l.tool_calls toolCalls, l.status, l.error, l.span_id spanId,
    (SELECT t.id FROM traces t WHERE t.trace_id = l.trace_id LIMIT 1) executionId
    FROM llm_calls l WHERE ${where.replace(/\b(ts|service|env|error|model|operation|tenant_id|user_id)\b/g, 'l.$1')} ORDER BY ${order.replace(/\b(duration|cost|ts)\b/g, 'l.$1')} LIMIT ?`, ...args, Math.min(q.limit ?? 20, 500));
}

// ---------------------------------------------------------------- spend: who, and against the budgets (0.23.2)

/**
 * 0.24.1: cost summed by a column, scaled to what the providers billed where they have (llmbills.ts; fetched by Obzerver Plus); estimated
 * elsewhere. `col` is an SQL expression (or null for one total).
 */
/** Cost summed by a column (exported for Obzerver Plus's budgets, 0.28.1). */
export function costBy(db: Db, where: string, args: Array<string | number>, col: string | null, from: number, to: number): { by: Map<string, number>; billed: boolean } {
  const k = col ?? "''";
  if (!hasBills(db)) {
    return { by: new Map(db.all<{ k: string; c: number | null }>(`SELECT ${k} k, SUM(cost) c FROM llm_calls WHERE ${where} GROUP BY k`, ...args).map((r) => [r.k, r.c ?? 0])), billed: false };
  }
  const f = factors(db, from, to);
  const by = new Map<string, number>();
  for (const r of db.all<{ k: string; day: string; provider: string; model: string | null; c: number | null }>(
    `SELECT ${k} k, strftime('%Y-%m-%d', ts / 1000, 'unixepoch') day, provider, model, SUM(cost) c FROM llm_calls WHERE ${where} AND cost IS NOT NULL GROUP BY k, day, provider, model`, ...args)) {
    by.set(r.k, (by.get(r.k) ?? 0) + (r.c ?? 0) * f(r.day, r.provider, r.model));
  }
  return { by, billed: true };
}

export interface SpendRow { key: string; calls: number; cost: number | null; previous: number | null; share: number; topModel: string | null; failed: number }

/** Who spent in a window (tenants, users, routes or jobs), with the window before for the change, and each one's
 *  main model. The share is of the window's priced cost. */
export function spend(db: Db, q: LlmWindow & { by: 'tenant' | 'user' | 'operation'; limit?: number }): { total: number | null; attributed: number; billed: boolean; rows: SpendRow[] } {
  const col = BY[q.by];
  const { where, args } = whereOf(q);
  const len = q.to - q.from;
  const prev = whereOf({ ...q, from: q.from - len, to: q.from });
  const counts = db.all<{ k: string; calls: number; priced: number; failed: number }>(`SELECT ${col} k, COUNT(*) calls, SUM(cost IS NOT NULL) priced, SUM(error IS NOT NULL) failed FROM llm_calls WHERE ${where} GROUP BY k`, ...args);
  // 0.24.1: costs scaled to the bill where the providers have reported.
  const now = costBy(db, where, args, col, q.from, q.to);
  const before = costBy(db, prev.where, prev.args, col, q.from - len, q.from).by;
  const total = counts.some((r) => r.priced) ? [...now.by.values()].reduce((a, c) => a + c, 0) : null;
  const none = q.by === 'tenant' ? '(no tenant)' : q.by === 'user' ? '(no user)' : '(outside a request)';
  const top = (k: string) => db.get<{ m: string | null }>(`SELECT model m FROM llm_calls WHERE ${where} AND ${col} = ? GROUP BY model ORDER BY SUM(cost) DESC, COUNT(*) DESC LIMIT 1`, ...args, k)?.m ?? null;
  const out = counts.map((r) => ({ key: r.k, calls: r.calls, failed: r.failed, cost: r.priced ? now.by.get(r.k) ?? 0 : null, previous: before.get(r.k) ?? null }))
    .sort((x, y) => (y.cost ?? 0) - (x.cost ?? 0) || y.calls - x.calls).slice(0, Math.min(q.limit ?? 100, 500))
    .map((r) => ({ ...r, share: total ? (r.cost ?? 0) / total : 0, topModel: top(r.key) }));
  return { total, attributed: out.filter((r) => r.key !== none).reduce((a, r) => a + (r.cost ?? 0), 0), billed: now.billed, rows: out };
}
