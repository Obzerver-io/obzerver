// 0.25.4: redaction in the collector, before storage. OpenTelemetry data (no Obzerver SDK) gets the defaults: secrets
// masked, personal data out, emails/phones/IPs as the same pseudonyms the SDK makes. The project's own rules (Settings)
// apply to everything, SDK data too. Searching by a real email finds its pseudonyms. Nothing sensitive is stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from '../dist/server.js';
import { GRACE_MS } from '../dist/otlp.js';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { context, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

type Json = Record<string, any>;
const require = createRequire(import.meta.url);
const { pseudonymSecret, pseudonymToken } = require('@obzerver/node/pseudonym') as typeof import('@obzerver/node/pseudonym');
const KEY = 'obz_collector_redaction';
const EMAIL = 'dana.levi@example.com';

function pythonRequest() {
  const mem = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': 'billing-py', 'telemetry.sdk.language': 'python' }), spanProcessors: [new SimpleSpanProcessor(mem)] });
  const tracer = provider.getTracer('opentelemetry.instrumentation.fastapi');
  const t = Date.now() - 2000;
  const root = tracer.startSpan('GET /customers/{email}', { kind: SpanKind.SERVER, startTime: t, attributes: { 'http.request.method': 'GET', 'url.path': `/customers/${EMAIL}`, 'http.response.status_code': 500 } });
  const ctx = trace.setSpan(context.active(), root);
  tracer.startSpan('GET', { kind: SpanKind.CLIENT, startTime: t + 1, attributes: { 'http.request.method': 'GET', 'url.full': `https://crm.example.net/lookup?email=${encodeURIComponent(EMAIL)}&token=sk_live_${'a'.repeat(24)}`, 'http.response.status_code': 200 } }, ctx).end(t + 5);
  root.recordException({ name: 'ValueError', message: `card declined for ${EMAIL}, call +972 54-123-4567` }, t + 8);
  root.setStatus({ code: SpanStatusCode.ERROR, message: `card declined for ${EMAIL}` });
  root.end(t + 10);
  return mem.getFinishedSpans();
}

test('0.25.4: the collector redacts OpenTelemetry data before storing it; search by real email finds it; project rules apply to SDK data too', async () => {
  // The project's own field names and patterns need Plus (0.28.1).
  const srv = await createServer({ dbFile: ':memory:', defaultKey: KEY, alertIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
  const tok = `[EMAIL:${pseudonymToken(pseudonymSecret(KEY), 'email', EMAIL)}]`;
  const post = (url: string, payload: Buffer | string | object, headers: Json = {}) => srv.app.inject({ method: 'POST', url, payload: payload as never, headers: { 'x-obzerver-key': KEY, ...headers } });
  assert.equal((await post('/v1/traces', Buffer.from(ProtobufTraceSerializer.serializeRequest(pythonRequest())!), { 'content-type': 'application/x-protobuf' })).statusCode, 200);
  await new Promise((r) => setTimeout(r, GRACE_MS + 700));

  // Nothing with the email (or the token in the URL) anywhere in the database.
  const dump = srv.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => JSON.stringify(srv.db.all(`SELECT * FROM "${name}"`))).join('\n');
  assert.ok(!dump.includes(EMAIL) && !dump.includes('dana.levi%40example.com'), 'the email is never stored');
  assert.ok(!dump.includes('sk_live_'), 'the secret in the URL is never stored');
  assert.ok(!dump.includes('54-123-4567'), 'the phone number is never stored');
  assert.ok(dump.includes(tok), 'the pseudonym, the same one the SDK makes with this key, is');

  // Search by the real email: it is turned into its pseudonym.
  const found = (await srv.app.inject({ url: `/api/traces?q=${encodeURIComponent(EMAIL.toUpperCase())}&range=3600000` })).json() as Json[];
  assert.equal(found.length, 1, 'found by the email typed in (case does not matter)');
  assert.ok(String(found[0].error_message).includes(tok));
  assert.equal(((await srv.app.inject({ url: `/api/traces?q=someone.else@example.com&range=3600000` })).json() as Json[]).length, 0);

  // The project's own rules: an order-number pattern for logs, a field for traces. Then an SDK batch.
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/redaction', payload: { signals: { logs: { patterns: [{ name: 'bad', pattern: '([' }] } } } })).statusCode, 400, 'a broken pattern is refused');
  const saved = await srv.app.inject({ method: 'PUT', url: '/api/redaction', payload: { signals: { logs: { patterns: [{ name: 'order', pattern: 'ORD-\\d{4}' }] }, traces: { keys: ['x-tenant-secret'] } } } });
  assert.equal(saved.statusCode, 200);
  const now = Date.now();
  const sdk = await post('/v1/ingest', {
    sdk: { name: '@obzerver/node', version: '0.25.4' }, service: { id: 'shop-api', version: '1', instance: 'i', environment: 'production' },
    logs: [{ ts: now, level: 'info', message: 'refund for ORD-1234 queued', logger: null, traceId: null, spanId: null }],
    traces: [{ traceId: 'b'.repeat(32), spanId: 'c'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /refunds', method: 'GET', route: '/refunds', path: '/refunds', status: 200, ts: now, duration: 5, userId: null,
      failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true,
      spans: [{ id: 'd'.repeat(16), parentId: 'c'.repeat(16), name: 'handler', kind: 'handler', start: 0, duration: 4, attrs: { headers: { 'x-tenant-secret': 'tenant-42-key' } } }] }],
    redactions: [{ ts: now, signal: 'logs', kind: 'email', count: 3 }, { ts: now, signal: 'traces', kind: 'secret', count: 1 }],
  }, { 'content-type': 'application/json' });
  assert.equal(sdk.statusCode, 200);
  const logs = (await srv.app.inject({ url: '/api/logs?range=3600000' })).json() as Json;
  const rows = (Array.isArray(logs) ? logs : logs.rows ?? logs.logs) as Json[];
  assert.ok(rows.some((l) => l.message === 'refund for [ORDER] queued'), 'the project pattern, applied at the collector to SDK data');
  const dump2 = srv.db.all<{ data: string }>("SELECT * FROM spans").map((r) => JSON.stringify(r)).join('');
  assert.ok(!JSON.stringify(srv.db.all('SELECT * FROM traces')).includes('tenant-42-key') && !dump2.includes('tenant-42-key'), 'the project field, masked');

  // What was taken out: by the SDK (reported) and by the collector, per signal and kind.
  const summary = ((await srv.app.inject({ url: '/api/redaction' })).json() as Json).summary as Json[];
  const of = (signal: string, kind: string) => summary.find((r) => r.signal === signal && r.kind === kind) ?? { sdk: 0, collector: 0 };
  assert.equal(of('logs', 'email').sdk, 3);
  assert.ok(of('traces', 'email').collector >= 2, JSON.stringify(summary));
  assert.equal(of('logs', 'order').collector, 1);
  await srv.app.close();
});

test('0.28.1: without Plus, the built-in rules apply and no field or pattern of your own can be added; removing one can', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: KEY, alertIntervalMs: 1e9, port: 0 });
  const put = (body: unknown) => srv.app.inject({ method: 'PUT', url: '/api/redaction', payload: body as never });
  const add = await put({ signals: { logs: { keys: ['national_id'], patterns: [] } } });
  assert.equal(add.statusCode, 402);
  assert.match(add.json().error, /part of Obzerver Plus/);
  assert.equal((await put({ signals: { logs: { pii: false, keys: [], patterns: [] } } })).statusCode, 200, 'personal data on or off stays free');
  // Rules saved while licensed keep applying, and can be taken away.
  const { setSetting } = await import('../dist/db.js');
  setSetting(srv.db, 'redaction_rules', JSON.stringify({ signals: { logs: { pii: true, keys: ['national_id'], patterns: [{ name: 'acct', pattern: 'ACCT-\\d+' }] } } }));
  assert.equal((await put({ signals: { logs: { pii: true, keys: [], patterns: [{ name: 'acct', pattern: 'ACCT-\\d+' }] } } })).statusCode, 200);
  await srv.app.close();
});
