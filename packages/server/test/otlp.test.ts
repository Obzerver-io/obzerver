// OpenTelemetry in: apps instrumented with the official SDKs (any language) report over OTLP/HTTP, and show up
// like apps with the Obzerver SDK: requests with their queries and outbound calls, errors, the app's version,
// environment and framework.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { OtlpConverter, GRACE_MS, decodeJson, decodeProtobuf, framesOf, frameworksOf } from '../dist/otlp.js';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { JsonTraceSerializer, ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { context, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { JsonLogsSerializer, ProtobufLogsSerializer, JsonMetricsSerializer, ProtobufMetricsSerializer } from '@opentelemetry/otlp-transformer';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { decodeLogsProtobuf, decodeLogsJson, logsToPayloads, decodeMetricsProtobuf, decodeMetricsJson, metricsToPayloads, CumulativeState, levelOf } from '../dist/otlp-signals.js';
import { sqlShape, sqlName, mssqlErrorText } from '../dist/sqlshape.js';
import * as Q from '../dist/queries.js';

type Json = Record<string, any>;
const here = path.dirname(new URL(import.meta.url).pathname);

/** Spans made with the real SDK, kept in memory. */
function makeSpans(build: (tracer: ReturnType<BasicTracerProvider['getTracer']>) => void) {
  const mem = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'checkout', 'service.version': '1.2.3', 'deployment.environment.name': 'staging', 'telemetry.sdk.language': 'python', 'telemetry.sdk.version': '1.30.0', 'process.runtime.name': 'cpython', 'process.runtime.version': '3.12.4' }),
    spanProcessors: [new SimpleSpanProcessor(mem)],
  });
  build(provider.getTracer('opentelemetry.instrumentation.fastapi'));
  return mem.getFinishedSpans();
}

/** A FastAPI-like request: server span, a query, an outbound call, and an exception from Python. */
function checkoutRequest(failed: boolean) {
  return makeSpans((tracer) => {
    const t = Date.now() - 2000;
    const root = tracer.startSpan('POST /orders/{order_id}', { kind: SpanKind.SERVER, startTime: t, attributes: { 'http.request.method': 'POST', 'http.route': '/orders/{order_id}', 'url.path': '/orders/42', 'enduser.id': 'u-7' } });
    const ctx = trace.setSpan(context.active(), root);
    const q = tracer.startSpan('SELECT orders', { kind: SpanKind.CLIENT, startTime: t + 2, attributes: { 'db.system': 'postgresql', 'db.statement': 'SELECT * FROM orders WHERE id = %s', 'tenant.id': 'org_7' } }, ctx);
    q.end(t + 12);
    tracer.startSpan('POST /orders/{order_id} http send', { kind: SpanKind.INTERNAL, startTime: t + 56, attributes: { 'asgi.event.type': 'http.response.start' } }, ctx).end(t + 56.1);
    const h = tracer.startSpan('POST', { kind: SpanKind.CLIENT, startTime: t + 15, attributes: { 'http.request.method': 'POST', 'url.full': 'https://api.stripe.com/v1/charges', 'http.response.status_code': 200 } }, ctx);
    h.end(t + 55);
    if (failed) {
      root.recordException({ name: 'KeyError', message: "'total'", stack: 'Traceback (most recent call last):\n  File "/app/main.py", line 40, in create_order\n    return charge(order)\n  File "/app/billing.py", line 12, in charge\n    amount = order["total"]\nKeyError: \'total\'' }, t + 58);
      root.setStatus({ code: SpanStatusCode.ERROR, message: "KeyError: 'total'" });
    }
    root.setAttribute('http.response.status_code', failed ? 500 : 201);
    root.end(t + 60);
  });
}

test('protobuf and JSON exports decode to the same spans', () => {
  const spans = checkoutRequest(true);
  const fromProto = decodeProtobuf(ProtobufTraceSerializer.serializeRequest(spans)!);
  const fromJson = decodeJson(JSON.parse(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans)!)));
  assert.deepEqual(fromProto, fromJson);
  const [res] = fromProto;
  assert.equal(res.attrs['service.name'], 'checkout');
  assert.equal(res.spans.length, 4);
  const root = res.spans.find((s) => s.kind === 2)!;
  assert.equal(root.status, 2);
  assert.equal(root.events[0].name, 'exception');
  assert.equal(root.attrs['http.route'], '/orders/{order_id}');
  assert.ok(Math.abs(root.end - root.start - 60) < 0.01, 'times in ms');
});

test('a request becomes one execution with its query, outbound call and error', () => {
  const conv = new OtlpConverter();
  conv.add(decodeProtobuf(ProtobufTraceSerializer.serializeRequest(checkoutRequest(true))!));
  assert.equal(conv.take().length, 0, 'the request waits a moment for late spans');
  const [p] = conv.take(Date.now() + GRACE_MS + 1);
  assert.deepEqual(p.service, { id: 'checkout', version: '1.2.3', instance: 'otlp', environment: 'staging', node: 'cpython 3.12.4', host: undefined, pid: undefined, frameworks: ['fastapi'] });
  assert.equal(p.sdk!.name, 'opentelemetry-python');
  const [t] = p.traces!;
  assert.equal(t.name, 'POST /orders/{order_id}');
  assert.equal(t.status, 500);
  assert.equal(t.failed, true);
  assert.equal(t.userId, 'u-7');
  assert.equal(t.tenantId, 'org_7', 'tenant.id from the span that had it');
  assert.equal(t.errorClass, 'KeyError');
  assert.deepEqual(t.spans!.map((s) => [s.kind, s.name, s.parentId === null]), [['request', 'POST /orders/{order_id}', true], ['db', 'SELECT orders', false], ['http', 'POST api.stripe.com', false]]);
  assert.ok(Math.abs(t.spans![0].self - (60 - 10 - 40)) < 1e-9, 'own time: minus the query and the call (the left-out plumbing span counts as its own)');
  const [e] = p.errors!;
  assert.deepEqual([e.class, e.handled, e.frames[0].fn, e.frames[0].rel, e.frames[0].inApp], ['KeyError', false, 'charge', 'app/billing.py', true], 'innermost Python frame first');
  assert.deepEqual([e.userId, e.tenantId], ['u-7', 'org_7']);
});

test('a gRPC server span is a gRPC request; MongoDB and gRPC client spans are a query and an outbound call', () => {
  const spans = makeSpans((tracer) => {
    const t = Date.now() - 2000;
    const root = tracer.startSpan('inventory.InventoryService/ReserveStock', { kind: SpanKind.SERVER, startTime: t, attributes: { 'rpc.system': 'grpc', 'rpc.service': 'inventory.InventoryService', 'rpc.method': 'ReserveStock', 'rpc.grpc.status_code': 9 } });
    const ctx = trace.setSpan(context.active(), root);
    tracer.startSpan('mongodb.findAndModify', { kind: SpanKind.CLIENT, startTime: t + 1, attributes: { 'db.system': 'mongodb', 'db.operation': 'findAndModify', 'db.mongodb.collection': 'stock', 'db.statement': '{"sku":"?","available":{"$gte":"?"}}' } }, ctx).end(t + 4);
    tracer.startSpan('pricing.PriceService/Quote', { kind: SpanKind.CLIENT, startTime: t + 5, attributes: { 'rpc.system': 'grpc', 'rpc.service': 'pricing.PriceService', 'rpc.method': 'Quote', 'rpc.grpc.status_code': 14, 'server.address': 'pricing', 'server.port': 50051 } }, ctx).end(t + 9);
    root.end(t + 10);
  });
  const conv = new OtlpConverter();
  conv.add(decodeJson(JSON.parse(new TextDecoder().decode(JsonTraceSerializer.serializeRequest(spans)!))));
  const [p] = conv.take(Date.now() + GRACE_MS + 1);
  const [t] = p.traces!;
  assert.deepEqual([t.name, t.method, t.route, t.path, t.status, t.failed], ['GRPC inventory.InventoryService/ReserveStock', 'GRPC', '/inventory.InventoryService/ReserveStock', '/inventory.InventoryService/ReserveStock', 400, false],
    'FAILED_PRECONDITION is a rejection');
  assert.deepEqual(t.rpc, { system: 'grpc', service: 'inventory.InventoryService', method: 'ReserveStock', type: 'unary', code: 9 });
  const db = t.spans!.find((x) => x.kind === 'db')!;
  assert.deepEqual([db.name, (db.attrs as Json).system, (db.attrs as Json).table], ['findAndModify stock', 'mongodb', 'stock']);
  const out = t.spans!.find((x) => x.kind === 'http')!;
  assert.deepEqual([out.name, (out.attrs as Json).url, (out.attrs as Json).status, (out.attrs as Json).rpcCode], ['GRPC pricing:50051', '/pricing.PriceService/Quote', 503, 14]);
});

test('spans that arrive before or just after their request are kept with it; strays are dropped', () => {
  const spans = checkoutRequest(false);
  const enc = (list: typeof spans) => decodeProtobuf(ProtobufTraceSerializer.serializeRequest(list)!);
  const query = spans.filter((s) => s.kind === SpanKind.CLIENT && s.name === 'SELECT orders');
  const call = spans.filter((s) => s.kind === SpanKind.CLIENT && s.name === 'POST');
  const root = spans.filter((s) => s.kind === SpanKind.SERVER);
  const conv = new OtlpConverter();
  const t = Date.now();
  conv.add(enc(query), t); // before the request
  conv.add(enc(root), t + 10);
  conv.add(enc(call), t + 500); // just after it
  assert.equal(conv.take(t + 1000).length, 0);
  const [p] = conv.take(t + 10 + GRACE_MS);
  assert.equal(p.traces![0].spans!.length, 3);
  assert.equal(conv.waiting, 0);
  // Too late (after the request was written) or never under a request: dropped after a minute.
  conv.add(enc(call), t + 5000);
  assert.equal(conv.take(t + 30_000).length, 0);
  conv.take(t + 70_000);
  assert.deepEqual([conv.waiting, conv.dropped], [0, 1]);
});

test('stack frames and frameworks in other languages', () => {
  const dotnet = framesOf('System.InvalidOperationException: Sequence contains no elements\n   at System.Linq.ThrowHelper.ThrowNoElementsException()\n   at Shop.Orders.OrderService.Total(Order o) in /src/Shop/Orders/OrderService.cs:line 42');
  assert.deepEqual(dotnet.map((f) => [f.fn, f.inApp, f.line]), [['System.Linq.ThrowHelper.ThrowNoElementsException', false, 0], ['Shop.Orders.OrderService.Total', true, 42]]);
  assert.deepEqual(frameworksOf(['next.js', 'Microsoft.AspNetCore', '@opentelemetry/instrumentation-express', 'opentelemetry.instrumentation.django', 'io.opentelemetry.spring-webmvc-6.0', 'orders-db']).sort(), ['aspnetcore', 'django', 'express', 'nextjs']);
});

test('the endpoints: keys, environments, metrics and logs answered, gzip', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const body = Buffer.from(ProtobufTraceSerializer.serializeRequest(checkoutRequest(false))!);
  const post = (url: string, payload: Buffer | string, headers: Json = {}) => srv.app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/x-protobuf', 'x-obzerver-key': 'k', ...headers } });
  assert.equal((await post('/v1/traces', body, { 'x-obzerver-key': 'nope' })).statusCode, 401);
  const ok = await post('/v1/traces', body);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'application/x-protobuf');
  assert.equal(ok.rawPayload.length, 0, 'an empty ExportTraceServiceResponse');
  const zipped = await post('/v1/traces', (await import('node:zlib')).gzipSync(body), { 'content-encoding': 'gzip' });
  assert.equal(zipped.statusCode, 200);
  await new Promise((r) => setTimeout(r, GRACE_MS + 700));
  const ops = (await srv.app.inject({ url: '/api/operations?kind=http&range=3600000' })).json() as Json[];
  assert.deepEqual(ops.map((o) => [o.name, o.calls]), [['POST /orders/{order_id}', 2]]);
  const json = await post('/v1/traces', '{"resourceSpans":[]}', { 'content-type': 'application/json' });
  assert.deepEqual(json.json(), {});
  const metrics = await post('/v1/metrics', '{}', { 'content-type': 'application/json' });
  assert.deepEqual([metrics.statusCode, metrics.json()], [200, {}], 'metrics are stored now: nothing to warn about');
  assert.equal((await post('/v1/logs', Buffer.alloc(0))).statusCode, 200);
  assert.equal((await post('/v1/traces', Buffer.from([0x0a, 0xff]))).statusCode, 400, 'not OTLP');
  // A key for production only: a staging app's spans are not stored, and the exporter is told why.
  const keyRes = await srv.app.inject({ method: 'POST', url: '/api/keys', payload: { name: 'prod', environment: 'production' } });
  const prodKey = keyRes.json().key as string;
  const refused = await post('/v1/traces', body, { 'x-obzerver-key': prodKey, 'content-type': 'application/x-protobuf' });
  assert.equal(refused.statusCode, 200);
  assert.ok(refused.rawPayload.toString().includes('only accepts the "production" environment'));
  await srv.app.close();
});

test('an Express app with the official OpenTelemetry SDK, over protobuf and JSON', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  await srv.app.listen({ port: 0, host: '127.0.0.1' });
  const obz = `http://127.0.0.1:${(srv.app.server.address() as { port: number }).port}`;
  for (const protocol of ['protobuf', 'json']) {
    const app = spawn(process.execPath, [path.join(here, 'fixtures', 'otel-app.ts')], { env: { ...process.env, OBZ_URL: obz, OBZ_KEY: 'k', OTEL_PROTOCOL: protocol, OTEL_SERVICE_NAME: 'orders-otel', OTEL_RESOURCE_ATTRIBUTES: 'service.version=2.4.0,deployment.environment.name=production' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise<number>((resolve, reject) => {
      app.stdout!.on('data', (d) => { const m = /PORT (\d+)/.exec(String(d)); if (m) resolve(Number(m[1])); });
      app.on('exit', (c) => reject(new Error(`the app exited (${c})`)));
    });
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`http://127.0.0.1:${port}/users/${i}`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/boom`)).status, 500);
    app.kill('SIGTERM');
    await new Promise((r) => app.once('exit', r));
  }
  await new Promise((r) => setTimeout(r, GRACE_MS + 700));
  const get = async (url: string) => (await srv.app.inject({ url })).json() as any;
  const ops = await get('/api/operations?kind=http&range=3600000') as Json[];
  const users = ops.find((o) => o.name === 'GET /users/:id')!;
  assert.equal(users.calls, 6, 'three requests per protocol, named by their route');
  assert.equal(ops.filter((o) => o.name.startsWith('GET /profile/')).length > 0, true, 'the upstream it calls is instrumented too: its own requests');
  assert.equal(ops.find((o) => o.name === 'GET /boom')!.failed, 2);
  const route = await get(`/api/operation?kind=http&name=${encodeURIComponent('GET /users/:id')}&service=orders-otel&range=3600000`);
  const kinds = new Set((route.breakdown as Json[]).map((b) => b.kind)); 
  assert.ok(kinds.has('db') && kinds.has('http'), `the query and the outbound call: ${[...kinds]}`);
  const ex = await get(`/api/executions/${route.executions[0].id}`);
  const dbs = ex.waterfall.spans.filter((s: Json) => s.kind === 'db');
  assert.ok(dbs.some((s: Json) => s.name === 'SELECT users'), JSON.stringify(dbs.map((s: Json) => [s.name, s.attrs, s.statement])));
  const errors = await get('/api/errors?range=3600000') as Json[];
  assert.ok(errors.some((e) => e.class === 'TypeError'), 'the exception, grouped');
  const meta = await get('/api/meta');
  const svc = meta.services.find((s: Json) => s.id === 'orders-otel');
  assert.deepEqual([svc.sdk, svc.frameworks, svc.environment], [svc.sdk, ['express'], 'production']);
  assert.match(svc.sdk, /^opentelemetry-nodejs/);
  await srv.app.close();
});

// ---------------------------------------------------------------- .NET over OpenTelemetry: logs, metrics, SQL Server

const DOTNET = { 'service.name': 'orders-api', 'service.version': '3.1.0', 'service.instance.id': 'orders-api-1', 'deployment.environment.name': 'production', 'telemetry.sdk.language': 'dotnet', 'telemetry.sdk.version': '1.10.0' };

/** Log records as .NET's ILogger sends them: the category as the scope, the message template with its values. */
async function dotnetLogs() {
  const records: any[] = [];
  const collect = { onEmit: (r: any) => records.push(r), forceFlush: async () => {}, shutdown: async () => {} };
  const provider = new LoggerProvider({ resource: resourceFromAttributes(DOTNET), processors: [collect] });
  const tracer = new BasicTracerProvider().getTracer('t');
  const span = tracer.startSpan('GET api/orders/{id}', { kind: SpanKind.SERVER });
  const ctx = trace.setSpan(context.active(), span);
  const log = provider.getLogger('Shop.Controllers.OrdersController');
  log.emit({ severityNumber: 9, severityText: 'Information', body: 'Order {OrderId} placed for {Customer}', attributes: { OrderId: 42, Customer: 'acme', '{OriginalFormat}': 'Order {OrderId} placed for {Customer}' }, context: ctx });
  log.emit({ severityNumber: 17, severityText: 'Error', body: 'Payment failed', attributes: { 'exception.type': 'System.TimeoutException', 'exception.message': 'The operation has timed out.' }, context: ctx });
  provider.getLogger('Microsoft.Hosting.Lifetime').emit({ severityNumber: 13, severityText: 'Warning', body: 'Overriding address(es)' });
  span.end();
  return { records, traceId: span.spanContext().traceId, spanId: span.spanContext().spanId };
}

test('.NET logs: protobuf and JSON decode the same; levels, categories, templates filled, linked to the trace', async () => {
  const { records, traceId, spanId } = await dotnetLogs();
  const fromProto = decodeLogsProtobuf(ProtobufLogsSerializer.serializeRequest(records)!);
  const fromJson = decodeLogsJson(JSON.parse(new TextDecoder().decode(JsonLogsSerializer.serializeRequest(records)!)));
  assert.deepEqual(fromProto, fromJson);
  const [p] = logsToPayloads(fromProto);
  assert.equal(p.service.id, 'orders-api');
  assert.equal(p.sdk!.name, 'opentelemetry-dotnet');
  const [info, err, warn] = p.logs!;
  assert.deepEqual([info.level, info.logger, info.message, info.traceId, info.spanId], ['info', 'Shop.Controllers.OrdersController', 'Order 42 placed for acme', traceId, spanId]);
  assert.deepEqual(info.attrs, { OrderId: 42, Customer: 'acme' }, 'the template itself is not repeated as a field');
  assert.deepEqual([err.level, (err.attrs as Json)['exception.type']], ['error', 'System.TimeoutException']);
  assert.deepEqual([warn.level, warn.logger, warn.traceId], ['warn', 'Microsoft.Hosting.Lifetime', null]);
  assert.deepEqual([levelOf(0, 'Critical'), levelOf(0, 'Debug'), levelOf(24, ''), levelOf(1, '')], ['fatal', 'debug', 'fatal', 'trace']);
});

/** Metrics as .NET 9's System.Runtime meter names them, plus the app's own and ASP.NET Core's request histogram. */
function dotnetMeters() {
  class Reader extends MetricReader { protected async onForceFlush() {} protected async onShutdown() {} }
  const reader = new Reader();
  const provider = new MeterProvider({ resource: resourceFromAttributes(DOTNET), readers: [reader] });
  const rt = provider.getMeter('System.Runtime');
  const state = { user: 1.2, system: 0.3, gc: [4, 1, 0], pause: 0.05, queue: 0, threads: 6 };
  rt.createObservableCounter('dotnet.process.cpu.time', { unit: 's' }).addCallback((o) => { o.observe(state.user, { 'cpu.mode': 'user' }); o.observe(state.system, { 'cpu.mode': 'system' }); });
  rt.createObservableUpDownCounter('dotnet.process.memory.working_set', { unit: 'By' }).addCallback((o) => o.observe(180 * 1048576));
  rt.createObservableUpDownCounter('dotnet.gc.last_collection.heap.size', { unit: 'By' }).addCallback((o) => { o.observe(40 * 1048576, { 'gc.heap.generation': 'gen0' }); o.observe(60 * 1048576, { 'gc.heap.generation': 'gen2' }); });
  rt.createObservableCounter('dotnet.gc.collections', { unit: '{collection}' }).addCallback((o) => state.gc.forEach((n, g) => o.observe(n, { 'gc.heap.generation': `gen${g}` })));
  rt.createObservableCounter('dotnet.gc.pause.time', { unit: 's' }).addCallback((o) => o.observe(state.pause));
  rt.createObservableUpDownCounter('dotnet.thread_pool.queue.length', { unit: '{work_item}' }).addCallback((o) => o.observe(state.queue));
  rt.createObservableUpDownCounter('dotnet.thread_pool.thread.count', { unit: '{thread}' }).addCallback((o) => o.observe(state.threads));
  rt.createObservableUpDownCounter('dotnet.process.cpu.count', { unit: '{cpu}' }).addCallback((o) => o.observe(4));
  const shop = provider.getMeter('Shop');
  const orders = shop.createCounter('orders.placed');
  const checkout = shop.createHistogram('checkout.duration', { unit: 'ms' });
  const carts = shop.createUpDownCounter('carts.open');
  provider.getMeter('Microsoft.AspNetCore.Hosting').createHistogram('http.server.request.duration', { unit: 's' }).record(0.02);
  return { reader, state, orders, checkout, carts };
}

test('.NET metrics: runtime (CPU, memory, GC, thread pool) and the app\'s own; cumulative series become per-interval', async () => {
  const m = dotnetMeters();
  m.orders.add(3, { channel: 'web' });
  m.checkout.record(120); m.checkout.record(80);
  m.carts.add(5);
  const first = (await m.reader.collect()).resourceMetrics;
  const proto = decodeMetricsProtobuf(ProtobufMetricsSerializer.serializeRequest(first)!);
  assert.deepEqual(proto, decodeMetricsJson(JSON.parse(new TextDecoder().decode(JsonMetricsSerializer.serializeRequest(first)!))), 'protobuf and JSON decode the same');
  const state = new CumulativeState();
  const [a] = metricsToPayloads(proto, state);
  assert.equal(a.service.id, 'orders-api');
  const r1 = a.runtime![0] as Json;
  assert.deepEqual([r1.platform, r1.rss, r1.heapUsed, r1.threadPoolThreads, r1.threadPoolQueue, r1.cores, r1.elDelayP99], ['dotnet', 180 * 1048576, 100 * 1048576, 6, 0, 4, null]);
  assert.deepEqual([r1.gcCount, Math.round(r1.gcMs), Math.round(r1.cpuUser), Math.round(r1.cpuSystem)], [5, 50, 1200, 300], 'a process that just started: its first values count');
  const own = (n: string) => a.metrics!.filter((x) => x.name === n);
  assert.deepEqual(own('orders.placed').map((x) => [x.type, x.value, x.labels]), [['counter', 3, { channel: 'web' }]]);
  assert.deepEqual(own('checkout.duration').map((x) => [x.type, x.count, x.sum, x.value, x.min, x.max]), [['summary', 2, 200, 100, 80, 120]]);
  assert.deepEqual(own('carts.open').map((x) => [x.type, x.value, x.kind]), [['gauge', 5, 'additive']], 'an UpDownCounter is an additive gauge');
  assert.equal(own('http.server.request.duration').length, 0, 'request metrics repeat what traces say');

  // The next export: only what happened since the first.
  m.state.user = 2.0; m.state.system = 0.5; m.state.gc = [7, 1, 1]; m.state.pause = 0.08; m.state.queue = 12;
  m.orders.add(2, { channel: 'web' });
  m.checkout.record(50);
  const [b] = metricsToPayloads(decodeMetricsProtobuf(ProtobufMetricsSerializer.serializeRequest((await m.reader.collect()).resourceMetrics)!), state);
  const r2 = b.runtime![0] as Json;
  assert.deepEqual([r2.gcCount, Math.round(r2.gcMs), Math.round(r2.cpuUser), Math.round(r2.cpuSystem), r2.threadPoolQueue], [4, 30, 800, 200, 12]);
  assert.deepEqual(b.metrics!.filter((x) => x.name === 'orders.placed').map((x) => x.value), [2]);
  assert.deepEqual(b.metrics!.filter((x) => x.name === 'checkout.duration').map((x) => [x.count, x.sum]), [[1, 50]]);
});

test('.NET over the endpoints: logs and metrics stored, the Runtime page shows the thread pool', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const post = (url: string, payload: Uint8Array) => srv.app.inject({ method: 'POST', url, payload: Buffer.from(payload), headers: { 'content-type': 'application/x-protobuf', 'x-obzerver-key': 'k' } });
  const { records } = await dotnetLogs();
  const l = await post('/v1/logs', ProtobufLogsSerializer.serializeRequest(records)!);
  assert.equal(l.statusCode, 200);
  assert.equal(l.rawPayload.length, 0, 'an empty ExportLogsServiceResponse');
  const m = dotnetMeters();
  m.orders.add(3, { channel: 'web' });
  assert.equal((await post('/v1/metrics', ProtobufMetricsSerializer.serializeRequest((await m.reader.collect()).resourceMetrics)!)).statusCode, 200);
  const logs = (await srv.app.inject({ url: '/api/logs?range=3600000' })).json() as Json;
  const list = (logs.logs ?? logs.rows ?? logs) as Json[];
  assert.ok(list.some((x) => x.message === 'Order 42 placed for acme' && x.service === 'orders-api'));
  const view = (await srv.app.inject({ url: '/api/runtime/view?range=3600000&service=orders-api' })).json() as Json;
  assert.equal(view.platform, 'dotnet');
  assert.equal(view.points.at(-1).tpThreads, 6);
  await srv.app.close();
});

test('SQL over OpenTelemetry: values taken out, named like the Node SDK, T-SQL included', () => {
  const ef = 'SELECT TOP(@__p_0) [o].[Id], [o].[Total] FROM [dbo].[Orders] AS [o] WHERE [o].[CustomerId] = @__customerId_1 ORDER BY [o].[CreatedAt] DESC';
  assert.equal(sqlShape(ef), 'SELECT TOP(?) [o].[Id], [o].[Total] FROM [dbo].[Orders] AS [o] WHERE [o].[CustomerId] = ? ORDER BY [o].[CreatedAt] DESC');
  assert.equal(sqlName(ef), 'SELECT Orders');
  assert.equal(sqlShape("SELECT * FROM Orders WHERE Status = N'paid' AND Total > 100.5 AND Id IN (1, 2, 3) AND col2 = 0x1F"), 'SELECT * FROM Orders WHERE Status = ? AND Total > ? AND Id IN (?) AND col2 = ?');
  assert.equal(sqlShape("INSERT INTO [Logs] ([Msg]) VALUES ('a'), ('b'), ('c')"), 'INSERT INTO [Logs] ([Msg]) VALUES (?)');
  assert.equal(sqlName('UPDATE [sales].[Invoices] SET [Paid] = 1'), 'UPDATE Invoices');
  assert.equal(sqlName('EXEC dbo.GetOrders @CustomerId = 5'), 'EXEC dbo.GetOrders');
  assert.equal(sqlName('select * from public.users'), 'SELECT users');
  assert.equal(sqlShape('SELECT "id", "email" FROM "public"."User" WHERE "email" = $1', 'postgresql'), 'SELECT "id", "email" FROM "public"."User" WHERE "email" = ?', 'double quotes name things in Postgres');
  assert.equal(sqlShape('SELECT * FROM users WHERE name = "ann"', 'mysql'), 'SELECT * FROM users WHERE name = ?', 'and hold values in MySQL');
  assert.equal(mssqlErrorText(1205), 'SQL Server: deadlock: the transaction was chosen as the deadlock victim');
  assert.deepEqual(['Transaction (Process ID 54) was deadlocked on lock resources with another process', 'Violation of PRIMARY KEY constraint \'PK_Orders\'. Cannot insert duplicate key in object \'dbo.Orders\'.',
    'Execution Timeout Expired.', 'Lock request time out period exceeded.', 'Cannot insert the value NULL into column \'Total\'', 'Login failed for user \'shop\'.',
    'A network-related or instance-specific error occurred while establishing a connection to SQL Server'].map(Q.errorKind),
  ['deadlock', 'unique', 'timeout', 'lock wait', 'not null', 'permission', 'connection']);
});

test('a SQL Server query from .NET: shape, name, system, and an error from its number', () => {
  const spans = makeSpans((tracer) => {
    const t = Date.now() - 2000;
    const root = tracer.startSpan('GET api/orders', { kind: SpanKind.SERVER, startTime: t, attributes: { 'http.request.method': 'GET', 'http.route': 'api/orders', 'http.response.status_code': 500 } });
    const ctx = trace.setSpan(context.active(), root);
    tracer.startSpan('shop', { kind: SpanKind.CLIENT, startTime: t + 1, attributes: { 'db.system.name': 'microsoft.sql_server', 'db.query.text': "SELECT * FROM [dbo].[Orders] WHERE [Status] = N'open'", 'db.response.returned_rows': 3 } }, ctx).end(t + 3);
    const bad = tracer.startSpan('shop', { kind: SpanKind.CLIENT, startTime: t + 4, attributes: { 'db.system.name': 'microsoft.sql_server', 'db.query.text': 'UPDATE [Orders] SET [Paid] = @p0 WHERE [Id] = @p1', 'db.response.status_code': '1205' } }, ctx);
    bad.setStatus({ code: SpanStatusCode.ERROR });
    bad.end(t + 9);
    root.end(t + 10);
  });
  const conv = new OtlpConverter();
  conv.add(decodeProtobuf(ProtobufTraceSerializer.serializeRequest(spans)!));
  const [p] = conv.take(Date.now() + GRACE_MS + 1);
  const db = p.traces![0].spans!.filter((x) => x.kind === 'db');
  assert.deepEqual(db.map((x) => [x.name, (x.attrs as Json).system, (x.attrs as Json).statement]), [
    ['SELECT Orders', 'mssql', 'SELECT * FROM [dbo].[Orders] WHERE [Status] = ?'],
    ['UPDATE Orders', 'mssql', 'UPDATE [Orders] SET [Paid] = ? WHERE [Id] = ?'],
  ]);
  assert.equal((db[0].attrs as Json).rows, 3);
  assert.equal(db[1].error, 'SQL Server: deadlock: the transaction was chosen as the deadlock victim');
});

test('0.25.3: Hazelcast over OpenTelemetry is a cache: named by operation and map, never the key; hits and misses make a hit ratio on Queries', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const spans = makeSpans((tracer) => {
    const t = Date.now() - 2000;
    const root = tracer.startSpan('GET /products/{id}', { kind: SpanKind.SERVER, startTime: t, attributes: { 'http.request.method': 'GET', 'http.route': '/products/{id}', 'url.path': '/products/7', 'http.response.status_code': 200 } });
    const ctx = trace.setSpan(context.active(), root);
    // As the wrapper in docs/dotnet.md makes them: db.system.name hazelcast, the operation, the map, and whether it found the key.
    const hz = (op: string, map: string, at: number, hit?: boolean) => tracer.startSpan(`${op} ${map}`, { kind: SpanKind.CLIENT, startTime: t + at, attributes: {
      'db.system.name': 'hazelcast', 'db.operation.name': op, 'db.collection.name': map, 'server.address': 'hz-cluster', ...(hit === undefined ? {} : { 'cache.hit': hit }) } }, ctx).end(t + at + 1);
    hz('GET', 'products', 1, true); hz('GET', 'products', 3, true); hz('GET', 'products', 5, false); hz('SET', 'products', 7);
    hz('GET', 'carts', 9, false);
    tracer.startSpan('GET', { kind: SpanKind.CLIENT, startTime: t + 11, attributes: { 'db.system': 'redis', 'db.statement': 'GET session:abc', 'cache.hit': 'true' } }, ctx).end(t + 12);
    root.end(t + 20);
  });
  const res = await srv.app.inject({ method: 'POST', url: '/v1/traces', payload: Buffer.from(ProtobufTraceSerializer.serializeRequest(spans)!), headers: { 'content-type': 'application/x-protobuf', 'x-obzerver-key': 'k' } });
  assert.equal(res.statusCode, 200);
  await new Promise((r) => setTimeout(r, GRACE_MS + 700));
  const id = srv.db.get<{ id: number }>("SELECT id FROM traces WHERE name = 'GET /products/{id}'")!.id;
  const detail = (await srv.app.inject({ url: `/api/executions/${id}` })).json() as Json;
  const names = (detail.waterfall.spans as Json[]).filter((s) => s.kind === 'db').map((s) => [s.name, s.attrs.system, s.attrs.hit ?? null]);
  assert.deepEqual(names, [['hazelcast GET products', 'hazelcast', true], ['hazelcast GET products', 'hazelcast', true], ['hazelcast GET products', 'hazelcast', false], ['hazelcast SET products', 'hazelcast', null], ['hazelcast GET carts', 'hazelcast', false], ['redis GET', 'redis', true]]);
  const q = (await srv.app.inject({ url: '/api/queries?range=3600000' })).json() as Json[];
  const row = (st: string) => q.find((r) => r.statement === st)!;
  assert.deepEqual([row('GET products').system, row('GET products').calls, row('GET products').hitRatio, row('GET products').lookups], ['hazelcast', 3, 66.7, 3]);
  assert.equal(row('SET products').hitRatio, null, 'a write is not a read');
  assert.equal(row('GET carts').hitRatio, 0);
  assert.equal(row('GET').hitRatio, 100, 'Redis over OpenTelemetry, with cache.hit as a string');
  await srv.app.close();
});
