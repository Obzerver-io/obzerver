// LLM calls on the server (0.23.0): each call's usage kept in llm_calls (from the Node SDK's usage records, which
// come for every call, or from the llm spans of OpenTelemetry traces), priced at ingest; llm spans in traces get
// their cost too, for the waterfall. Reads: one request's (or job's) LLM total, and usage by model and operation.
import type { Db } from './db.js';
import { priceOf, costOf, type Price } from './pricing.js';

export interface LlmEntry {
  ts: number; durationMs: number; traceId: string | null; spanId: string | null; operation: string | null;
  provider: string; api: string; model: string | null; responseModel: string | null; stream: boolean;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  estimated: boolean; finishReason: string | null; toolCalls: number; ttftMs: number | null; status: number | null; error: string | null;
}

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
const s = (v: unknown, max = 200): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);

/** A usage record from the SDK, checked. */
export function entryOf(x: Record<string, unknown>): LlmEntry | null {
  const ts = n(x.ts);
  if (ts == null) return null;
  return {
    ts, durationMs: Math.max(0, n(x.durationMs) ?? 0), traceId: s(x.traceId, 64), spanId: s(x.spanId, 32), operation: s(x.operation, 300),
    provider: s(x.provider, 60) ?? 'unknown', api: s(x.api, 30) ?? 'chat', model: s(x.model, 120), responseModel: s(x.responseModel, 120), stream: !!x.stream,
    inputTokens: n(x.inputTokens), outputTokens: n(x.outputTokens), cacheReadTokens: n(x.cacheReadTokens), cacheWriteTokens: n(x.cacheWriteTokens), reasoningTokens: n(x.reasoningTokens),
    estimated: !!x.estimated, finishReason: s(x.finishReason, 40), toolCalls: Math.max(0, n(x.toolCalls) ?? 0), ttftMs: n(x.ttftMs), status: n(x.status), error: s(x.error, 500),
  };
}

/** An llm span from an OpenTelemetry trace, as a usage record (those come with their traces, not apart). */
export function entryOfSpan(t: { traceId: string; ts: number; name: string }, span: { id: string; start: number; duration: number; attrs?: Record<string, unknown>; error?: string }): LlmEntry | null {
  const a = span.attrs ?? {};
  return entryOf({ ...a, ts: t.ts + (n(span.start) ?? 0), durationMs: span.duration, traceId: t.traceId, spanId: span.id, operation: t.name, error: span.error ?? a.error ?? null });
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
  const p = priceEntry({ model: s(a.model, 120), responseModel: s(a.responseModel, 120), inputTokens: n(a.inputTokens), outputTokens: n(a.outputTokens), cacheReadTokens: n(a.cacheReadTokens), cacheWriteTokens: n(a.cacheWriteTokens) } as LlmEntry, overrides);
  a.cost = p.cost;
  a.pricedAs = p.priced;
}

export function insertLlm(db: Db, ctx: { service: string; env: string | null; version: string | null }, entries: LlmEntry[], overrides: Record<string, Price>): number {
  let k = 0;
  for (const e of entries) {
    const p = priceEntry(e, overrides);
    db.run(`INSERT INTO llm_calls(ts, service, env, version, trace_id, span_id, operation, provider, api, model, response_model, stream, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated, finish_reason, tool_calls, ttft_ms, duration, status, error, cost, priced_as)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    e.ts, ctx.service, ctx.env, ctx.version, e.traceId, e.spanId, e.operation, e.provider, e.api, modelOf(e), e.responseModel, e.stream ? 1 : 0, e.inputTokens, e.outputTokens,
    e.cacheReadTokens, e.cacheWriteTokens, e.reasoningTokens, e.estimated ? 1 : 0, e.finishReason, e.toolCalls, e.ttftMs, e.durationMs, e.status, e.error, p.cost, p.priced);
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
}

/** Usage in a window, by model or by operation (route/job), most expensive first. For MCP now, and the LLM pages in 0.23.1. */
export function usage(db: Db, q: { from: number; to: number; by?: 'model' | 'operation'; service?: string | null }): { total: Omit<UsageRow, 'key' | 'provider' | 'p50Ms' | 'p95Ms' | 'ttftP50Ms'>; rows: UsageRow[] } {
  const by = q.by === 'operation' ? "COALESCE(operation, '(outside a request)')" : "COALESCE(model, '?')";
  const where = 'ts > ? AND ts <= ?' + (q.service ? ' AND service = ?' : '');
  const args: Array<string | number> = [q.from, q.to, ...(q.service ? [q.service] : [])];
  const rows = db.all<{ k: string; provider: string | null; calls: number; failed: number; rl: number; cost: number | null; unpriced: number; i: number; o: number; c: number }>(
    `SELECT ${by} k, MAX(provider) provider, COUNT(*) calls, SUM(error IS NOT NULL) failed, SUM(status = 429) rl, SUM(cost) cost, SUM(cost IS NULL) unpriced,
      SUM(COALESCE(input_tokens, 0)) i, SUM(COALESCE(output_tokens, 0)) o, SUM(COALESCE(cache_read_tokens, 0)) c FROM llm_calls WHERE ${where} GROUP BY k`, ...args);
  const pct = (k: string, col: 'duration' | 'ttft_ms', p: number): number | null => {
    const v = db.all<{ v: number }>(`SELECT ${col} v FROM llm_calls WHERE ${where} AND ${by} = ? AND ${col} IS NOT NULL ORDER BY ${col}`, ...args, k).map((r) => r.v);
    return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null;
  };
  const out: UsageRow[] = rows.map((r) => ({
    key: r.k, provider: r.provider, calls: r.calls, failed: r.failed, rateLimited: r.rl, cost: r.cost, unpriced: r.unpriced, inputTokens: r.i, outputTokens: r.o, cacheReadTokens: r.c,
    p50Ms: pct(r.k, 'duration', 0.5), p95Ms: pct(r.k, 'duration', 0.95), ttftP50Ms: pct(r.k, 'ttft_ms', 0.5),
  })).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.calls - a.calls);
  const sum = (f: (r: UsageRow) => number) => out.reduce((a, r) => a + f(r), 0);
  return {
    total: { calls: sum((r) => r.calls), failed: sum((r) => r.failed), rateLimited: sum((r) => r.rateLimited), cost: out.some((r) => r.cost != null) ? sum((r) => r.cost ?? 0) : null,
      unpriced: sum((r) => r.unpriced), inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens), cacheReadTokens: sum((r) => r.cacheReadTokens) },
    rows: out,
  };
}

/** Recent calls (slowest, failed or most expensive), each with its request. */
export function recentCalls(db: Db, q: { from: number; to: number; sort?: 'recent' | 'slow' | 'cost' | 'failed'; limit?: number }): Array<Record<string, unknown>> {
  const order = q.sort === 'slow' ? 'duration DESC' : q.sort === 'cost' ? 'cost DESC' : 'ts DESC';
  return db.all<Record<string, unknown>>(`SELECT l.ts, l.service, l.operation, l.provider, l.model, l.api, l.stream, l.input_tokens inputTokens, l.output_tokens outputTokens, l.cost, l.duration durationMs,
    l.ttft_ms ttftMs, l.finish_reason finishReason, l.tool_calls toolCalls, l.status, l.error, (SELECT t.id FROM traces t WHERE t.trace_id = l.trace_id LIMIT 1) executionId
    FROM llm_calls l WHERE l.ts > ? AND l.ts <= ?${q.sort === 'failed' ? ' AND l.error IS NOT NULL' : ''} ORDER BY ${order} LIMIT ?`, q.from, q.to, Math.min(q.limit ?? 20, 200));
}
