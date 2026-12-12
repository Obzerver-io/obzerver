// 0.23.0. LLM calls on the server: prices (built-in, overrides, cache and long-context rates), usage records stored and
// priced at ingest, cost on llm spans, secrets masked, a request's LLM total, OpenTelemetry gen_ai spans, MCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';
import { priceOf, costOf, canonicalModel } from '../dist/pricing.js';
import { GRACE_MS } from '../dist/otlp.js';

type Json = Record<string, any>;
const close = (a: number | null, b: number, msg?: string) => assert.ok(a != null && Math.abs(a - b) < 1e-9, msg ?? `${a} ≈ ${b}`);

test('prices: dated and provider-prefixed names, overrides first, cached tokens and long-context rates', () => {
  assert.equal(priceOf('claude-sonnet-5-5-20261001')?.key, 'claude-sonnet-5-5');
  assert.equal(canonicalModel('models/gemini-3-pro'), 'gemini-3-pro');
  assert.equal(canonicalModel('us.anthropic.claude-opus-5-5-v1:0'), 'claude-opus-5-5');
  assert.equal(priceOf('my-finetune'), null);
  assert.equal(priceOf('gpt-5.5-mini'), null, 'another model, not a snapshot of gpt-5.5');
  assert.equal(priceOf('gpt-5.5-2026-11-12')?.key, 'gpt-5.5');
  assert.equal(priceOf('my-finetune', { 'my-finetune': { input: 1, output: 2 } })?.source, 'override');
  assert.equal(priceOf('claude-sonnet-5-5', { 'claude-sonnet-5-5': { input: 9, output: 9 } })?.price.input, 9, 'an override beats the built-in price');
  const p = priceOf('claude-sonnet-5-5')!.price;
  // 1M input of which 400k read from cache and 100k written; 200k out.
  close(costOf(p, { inputTokens: 1_000_000, cacheReadTokens: 400_000, cacheWriteTokens: 100_000, outputTokens: 200_000 }), 0.5 * 2 + 0.4 * 0.1 + 0.1 * 2.5 + 0.2 * 10);
  const h = priceOf('claude-haiku-5-5')!.price;
  close(costOf(h, { inputTokens: 200_000, outputTokens: 1000, cacheReadTokens: null, cacheWriteTokens: null }), 0.2 * 0.5 + 0.001 * 2.5);
  assert.equal(costOf(null, { inputTokens: 5, outputTokens: 5, cacheReadTokens: null, cacheWriteTokens: null }), null);
});

test('ingest: usage records priced and stored, cost on the llm span, secrets masked, the request total, MCP', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const now = Date.now();
  const tid = 'c'.repeat(32), root = 'd'.repeat(16);
  const llmSpan = (id: string, model: string, i: number, o: number) => ({ id, parentId: root, name: `chat ${model}`, kind: 'llm', start: 5, duration: 900, self: 900,
    attrs: { provider: 'anthropic', model, api: 'chat', stream: true, inputTokens: i, outputTokens: o, ttftMs: 210,
      messages: [{ role: 'user', content: 'use key sk-ant-api03-' + 'x'.repeat(90) + ' please' }], output: { role: 'assistant', content: 'ok' } } });
  const trace = { traceId: tid, spanId: root, parentSpanId: null, kind: 'http', name: 'POST /chat', method: 'POST', route: '/chat', path: '/chat', status: 200, ts: now - 5000, duration: 2000,
    userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true,
    spans: [{ id: root, parentId: null, name: 'POST /chat', kind: 'request', start: 0, duration: 2000, self: 100 }, llmSpan('e'.repeat(16), 'claude-sonnet-5-5', 10_000, 2000), llmSpan('f'.repeat(16), 'mystery-1', 100, 10)] };
  const rec = (spanId: string, model: string, i: number, o: number, extra: Json = {}) => ({ ts: now - 4990, durationMs: 900, traceId: tid, spanId, operation: 'POST /chat', provider: 'anthropic', api: 'chat',
    model, stream: true, inputTokens: i, outputTokens: o, ttftMs: 210, toolCalls: 0, finishReason: 'end_turn', ...extra });
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.23.0' }, service: { id: 'bot', version: '1.0.0', instance: 'h:1' }, traces: [trace], errors: [], logs: [], runtime: [], metrics: [],
    llm: [rec('e'.repeat(16), 'claude-sonnet-5-5', 10_000, 2000), rec('f'.repeat(16), 'mystery-1', 100, 10),
      // an unsampled call: no span, but its usage still counts
      { ...rec('9'.repeat(16), 'claude-sonnet-5-5', 1000, 100), traceId: null, operation: 'job nightly', status: 429, error: 'rate_limit_error' }] } });
  assert.equal(r.statusCode, 200);
  const rows = srv.db.all<Json>('SELECT model, cost, priced_as FROM llm_calls ORDER BY ts, model');
  assert.equal(rows.length, 3);
  close(rows.find((x) => x.model === 'claude-sonnet-5-5' && x.cost > 0.01)!.cost, 0.01 * 2 + 0.002 * 10);
  assert.equal(rows.find((x) => x.model === 'mystery-1')!.cost, null, 'no price: no cost, not zero');

  const id = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'POST /chat'")!.id;
  const spans = JSON.parse(srv.db.get<{ data: string }>('SELECT data FROM traces WHERE id = ?', id)!.data).spans as Json[];
  const s = spans.find((x) => x.kind === 'llm' && x.attrs.model === 'claude-sonnet-5-5')!;
  close(s.attrs.cost, 0.04);
  assert.equal(s.attrs.pricedAs, 'claude-sonnet-5-5');
  assert.doesNotMatch(s.attrs.messages[0].content, /sk-ant-api03-x/, 'secrets masked in the conversation');

  const total = (await srv.app.inject({ url: `/api/executions/${id}/llm` })).json();
  assert.deepEqual([total.calls, total.unpriced, total.inputTokens, total.outputTokens], [2, 1, 10_100, 2010]);
  close(total.cost, 0.04);
  assert.equal(total.models[0].model, 'claude-sonnet-5-5');

  const u = (await srv.app.inject({ url: `/api/llm/usage?from=${now - 60000}&to=${now}` })).json();
  assert.deepEqual([u.total.calls, u.total.failed, u.total.rateLimited], [3, 1, 1]);

  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/llm/prices', payload: { 'x': { input: -1, output: 1 } } })).statusCode, 400);
  await srv.app.inject({ method: 'PUT', url: '/api/llm/prices', payload: { 'Mystery-1': { input: 1000, output: 1000 } } });
  assert.equal((await srv.app.inject({ url: '/api/llm/prices' })).json().overrides['mystery-1'].input, 1000);
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.23.0' }, service: { id: 'bot', version: '1.0.0', instance: 'h:1' },
    traces: [], errors: [], logs: [], runtime: [], metrics: [], llm: [{ ...rec('8'.repeat(16), 'mystery-1', 1000, 0), traceId: null }] } });
  close(srv.db.get<Json>("SELECT cost FROM llm_calls WHERE span_id = ?", '8'.repeat(16))!.cost, 1, 'priced by the override from then on');

  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
  const mcp = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'llm_usage', arguments: { by: 'operation', calls: 'failed' } } } });
  const m = JSON.parse(mcp.json().result.content[0].text);
  assert.deepEqual(m.rows.map((x: Json) => x.key).sort(), ['POST /chat', 'job nightly']);
  assert.equal(m.calls[0].error, 'rate_limit_error');
  await srv.app.close();
});

test('OpenTelemetry gen_ai spans become llm spans, priced, and their usage is kept', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const ns = BigInt(Date.now() - 3000) * 1_000_000n;
  const kv = (key: string, v: unknown) => ({ key, value: typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : Array.isArray(v) ? { arrayValue: { values: v.map((x) => ({ stringValue: x })) } } : { stringValue: v } });
  const body = { resourceSpans: [{ resource: { attributes: [kv('service.name', 'py-agent')] }, scopeSpans: [{ spans: [
    { traceId: 'ab'.repeat(16), spanId: '01'.repeat(8), name: 'POST /ask', kind: 2, startTimeUnixNano: String(ns), endTimeUnixNano: String(ns + 2_000_000_000n), attributes: [kv('http.request.method', 'POST'), kv('http.route', '/ask'), kv('http.response.status_code', 200)] },
    { traceId: 'ab'.repeat(16), spanId: '02'.repeat(8), parentSpanId: '01'.repeat(8), name: 'chat gpt-5.5', kind: 3, startTimeUnixNano: String(ns + 100_000_000n), endTimeUnixNano: String(ns + 1_600_000_000n), attributes: [
      kv('gen_ai.operation.name', 'chat'), kv('gen_ai.provider.name', 'openai'), kv('gen_ai.request.model', 'gpt-5.5'), kv('gen_ai.request.temperature', 0.2),
      kv('gen_ai.usage.input_tokens', 1200), kv('gen_ai.usage.output_tokens', 300), kv('gen_ai.response.finish_reasons', ['stop']),
      kv('gen_ai.input.messages', JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'What is up?' }] }])),
      kv('gen_ai.output.messages', JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'All good.' }, { type: 'tool_call', name: 'lookup', arguments: { q: 'x' } }] }])),
    ] },
  ] }] }] };
  const r = await srv.app.inject({ method: 'POST', url: '/v1/traces', payload: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-obzerver-key': 'k' } });
  assert.equal(r.statusCode, 200, r.body);
  await new Promise((res) => setTimeout(res, GRACE_MS + 700));
  const t = srv.db.get<{ data: string }>("SELECT data FROM traces WHERE name = 'POST /ask'")!;
  const s = (JSON.parse(t.data).spans as Json[]).find((x) => x.kind === 'llm')!;
  assert.ok(s, 'an llm span');
  assert.deepEqual([s.attrs.provider, s.attrs.model, s.attrs.inputTokens, s.attrs.outputTokens, s.attrs.finishReason, s.attrs.toolCalls], ['openai', 'gpt-5.5', 1200, 300, 'stop', 1]);
  assert.deepEqual(s.attrs.messages, [{ role: 'user', content: 'What is up?' }]);
  assert.equal(s.attrs.output.content, 'All good.');
  assert.equal(s.attrs.settings.temperature, 0.2);
  assert.ok(typeof s.attrs.cost === 'number' && s.attrs.cost > 0, 'priced');
  const row = srv.db.get<Json>('SELECT service, model, input_tokens, operation, cost FROM llm_calls')!;
  assert.deepEqual([row.service, row.model, row.input_tokens, row.operation], ['py-agent', 'gpt-5.5', 1200, 'POST /ask']);
  close(row.cost, s.attrs.cost);
  await srv.app.close();
});

test('the LLM calls page: overview with the window before, calls filtered and sorted, environments, unpriced models', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const now = Date.now();
  const rec = (ago: number, model: string, i: number, o: number, extra: Json = {}) => ({ ts: now - ago, durationMs: 1000 + i / 10, traceId: null, spanId: null, operation: 'POST /chat', provider: 'openai', api: 'chat',
    model, stream: true, inputTokens: i, outputTokens: o, ttftMs: 300, toolCalls: 0, ...extra });
  const send = (env: string, llm: Json[]) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.23.1' }, service: { id: 'bot', version: '1.0.0', instance: 'h:1', environment: env }, traces: [], errors: [], logs: [], runtime: [], metrics: [], llm } });
  await send('production', [rec(60_000, 'gpt-5.5', 1_000_000, 0), rec(120_000, 'gpt-5.4-mini', 1000, 100, { ttftMs: 900 }), rec(180_000, 'home-llama', 500, 50, { error: 'boom', status: 500 }),
    rec(3_700_000, 'gpt-5.5', 100_000, 0)]); // the hour before
  await send('staging', [rec(30_000, 'gpt-5.4-mini', 10, 10)]);
  const ov = (await srv.app.inject({ url: '/api/llm/overview?range=3600000' })).json();
  assert.deepEqual([ov.total.calls, ov.total.failed, ov.total.unpriced, ov.previous.calls], [4, 1, 1, 1]);
  assert.ok(ov.total.cost > ov.previous.cost);
  assert.equal(ov.models[0], 'gpt-5.5', 'the most expensive model first in the chart');
  assert.equal(ov.points.reduce((a: number, p: Json) => a + p.calls, 0), 4);
  const prod = (await srv.app.inject({ url: '/api/llm/overview?range=3600000&env=production' })).json();
  assert.equal(prod.total.calls, 3, 'one environment');
  const calls = (s: string) => srv.app.inject({ url: `/api/llm/calls?range=3600000${s}` }).then((r) => r.json() as Json[]);
  assert.deepEqual((await calls('&sort=failed')).map((c) => c.model), ['home-llama']);
  assert.equal((await calls('&sort=cost'))[0].model, 'gpt-5.5');
  assert.equal((await calls('&sort=slow'))[0].model, 'gpt-5.5');
  assert.deepEqual((await calls('&model=gpt-5.4-mini')).map((c) => c.env).sort(), ['production', 'staging']);
  assert.equal((await calls('')).at(-1)!.model, 'home-llama', 'newest first');
  const models = (await srv.app.inject({ url: '/api/llm/usage?range=3600000&by=model' })).json();
  assert.equal(models.rows.find((r: Json) => r.key === 'gpt-5.4-mini').pricedAs, 'gpt-5.4-mini');
  assert.deepEqual((await srv.app.inject({ url: '/api/llm/prices' })).json().unpriced, [{ model: 'home-llama', calls: 1 }]);
  await srv.app.close();
});

test('0.23.2: who spends (tenant, user, route), the tenant picker, budgets and their emails, conversations kept or not, leaks to LLMs', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0, llmBudgetCheckMs: 0 } as never);
  const now = Date.now();
  const send = (payload: Json) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.23.2' }, service: { id: 'bot', version: '1.0.0', instance: 'h:1' }, traces: [], errors: [], logs: [], runtime: [], metrics: [], ...payload } });
  const rec = (ago: number, model: string, i: number, extra: Json = {}) => ({ ts: now - ago, durationMs: 800, traceId: null, spanId: null, operation: 'POST /chat', provider: 'openai', api: 'chat',
    model, stream: false, inputTokens: i, outputTokens: 0, toolCalls: 0, ...extra });
  // The user and tenant come with the record, or from the request it ran in (set after the call).
  const tid = 'a1'.repeat(16);
  const span = (id: string, error?: string) => ({ id, parentId: 'r'.repeat(16), name: 'chat gpt-5.5', kind: 'llm', start: 1, duration: 800, self: 800, ...(error ? { error } : {}),
    attrs: { provider: 'openai', model: 'gpt-5.5', inputTokens: 1000, outputTokens: 10, messages: [{ role: 'user', content: 'hi' }], output: { role: 'assistant', content: 'hello' } } });
  const trace = (spans: Json[], tenantId = 'globex') => ({ traceId: tid, spanId: 'r'.repeat(16), parentSpanId: null, kind: 'http', name: 'POST /chat', method: 'POST', route: '/chat', path: '/chat', status: 200,
    ts: now - 2000, duration: 900, userId: 'bob', tenantId, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true,
    spans: [{ id: 'r'.repeat(16), parentId: null, name: 'POST /chat', kind: 'request', start: 0, duration: 900, self: 100 }, ...spans] });
  await srv.app.inject({ method: 'PUT', url: '/api/llm/content', payload: { keep: 'failed' } });
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/llm/content', payload: { keep: 'some' } })).statusCode, 400);
  await send({ traces: [trace([span('s1'.repeat(8)), span('s2'.repeat(8), 'HTTP 500')])], llm: [
    rec(2000, 'gpt-5.5', 1000, { traceId: tid, spanId: 's1'.repeat(8) }), rec(2000, 'gpt-5.5', 1000, { traceId: tid, spanId: 's2'.repeat(8), error: 'HTTP 500', status: 500 }),
    rec(60_000, 'gpt-5.5', 2_000_000, { userId: 'ann', tenantId: 'acme' }), rec(70_000, 'gpt-5.5', 500_000, { userId: 'cid', tenantId: 'acme', operation: 'job nightly' }),
    rec(80_000, 'gpt-5.5', 100_000)],
    secrets: [{ ts: now, source: 'llm-prompt', rule: 'password', logger: 'gpt-5.5', level: null, operation: 'POST /chat', traceId: tid, sample: 'my password: [REDACTED]', count: 1 }] });
  const rows = srv.db.all<Json>('SELECT user_id, tenant_id FROM llm_calls WHERE trace_id = ?', tid);
  assert.deepEqual(rows.map((r) => [r.user_id, r.tenant_id]), [['bob', 'globex'], ['bob', 'globex']], 'taken from the request');
  const spans = JSON.parse(srv.db.get<{ data: string }>('SELECT data FROM traces WHERE trace_id = ?', tid)!.data).spans as Json[];
  const [ok, failed] = spans.filter((x) => x.kind === 'llm');
  assert.equal(ok.attrs.messages, undefined, 'a successful call\'s conversation is not kept');
  assert.equal(ok.attrs.contentDropped, 'failed');
  assert.equal(failed.attrs.messages[0].content, 'hi', 'a failed one\'s is');

  const spend = (q: string) => srv.app.inject({ url: `/api/llm/spend?range=3600000${q}` }).then((r) => r.json());
  const t = await spend('&by=tenant');
  assert.deepEqual(t.rows.map((r: Json) => r.key), ['acme', '(no tenant)', 'globex']);
  assert.equal(t.rows[0].topModel, 'gpt-5.5');
  assert.ok(Math.abs(t.attributed - (t.total - t.rows[1].cost)) < 1e-9);
  assert.deepEqual((await spend('&by=user')).rows.slice(0, 2).map((r: Json) => r.key), ['ann', 'cid']);
  assert.deepEqual((await spend('&by=operation')).rows.map((r: Json) => r.key).sort(), ['POST /chat', 'job nightly']);
  // The dashboard's tenant picker narrows every LLM view.
  assert.equal((await srv.app.inject({ url: '/api/llm/overview?range=3600000&tenant=acme' })).json().total.calls, 2);
  assert.deepEqual((await srv.app.inject({ url: '/api/llm/calls?range=3600000&user=bob' })).json().map((c: Json) => c.tenantId), ['globex', 'globex']);

  // Budgets: checked, emailed once (logged here, no mail set up), and shown.
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/llm/budget', payload: { monthly: -5 } })).statusCode, 400);
  const r = (await srv.app.inject({ method: 'PUT', url: '/api/llm/budget', payload: { monthly: 5, perTenant: 4, perUser: null, thresholds: [50, 100] } })).json();
  assert.equal(r.budget.monthly, 5);
  const { checkBudget, budgetReport } = await import('../dist/llm.js');
  const n1 = checkBudget(srv.db, 'default');
  assert.deepEqual(n1.map((x: Json) => x.subject), ["Obzerver: 100% of this month's LLM budget used", 'Obzerver: tenant acme is over the LLM budget']);
  assert.deepEqual(checkBudget(srv.db, 'default'), [], 'each told once a month');
  const rep = budgetReport(srv.db);
  assert.deepEqual([rep.overTenants, rep.tenants[0].key, rep.notified.map((x: Json) => x.pct)], [1, 'acme', [50, 100]]);
  assert.ok(rep.pct! > 100 && rep.days.length >= 28);

  // Leaks to an LLM: reported by the SDK, and found by the server in conversations it gets unmasked (OpenTelemetry).
  const groups = srv.db.all<Json>('SELECT source, rule, logger, detected_by FROM secret_groups ORDER BY source');
  assert.deepEqual(groups.map((g) => [g.source, g.rule, g.logger, g.detected_by]), [['llm-prompt', 'password', 'gpt-5.5', 'sdk']]);
  const { describeLeak } = await import('../dist/secrets.js');
  assert.equal(describeLeak({ rule: 'password', source: 'llm-prompt', service: 'bot', operation: 'POST /chat', logger: 'gpt-5.5' }), 'Password sent to gpt-5.5 from bot (at POST /chat)');
  await srv.app.inject({ method: 'PUT', url: '/api/llm/content', payload: { keep: 'all' } });
  await send({ traces: [{ ...trace([{ ...span('s3'.repeat(8)), attrs: { ...span('').attrs, messages: [{ role: 'user', content: 'use key AKIAABCDEFGHIJKLMNOP' }] } }]), traceId: 'b2'.repeat(16) }] });
  const g2 = srv.db.get<Json>("SELECT source, rule, detected_by FROM secret_groups WHERE rule = 'aws_key'")!;
  assert.deepEqual([g2.source, g2.detected_by], ['llm-prompt', 'server']);
  const kept = JSON.parse(srv.db.get<{ data: string }>('SELECT data FROM traces WHERE trace_id = ?', 'b2'.repeat(16))!.data).spans.find((x: Json) => x.kind === 'llm');
  assert.doesNotMatch(kept.attrs.messages[0].content, /AKIA/);
  await srv.app.close();
});

test('0.23.3: LLM alerts (cost spike, failures, 429s, first token), LLM SLOs, and features shown once used', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
  const now = Date.now();
  const meta = async () => (await srv.app.inject({ url: '/api/meta' })).json();
  assert.deepEqual((await meta()).uses, { llm: false, sqlserver: false }, 'nothing used yet: hidden');
  assert.ok(!(await srv.app.inject({ url: '/api/simple/alerts' })).json().presets.some((p: Json) => p.id === 'llm_cost'), 'no LLM preset before LLM calls');

  // Twelve quiet hours, then an expensive one; 429s, failures and slow first tokens in the last 10 minutes.
  const llm: Json[] = [];
  const call = (ts: number, extra: Json = {}) => llm.push({ ts, durationMs: 900, traceId: null, spanId: null, operation: 'POST /chat', provider: 'anthropic', api: 'chat', model: 'claude-sonnet-5-5',
    stream: true, inputTokens: 1000, outputTokens: 100, toolCalls: 0, ttftMs: 400, status: 200, error: null, ...extra });
  for (let h = 1; h <= 12; h++) for (let i = 0; i < 20; i++) call(now - h * 3600e3 - i * 60e3);
  for (let i = 0; i < 40; i++) call(now - 5 * 60e3 - i * 1000, { inputTokens: 200_000, ttftMs: 3000 });
  for (let i = 0; i < 10; i++) call(now - 4 * 60e3 - i * 1000, { status: 429, error: '429 rate_limit_error', inputTokens: null, outputTokens: null, ttftMs: null });
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.23.3' }, service: { id: 'bot', version: '1.0.0', instance: 'h:1' }, traces: [], errors: [], logs: [], runtime: [], metrics: [], llm } });
  assert.deepEqual((await meta()).uses, { llm: true, sqlserver: false }, 'shown once used');
  assert.ok((await srv.app.inject({ url: '/api/simple/alerts' })).json().presets.some((p: Json) => p.id === 'llm_cost'));

  const rule = async (name: string, type: string, params: Json) => (await srv.app.inject({ method: 'POST', url: '/api/alerts', payload: { name, type, params, channels: [{ type: 'inapp' }] } })).json() as Json;
  await rule('cost spike', 'llm_cost', { mode: 'anomaly', windowMin: 60, threshold: 1 });
  await rule('cost over $100', 'llm_cost', { mode: 'threshold', threshold: 100, windowMin: 60 });
  await rule('failures', 'llm_error_rate', { threshold: 10, windowMin: 10, minRequests: 20 });
  await rule('429s', 'llm_rate_limited', { threshold: 10, windowMin: 10, minRequests: 20 });
  await rule('first token', 'llm_ttft', { threshold: 2000, windowMin: 10, minRequests: 10 });
  await rule('other model', 'llm_error_rate', { threshold: 10, windowMin: 10, minRequests: 1, model: 'gpt-5.5' });
  await srv.alerts.evaluate(now);
  const rules = (await srv.app.inject({ url: '/api/alerts' })).json().rules as Json[];
  assert.deepEqual(rules.filter((r) => r.state === 'firing').map((r) => r.name).sort(), ['429s', 'cost spike', 'failures', 'first token']);
  const ev = (await srv.app.inject({ url: '/api/alerts/events' })).json() as Json[];
  assert.match(ev.find((e) => e.message.startsWith('LLM cost'))!.message, /^LLM cost is \$[\d,.]+ in the last 60 minutes/);

  // An SLO on LLM calls: 99% succeed and start answering within 2 s.
  const slo = (await srv.app.inject({ method: 'POST', url: '/api/slos', payload: { name: 'Assistant answers', kind: 'llm', model: 'claude-sonnet-5-5', target: 99, latencyMs: 2000, windowDays: 1 } })).json();
  const st = (await srv.app.inject({ url: `/api/slos/${slo.id}` })).json();
  const s = st.status ?? st;
  assert.equal(s.slo.kind, 'llm');
  assert.equal(s.slo.model, 'claude-sonnet-5-5');
  assert.deepEqual([s.total, s.bad], [290, 50], '40 slow first tokens and 10 rate-limited calls');
  assert.equal(s.state, 'exhausted');
  const other = (await srv.app.inject({ method: 'POST', url: '/api/slos', payload: { name: 'gpt', kind: 'llm', model: 'gpt-5.5', target: 99, windowDays: 1 } })).json();
  assert.equal(((await srv.app.inject({ url: `/api/slos/${other.id}` })).json().status ?? {}).state ?? (await srv.app.inject({ url: `/api/slos/${other.id}` })).json().state, 'no_data');
  await srv.app.close();
});

test('0.24.1: real costs: bills from Anthropic and OpenAI, billed against estimated, budgets and spend scaled to the bill', async () => {
  const http = await import('node:http');
  const DAY = 86400e3;
  const now = Date.now();
  const day = (n: number) => new Date(Math.floor(now / DAY) * DAY - n * DAY).toISOString().slice(0, 10);
  const seen: Json = { anthropicAuth: [] as string[], anthropicBeta: null, pages: 0, openaiAuth: null };
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const json = (code: number, body: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/v1/organizations/analytics/cost') {
      // The bearer form is turned down here, so the x-api-key form must follow.
      if (req.headers.authorization) { seen.anthropicAuth.push('bearer'); return json(401, { error: { message: 'invalid x-api-key' } }); }
      seen.anthropicAuth.push(req.headers['x-api-key']); seen.anthropicBeta = req.headers['anthropic-beta']; seen.pages++;
      const row = (d: string, model: string, cost_type: string, cents: number) => ({ starting_at: `${d}T00:00:00Z`, ending_at: `${d}T00:00:00Z`, cost: { amount: cents.toFixed(6), list_amount: cents.toFixed(6), currency: 'USD', requests: 3 }, group: { model, cost_type, service_tier: 'standard' } });
      // Like the real API: only the buckets in [starting_at, ending_at), here in two pages.
      const a = Date.parse(u.searchParams.get('starting_at')!), b = Date.parse(u.searchParams.get('ending_at')!);
      const inRange = (rows: Json[]) => rows.filter((r) => { const t = Date.parse(r.starting_at); return t >= a && t < b; });
      if (!u.searchParams.get('page')) return json(200, { data: inRange([row(day(3), 'claude-sonnet-5-5', 'tokens', 500)]), has_more: true, next_page: 'p2', data_refreshed_at: new Date(now).toISOString() });
      return json(200, { data: inRange([row(day(2), 'claude-sonnet-5-5', 'tokens', 300), row(day(2), 'claude-sonnet-5-5', 'web_search', 100), row(day(2), 'claude-opus-5-5', 'tokens', 250)]), has_more: false, next_page: null, data_refreshed_at: new Date(now).toISOString() });
    }
    if (u.pathname === '/v1/organization/costs') {
      seen.openaiAuth = req.headers.authorization;
      return json(200, { object: 'page', has_more: false, next_page: null, data: [{ object: 'bucket', start_time: Math.floor(Date.parse(`${day(2)}T00:00:00Z`) / 1000), end_time: 0, results: [
        { object: 'organization.costs.result', amount: { value: 1.5, currency: 'usd' }, line_item: 'gpt-5.5, input' },
        { object: 'organization.costs.result', amount: { value: 0.5, currency: 'usd' }, line_item: 'gpt-5.5, output' },
      ] }] });
    }
    json(404, {});
  }).listen(0);
  await new Promise((r) => fake.once('listening', r));
  const base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0, llmBillingUrls: { anthropic: base, openai: base } } as never);
  // What the apps reported: $4 of Sonnet three days ago (billed $5), $2 two days ago (billed $3 + $1 of web search),
  // and $1 of GPT-5.5 two days ago (billed $2). No Opus call at all: billed, but not seen.
  const at = (n: number) => Date.parse(`${day(n)}T12:00:00Z`);
  const call = (ts: number, provider: string, model: string, cost: number, tenantId: string) => ({ ts, durationMs: 500, traceId: null, spanId: null, operation: 'POST /chat', provider, api: 'chat', model, stream: false,
    // tokens chosen to land on the cost: Sonnet $2/M input, GPT-5.5 $5/M input (built-in prices)
    inputTokens: Math.round(cost / (provider === 'anthropic' ? 2 : 5) * 1e6), outputTokens: 0, toolCalls: 0, tenantId, userId: null });
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.24.1' }, service: { id: 'bot', version: '1', instance: 'h:1' }, traces: [], errors: [], logs: [], runtime: [], metrics: [],
    llm: [call(at(3), 'anthropic', 'claude-sonnet-5-5-20261001', 4, 'acme'), call(at(2), 'anthropic', 'claude-sonnet-5-5', 1, 'acme'), call(at(2), 'anthropic', 'claude-sonnet-5-5', 1, 'globex'), call(at(2), 'openai', 'gpt-5.5', 1, 'globex')] } });
  const est = srv.db.get<{ c: number }>('SELECT SUM(cost) c FROM llm_calls')!.c;
  close(est, 7, 'estimated $7');

  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/llm/billing/anthropic', payload: { key: 'not-a-key' } })).statusCode, 400);
  const st = (await srv.app.inject({ method: 'PUT', url: '/api/llm/billing/anthropic', payload: { key: 'sk-ant-admin01-' + 'a'.repeat(40) } })).json();
  assert.equal(st.anthropic.connected, true);
  assert.equal(st.anthropic.error, null);
  assert.doesNotMatch(JSON.stringify(st), /a{20}/, 'the key never comes back');
  assert.deepEqual([seen.anthropicAuth[0], seen.anthropicAuth[1], seen.anthropicBeta, seen.pages], ['bearer', 'sk-ant-admin01-' + 'a'.repeat(40), 'analytics-usage-cost-2026-08-24', 4], 'x-api-key after a refused bearer; two pages for each of the two 31-day windows (35 days)');
  await srv.app.inject({ method: 'PUT', url: '/api/llm/billing/openai', payload: { key: 'sk-admin-' + 'b'.repeat(40), scope: ['proj_1'] } });
  assert.equal(seen.openaiAuth, 'Bearer sk-admin-' + 'b'.repeat(40));

  const r = (await srv.app.inject({ url: `/api/llm/reconcile?from=${now - 7 * DAY}&to=${now}` })).json();
  // Billed: Sonnet 5 + 3, web search 1, Opus 2.5, GPT 2 = $13.50 against $7 estimated.
  close(r.totals.billed, 13.5); close(r.totals.estimated, 7);
  const row = (m: string) => r.rows.find((x: Json) => x.model === m);
  close(row('claude-sonnet-5-5').billed, 8); close(row('claude-sonnet-5-5').estimated, 6);
  assert.equal(row('claude-opus-5-5').note, 'not_seen');
  assert.deepEqual(r.other.map((o: Json) => [o.kind, o.amount]), [['web_search', 1]]);
  close(row('gpt-5.5').billed, 2);

  // Spend and budgets: each call scaled by its day and model; web search spread over that day's Anthropic calls.
  // acme: $4 × 5/4 = 5, plus $1 × (3/2 + 1/2) = 2 → 7. globex: $1 × 2 + $1 × 2 (GPT) = 4. Not-seen Opus counts for no one.
  const sp = (await srv.app.inject({ url: `/api/llm/spend?from=${now - 7 * DAY}&to=${now}&by=tenant` })).json();
  assert.equal(sp.billed, true);
  close(sp.rows.find((x: Json) => x.key === 'acme').cost, 7); close(sp.rows.find((x: Json) => x.key === 'globex').cost, 4);
  // The page's cost card and chart follow the bill too.
  const ovb = (await srv.app.inject({ url: `/api/llm/overview?from=${now - 7 * DAY}&to=${now}` })).json();
  assert.equal(ovb.billed, true);
  close(ovb.total.cost, sp.total);
  close(ovb.points.reduce((a: number, x: Json) => a + x.cost, 0), sp.total);
  const { budgetReport } = await import('../dist/llm.js');
  const b = budgetReport(srv.db);
  assert.equal(b.billed, true);
  // The month so far: whichever of those days fall in this month.
  const inMonth = [3, 2].filter((n) => day(n).slice(0, 7) === new Date(now).toISOString().slice(0, 7));
  close(b.cost, (inMonth.includes(3) ? 5 : 0) + (inMonth.includes(2) ? 6 : 0));

  // Disconnecting forgets the bills: estimates again.
  await srv.app.inject({ method: 'DELETE', url: '/api/llm/billing/anthropic' });
  await srv.app.inject({ method: 'DELETE', url: '/api/llm/billing/openai' });
  assert.equal((await srv.app.inject({ url: `/api/llm/spend?from=${now - 7 * DAY}&to=${now}&by=tenant` })).json().billed, false);
  await srv.app.close(); fake.close();
});

test('0.24.1: one-hour cache writes cost twice the input price; the rest of the writes, the five-minute price', () => {
  const p = priceOf('claude-sonnet-5-5')!.price;
  // 1M input: 600k plain, 400k written, of which 100k for an hour. $2 input, $2.5 five-minute writes, $4 hour writes.
  close(costOf(p, { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 400_000, cacheWrite1hTokens: 100_000 }), 0.6 * 2 + 0.3 * 2.5 + 0.1 * 4);
});
