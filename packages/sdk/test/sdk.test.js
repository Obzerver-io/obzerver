'use strict';
// End-to-end SDK tests against real Express 5 and Fastify 5 instances and a stub collector.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const received = { traces: [], errors: [], logs: [], runtime: [], metrics: [], batches: [] };
let collector;
let collectorUrl;

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString());
      received.batches.push({ key: req.headers['x-tracebeam-key'], body });
      for (const k of ['traces', 'errors', 'logs', 'runtime', 'metrics']) received[k].push(...(body[k] || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => collector.listen(0, r));
  collectorUrl = `http://127.0.0.1:${collector.address().port}`;
});

after(() => { collector.close(); });

function listen(server) { return new Promise((r) => server.listen(0, () => r(server.address().port))); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('instruments Express, Fastify, plain http, jobs, logs and metrics', async (t) => {
  const tracebeam = require('../src/index.js').init({
    appKey: 'test-key', endpoint: collectorUrl, serviceId: 'test-svc', serviceVersion: '9.9.9',
    flushInterval: 60000, runtimeMetricsInterval: 60000,
    http: { capture: { headers: ['authorization'], body: true, slowerThanMs: 10000 } },
  });
  // Required after init on purpose: the module hook must patch them.
  const express = require('express');
  const Fastify = require('fastify');

  class OrdersService {
    async find(id) { await sleep(5); if (id === '0') throw new TypeError('boom in service'); return { id }; }
  }
  tracebeam.instrument(OrdersService);
  const orders = new OrdersService();

  // ---- Fastify (callee)
  const fapp = Fastify();
  fapp.get('/invoices/:id', async function getInvoice(req) { await sleep(2); return { id: req.params.id }; });
  fapp.get('/explode', async function explode() { throw new Error('fastify kaboom'); });
  await fapp.listen({ port: 0 });
  const fport = fapp.server.address().port;

  // ---- Express (caller)
  const app = express();
  app.use(express.json());
  app.use(function setUser(req, res, next) { req.user = { id: req.get('x-user') }; next(); });
  const guard = function guard(req, res, next) { next(); };
  app.get('/orders/:id', guard, async function getOrder(req, res) {
    console.log('loading order with Bearer abc.def.ghi');
    const o = await orders.find(req.params.id);
    const inv = await (await fetch(`http://127.0.0.1:${fport}/invoices/${o.id}`)).json();
    res.json({ o, inv });
  });
  app.get('/missing', (req, res, next) => { const e = new Error('nope'); e.status = 404; next(e); });
  // eslint-disable-next-line no-unused-vars
  app.use(function onError(err, req, res, next) { res.status(err.status || 500).json({ error: err.message }); });
  const eport = await listen(http.createServer(app));

  // ---- plain http
  const plain = http.createServer((req, res) => res.end('ok'));
  const pport = await listen(plain);

  const okRes = await fetch(`http://127.0.0.1:${eport}/orders/42`, { headers: { 'x-user': 'u1@acme.io' } });
  assert.equal(okRes.status, 200);
  const failRes = await fetch(`http://127.0.0.1:${eport}/orders/0`, { method: 'GET', headers: { 'x-user': 'u2@acme.io', authorization: 'Bearer secret-token-123' } });
  assert.equal(failRes.status, 500);
  assert.equal((await fetch(`http://127.0.0.1:${eport}/missing`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${fport}/explode`)).status, 500);
  await fetch(`http://127.0.0.1:${pport}/items/12345/detail`);

  const job = tracebeam.job('nightly-report', async (n) => { await sleep(3); if (n > 1) throw new Error('report failed'); }, { queue: 'reports' });
  await job(1);
  await assert.rejects(job(2), /report failed/);
  tracebeam.metrics.counter('signups', { plan: 'pro' }).inc(3);
  tracebeam.agent.metrics.flush();

  await sleep(100);
  await tracebeam.flush();

  const byName = (n) => received.traces.filter((x) => x.name === n);

  await t.test('express route template, spans and user', () => {
    const [ok] = byName('GET /orders/:id').filter((x) => x.status === 200);
    assert.ok(ok, 'GET /orders/:id trace');
    assert.equal(ok.userId, 'u1@acme.io');
    const kinds = Object.fromEntries(ok.spans.map((s) => [s.name, s.kind]));
    assert.equal(kinds.guard, 'middleware');
    assert.equal(kinds.getOrder, 'handler');
    assert.equal(kinds['OrdersService.find'], 'function');
    assert.equal(kinds['GET 127.0.0.1:' + fport], 'http');
    const find = ok.spans.find((s) => s.name === 'OrdersService.find');
    const handler = ok.spans.find((s) => s.name === 'getOrder');
    assert.equal(find.parentId, handler.id, 'service span nested under handler');
    assert.ok(handler.self < handler.duration, 'self time excludes children');
  });

  await t.test('distributed trace across express -> fastify', () => {
    const [ok] = byName('GET /orders/:id').filter((x) => x.status === 200);
    const inv = byName('GET /invoices/:id')[0];
    assert.ok(inv, 'fastify trace with route template');
    assert.equal(inv.traceId, ok.traceId, 'same trace id');
    const httpSpan = ok.spans.find((s) => s.kind === 'http');
    assert.equal(inv.parentSpanId, httpSpan.id, 'parent is the outbound span');
    assert.ok(inv.spans.some((s) => s.name === 'getInvoice' && s.kind === 'handler'));
  });

  await t.test('unhandled error with source context and redacted capture', () => {
    const [fail] = byName('GET /orders/:id').filter((x) => x.status === 500);
    assert.equal(fail.failed, true);
    assert.equal(fail.errorClass, 'TypeError');
    assert.equal(fail.capture.reason, 'failed');
    assert.equal(fail.capture.headers.authorization, '[REDACTED]');
    const err = received.errors.find((e) => e.message === 'boom in service');
    assert.equal(err.handled, false);
    const frame = err.frames.find((f) => f.inApp);
    assert.ok(frame && frame.context && frame.context.lines.some((l) => l.includes('boom in service')), 'source lines attached');
  });

  await t.test('4xx via next(err) is a handled error', () => {
    const e = received.errors.find((x) => x.message === 'nope');
    assert.equal(e.handled, true);
    assert.equal(byName('GET /missing')[0].failed, false);
  });

  await t.test('fastify thrown error captured', () => {
    const tr = byName('GET /explode')[0];
    assert.equal(tr.status, 500);
    assert.ok(received.errors.some((e) => e.message === 'fastify kaboom' && !e.handled));
  });

  await t.test('plain http path normalised', () => {
    assert.ok(byName('GET /items/:id/detail').length === 1);
  });

  await t.test('jobs', () => {
    const runs = byName('nightly-report');
    assert.equal(runs.length, 2);
    assert.equal(runs.filter((r) => r.failed).length, 1);
    assert.equal(runs[0].queue, 'reports');
  });

  await t.test('logs correlated and redacted', () => {
    const l = received.logs.find((x) => x.message.startsWith('loading order'));
    assert.ok(l.traceId, 'trace id attached');
    assert.ok(!l.message.includes('abc.def.ghi'), 'bearer token redacted');
  });

  await t.test('metrics, service metadata and key', () => {
    assert.ok(received.metrics.some((m) => m.name === 'signups' && m.value === 3 && m.labels.plan === 'pro'));
    const b = received.batches[0];
    assert.equal(b.key, 'test-key');
    assert.equal(b.body.service.id, 'test-svc');
    assert.equal(b.body.service.version, '9.9.9');
    assert.ok(b.body.service.frameworks.some((f) => f.startsWith('express@5')));
    assert.ok(b.body.service.frameworks.some((f) => f.startsWith('fastify@5')));
  });

  await fapp.close();
  plain.close();
});

test('sql normalisation strips values', () => {
  const { normalizeSql, summarizeSql } = require('../src/instrument/db');
  assert.equal(normalizeSql("SELECT * FROM users WHERE email = 'a@b.c' AND id = 42 AND x IN (1, 2, 3)"), 'SELECT * FROM users WHERE email = ? AND id = ? AND x IN (?)');
  assert.equal(normalizeSql('SELECT * FROM t WHERE a = $1 AND b = $2'), 'SELECT * FROM t WHERE a = ? AND b = ?');
  assert.equal(summarizeSql('INSERT INTO order_items(a) VALUES (?)'), 'INSERT order_items');
});
