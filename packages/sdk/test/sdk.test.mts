// End-to-end SDK tests against real Express 5 and Fastify 5 instances and a stub collector.
// Runs the compiled SDK (dist/) so it tests exactly what gets published.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireError, WireLog, WireMetric } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);

const received = { traces: [] as WireTrace[], errors: [] as WireError[], logs: [] as WireLog[], metrics: [] as WireMetric[], batches: [] as { key: string | undefined; body: IngestPayload }[] };
let collector: http.Server;
let collectorUrl = '';

const portOf = (s: { address(): AddressInfo | string | null }): number => (s.address() as AddressInfo).port;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const listen = (server: http.Server) => new Promise<number>((r) => server.listen(0, () => r(portOf(server))));

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      received.batches.push({ key: req.headers['x-obzerver-key'] as string | undefined, body });
      received.traces.push(...(body.traces || []));
      received.errors.push(...(body.errors || []));
      received.logs.push(...(body.logs || []));
      received.metrics.push(...(body.metrics || []));
      res.end('{"ok":true}');
    });
  });
  collectorUrl = `http://127.0.0.1:${await listen(collector)}`;
});

after(() => { collector.close(); });

test('instruments Express, Fastify, plain http, jobs, logs and metrics', async (t) => {
  const { default: sdk } = require('../dist/index.js') as { default: Obzerver };
  const obzerver = sdk.init({
    appKey: 'test-key', endpoint: collectorUrl, serviceId: 'test-svc', serviceVersion: '9.9.9',
    flushInterval: 60000, runtimeMetricsInterval: 60000,
    http: { capture: { headers: ['authorization'], body: true, slowerThanMs: 10000 } },
    skipSpans: [410], maxSpans: 300,
  });
  // Loaded after init on purpose, through the CommonJS loader the SDK hooks.
  const express = require('express') as typeof import('express');
  const Fastify = require('fastify') as typeof import('fastify').default;

  class OrdersService {
    async find(id: string) { await sleep(5); if (id === '0') throw new TypeError('boom in service'); return { id }; }
  }
  obzerver.instrument(OrdersService);
  const orders = new OrdersService();
  // Repeated calls: each check runs a rule of its own, and one check throws.
  class Rule { apply(i: number) { return i % 2; } }
  class Validator { rule: Rule; constructor(rule: Rule) { this.rule = rule; } check(i: number) { if (i === 7) throw new Error('bad item 7'); return this.rule.apply(i); } }
  obzerver.instrument(Rule); obzerver.instrument(Validator);
  const validator = new Validator(new Rule());

  // ---- Fastify (callee)
  const fapp = Fastify();
  fapp.get<{ Params: { id: string } }>('/invoices/:id', async function getInvoice(req) { await sleep(2); return { id: req.params.id }; });
  fapp.get('/explode', async function explode() { throw new Error('fastify kaboom'); });
  fapp.options('/invoices/:id', async function invoicePreflight(_req, reply) { reply.code(204).header('access-control-allow-origin', '*').send(); });
  await fapp.listen({ port: 0 });
  const fport = portOf(fapp.server);

  // ---- Express (caller)
  const app = express();
  app.use(express.json());
  app.use(function setUser(req, _res, next) { (req as unknown as { user: { id?: string; orgId?: string } }).user = { id: req.get('x-user'), orgId: req.get('x-org') }; next(); });
  const guard: import('express').RequestHandler = function guard(_req, _res, next) { next(); };
  app.get('/orders/:id', guard, async function getOrder(req, res) {
    console.log('loading order with Bearer abc.def.ghi');
    const o = await orders.find(req.params.id as string);
    const inv = await (await fetch(`http://127.0.0.1:${fport}/invoices/${o.id}`)).json();
    res.json({ o, inv });
  });
  app.options('/orders/:id', function orderPreflight(_req, res) { res.set('access-control-allow-origin', '*').sendStatus(204); });
  app.get('/bulk', function bulk(_req, res) { for (let i = 0; i < 60; i++) { try { validator.check(i); } catch { /* counted below */ } } res.json({ ok: true }); });
  app.get('/gone', function gone(_req, res) { orders.find('1').then(() => res.status(410).json({ gone: true })); });
  app.get('/many', function many(_req, res) { const r = new Rule(); for (let i = 0; i < 400; i++) obzerver.span(`step ${i % 3}`, () => r.apply(i)); res.json({ ok: true }); });
  app.post('/rpc', function rpc(req, res) { const m = String(req.body?.method || ''); obzerver.setOperationId(['orders.list'].includes(m) ? `/rpc/${m}` : '/rpc/unknown'); res.json({ ok: true }); });
  app.post('/carts/:cartId/items', function addItem(req, res) { res.status(201).json({ ok: true, n: (req.body.items || []).length }); });
  app.get('/missing', (_req, _res, next) => { next(Object.assign(new Error('nope'), { status: 404 })); });
  // 0.32.3: a middleware mounted on a path that answers itself (tRPC's Express adapter, a CMS) and sends its own 404.
  app.use('/lookup', function lookup(req, res) { if (req.path === '/user.list') res.json([]); else res.status(404).json({ error: { code: 'NOT_FOUND' } }); });
  app.use(function onError(err: Error & { status?: number }, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) {
    res.status(err.status || 500).json({ error: err.message });
  });
  const eport = await listen(http.createServer(app));

  // ---- plain http
  const plain = http.createServer((_req, res) => res.end('ok'));
  const pport = await listen(plain);

  assert.equal((await fetch(`http://127.0.0.1:${eport}/orders/42`, { headers: { 'x-user': 'u1@acme.io', 'x-org': 'org_acme' } })).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/orders/0`, { headers: { 'x-user': 'u2@acme.io', 'x-org': 'org_acme', authorization: 'Bearer secret-token-123' } })).status, 500);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/missing`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/lookup/user.byId`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/nowhere/at/all`)).status, 404);
  for (const path of ['/bulk', '/gone', '/many']) assert.ok((await fetch(`http://127.0.0.1:${eport}${path}`)).status < 500, path);
  for (const method of ['orders.list', 'drop table']) await fetch(`http://127.0.0.1:${eport}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method }) });
  obzerver.metrics.gauge('pool.in_use', {}, { kind: 'additive' }).set(3);
  obzerver.metrics.gauge('plain.gauge').set(1);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/carts/c-9/items?expand=true&token=sk_live_abcdefghijklmnop1234`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ id: 1, qty: 2 }, { id: 2, qty: 1, note: null }], password: 'hunter2', gift: false }) })).status, 201);
  assert.equal((await fetch(`http://127.0.0.1:${fport}/explode`)).status, 500);
  await fetch(`http://127.0.0.1:${pport}/items/12345/detail`);

  // CORS preflights: skipped by default, recorded once tracePreflights is on.
  const preflight = { method: 'OPTIONS', headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' } };
  assert.equal((await fetch(`http://127.0.0.1:${eport}/orders/7`, preflight)).status, 204);
  assert.equal((await fetch(`http://127.0.0.1:${fport}/invoices/7`, preflight)).status, 204);
  await fetch(`http://127.0.0.1:${pport}/anything`, preflight);
  await sleep(50); await obzerver.flush();
  const preflightsWhenOff = received.traces.filter((x) => x.method === 'OPTIONS').length;
  (obzerver.agent!.options as { tracePreflights: boolean }).tracePreflights = true;
  assert.equal((await fetch(`http://127.0.0.1:${eport}/orders/8`, preflight)).status, 204);
  assert.equal((await fetch(`http://127.0.0.1:${fport}/invoices/8`, preflight)).status, 204);
  (obzerver.agent!.options as { tracePreflights: boolean }).tracePreflights = false;

  const job = obzerver.job('nightly-report', async (n: number) => { await sleep(3); if (n > 1) throw new Error('report failed'); }, { queue: 'reports' });
  await job(1);
  await assert.rejects(job(2), /report failed/);
  obzerver.metrics.counter('signups', { plan: 'pro' }).inc(3);
  obzerver.agent!.metrics!.flush();

  await sleep(100);
  await obzerver.flush();

  const byName = (n: string) => received.traces.filter((x) => x.name === n);
  const okTrace = () => byName('GET /orders/:id').find((x) => x.status === 200)!;

  await t.test('OPTIONS preflights are skipped unless tracePreflights is on', () => {
    assert.equal(preflightsWhenOff, 0, 'no OPTIONS traces by default (express, fastify, plain http)');
    const on = received.traces.filter((x) => x.method === 'OPTIONS').map((x) => x.name).sort();
    assert.deepEqual(on, ['OPTIONS /invoices/:id', 'OPTIONS /orders/:id'], 'recorded with route templates when enabled');
  });

  await t.test("0.32.3: a 404 the app sent is named by its path; only the framework's own not-found is (unmatched)", () => {
    const own = received.traces.find((x) => x.path === '/lookup/user.byId')!;
    assert.equal(own.name, 'GET /lookup/user.byId');
    assert.equal(own.status, 404);
    const none = received.traces.find((x) => x.path === '/nowhere/at/all')!;
    assert.equal(none.name, 'GET (unmatched)');
    // A route's handler passing a 404 to the error handler keeps its route, as before.
    assert.equal(received.traces.find((x) => x.path === '/missing')!.name, 'GET /missing');
  });

  await t.test('express route template, spans and user', () => {
    const ok = okTrace();
    assert.ok(ok, 'GET /orders/:id trace');
    assert.equal(ok.userId, 'u1@acme.io');
    assert.equal(ok.tenantId, 'org_acme', 'tenant from req.user.orgId');
    const spans = ok.spans!;
    const kinds = Object.fromEntries(spans.map((s) => [s.name, s.kind]));
    assert.equal(kinds.guard, 'middleware');
    assert.equal(kinds.getOrder, 'handler');
    assert.equal(kinds['OrdersService.find'], 'function');
    assert.equal(kinds[`GET 127.0.0.1:${fport}`], 'http');
    const find = spans.find((s) => s.name === 'OrdersService.find')!;
    const handler = spans.find((s) => s.name === 'getOrder')!;
    assert.equal(find.parentId, handler.id, 'service span nested under handler');
    assert.ok(handler.self < handler.duration, 'self time excludes children');
  });

  await t.test('distributed trace across express -> fastify', () => {
    const ok = okTrace();
    const inv = byName('GET /invoices/:id')[0];
    assert.ok(inv, 'fastify trace with route template');
    assert.equal(inv.traceId, ok.traceId, 'same trace id');
    assert.equal(inv.parentSpanId, ok.spans!.find((s) => s.kind === 'http')!.id, 'parent is the outbound span');
    assert.ok(inv.spans!.some((s) => s.name === 'getInvoice' && s.kind === 'handler'));
  });

  await t.test('unhandled error with source context and redacted capture', () => {
    const fail = byName('GET /orders/:id').find((x) => x.status === 500)!;
    assert.equal(fail.failed, true);
    assert.equal(fail.errorClass, 'TypeError');
    assert.equal(fail.capture!.reason, 'failed');
    assert.equal(fail.capture!.headers!.authorization, '[REDACTED]');
    const err = received.errors.find((e) => e.message === 'boom in service')!;
    assert.equal(err.userId, 'u2@acme.io', 'the error carries the request user');
    assert.equal(err.tenantId, 'org_acme', 'and its tenant');
    assert.equal(err.handled, false);
    const frame = err.frames.find((f) => f.inApp);
    assert.ok(frame?.context?.lines.some((l) => l.includes('boom in service')), 'source lines attached');
  });

  await t.test('4xx via next(err) is a handled error', () => {
    assert.equal(received.errors.find((x) => x.message === 'nope')!.handled, true);
    assert.equal(byName('GET /missing')[0].failed, false);
    assert.equal(byName('GET /missing')[0].tenantId, null, 'no tenant without one');
  });

  await t.test('request details: route params, query and the body shape on every request; the body only when asked', () => {
    const r = byName('POST /carts/:cartId/items')[0].request!;
    assert.deepEqual(r.params, { cartId: 'c-9' });
    assert.match(r.query!, /^expand=true&token=/);
    assert.ok(!r.query!.includes('sk_live_abcdefghijklmnop1234'), 'the query is redacted');
    assert.equal(r.bodyShape, '{\n  items: [{\n    id: number,\n    qty: number\n  } | {\n    id: number,\n    qty: number,\n    note: null\n  }],\n  password: string,\n  gift: boolean\n}');
    assert.equal(r.body, undefined, "capture.body: true records the body only on failed or slow requests");
    assert.equal(byName('GET /missing')[0].request, undefined, 'nothing to record');
  });

  await t.test('span volume: repeats collapse (errors and the slowest stay), children follow, caps say what they left out', () => {
    const spans = byName('GET /bulk')[0].spans!;
    const checks = spans.filter((s) => s.name === 'Validator.check');
    const node = checks.find((s) => (s.count ?? 1) > 1)!;
    assert.ok(node, 'a collapsed node');
    const single = checks.filter((s) => (s.count ?? 1) === 1);
    // The 3 slowest and the one that threw stay (3 or 4: the one that threw can be among the slowest).
    assert.ok(single.length === 3 || single.length === 4, `kept ${single.length}`);
    assert.equal(node.count! + single.length, 60, 'the node stands for the rest');
    assert.ok(checks.some((s) => s.error === 'bad item 7'), 'the error is its own span');
    const rules = spans.filter((s) => s.name === 'Rule.apply');
    const under = rules.filter((s) => s.parentId === node.id);
    assert.ok(under.some((s) => (s.count ?? 1) > 1), "the collapsed calls' children move onto the node and collapse in turn");
    assert.equal(rules.reduce((n, s) => n + (s.count ?? 1), 0), 59, 'every rule call is still counted (60 checks, one threw first)');
    const many = byName('GET /many')[0];
    const root = many.spans!.find((s) => !s.parentId)!;
    assert.ok(Number(root.attrs?.unrecordedSpans) > 0, 'past maxSpans the trace says how many it did not record');
    assert.ok(many.spans!.length <= 300);
  });

  await t.test("0.32.3: queryValues: false keeps a query string's shape: numbers, booleans, strings, and a JSON value (tRPC's input) as its keys", () => {
    const { queryShape } = require('../dist/agent.js') as { queryShape: (q: string) => string };
    assert.equal(queryShape('page=2&q=lamp&exact=false&empty='), 'page=number&q=string&exact=boolean&empty=');
    assert.equal(decodeURIComponent(queryShape(`batch=1&input=${encodeURIComponent('{"0":{"id":"2","email":"dana@x.com"},"1":null}')}`)), 'batch=number&input={ "0": { id: string, email: string }, "1": null }');
    assert.ok(!queryShape('email=dana%40x.com').includes('dana'), 'no values');
  });

  await t.test('skipSpans: the request is reported without its spans', () => {
    const g = byName('GET /gone')[0];
    assert.equal(g.status, 410);
    assert.equal(g.spans, undefined);
    assert.equal(g.spansSkipped, true);
  });

  await t.test('setOperationId names the request; method stays in front', () => {
    assert.equal(byName('POST /rpc/orders.list').length, 1);
    assert.equal(byName('POST /rpc/unknown').length, 1, 'a value outside the list maps to one bounded name');
    assert.equal(byName('POST /rpc/orders.list')[0].route, '/rpc/orders.list');
  });

  await t.test('gauge kind goes on the wire; none when not set', () => {
    const k = received.metrics.find((m) => m.name === 'pool.in_use')!;
    assert.equal(k.kind, 'additive');
    assert.equal(received.metrics.find((m) => m.name === 'plain.gauge')!.kind, undefined);
  });

  await t.test('fastify thrown error captured', () => {
    assert.equal(byName('GET /explode')[0].status, 500);
    assert.ok(received.errors.some((e) => e.message === 'fastify kaboom' && !e.handled));
  });

  await t.test('plain http path normalised', () => {
    assert.equal(byName('GET /items/:id/detail').length, 1);
  });

  await t.test('jobs', () => {
    const runs = byName('nightly-report');
    assert.equal(runs.length, 2);
    assert.equal(runs.filter((r) => r.failed).length, 1);
    assert.equal(runs[0].queue, 'reports');
  });

  await t.test('logs correlated and redacted', () => {
    const l = received.logs.find((x) => x.message.startsWith('loading order'))!;
    assert.ok(l.traceId, 'trace id attached');
    assert.ok(!l.message.includes('abc.def.ghi'), 'bearer token redacted');
  });

  await t.test('metrics, service metadata and key', () => {
    assert.ok(received.metrics.some((m) => m.name === 'signups' && m.value === 3 && m.labels.plan === 'pro'));
    const b = received.batches[0];
    assert.equal(b.key, 'test-key');
    assert.equal(b.body.service.id, 'test-svc');
    assert.equal(b.body.service.version, '9.9.9');
    assert.equal(b.body.sdk!.version, '0.32.10');
    assert.ok(b.body.service.frameworks!.some((f) => f.startsWith('express@5')));
    assert.ok(b.body.service.frameworks!.some((f) => f.startsWith('fastify@5')));
  });

  await fapp.close();
  plain.close();
});

test('sql normalisation strips values', () => {
  const { normalizeSql, summarizeSql } = require('../dist/instrument/db.js') as typeof import('../dist/instrument/db.js');
  assert.equal(normalizeSql("SELECT * FROM users WHERE email = 'a@b.c' AND id = 42 AND x IN (1, 2, 3)"), 'SELECT * FROM users WHERE email = ? AND id = ? AND x IN (?)');
  assert.equal(normalizeSql('SELECT * FROM t WHERE a = $1 AND b = $2'), 'SELECT * FROM t WHERE a = ? AND b = ?');
  assert.equal(summarizeSql('INSERT INTO order_items(a) VALUES (?)'), 'INSERT order_items');
});
