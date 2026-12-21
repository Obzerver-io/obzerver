// 0.32.1 and 0.32.2: Next.js on the server. Server actions in their own tab; a route's time split into middleware,
// render and data; Next.js's data cache and page cache (ISR) hit ratios; background regenerations from their jobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let n = 0;
const id = () => (++n).toString(16).padStart(32, '0');
const base = (o: Json) => ({
  traceId: id(), spanId: id().slice(16), parentSpanId: null, kind: 'http', status: 200, ts: Date.now() - 1000, duration: 20,
  userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true, ...o,
});
const root = { id: 'r', parentId: null, name: 'GET', kind: 'request', start: 0, duration: 20, self: 0.5 };
const mw = { id: 'm', parentId: 'r', name: 'middleware', kind: 'middleware', start: 0, duration: 1, self: 1 };
/** A product page that rendered: render 6 ms of its own, a cached fetch that hit or missed, a query. */
const rendered = (hit: boolean) => base({
  name: 'GET /products/[id]', method: 'GET', route: '/products/[id]', path: '/products/1',
  spans: [root, mw,
    { id: 'p', parentId: 'r', name: 'Next.js page cache', kind: 'db', start: 0, duration: 0, self: 0, attrs: { system: 'nextjs', statement: 'page /products/[id]', hit: false } },
    { id: 'h', parentId: 'r', name: 'render', kind: 'function', start: 1, duration: 18, self: 6, attrs: { framework: 'nextjs' } },
    { id: 'c', parentId: 'h', name: 'Next.js data cache', kind: 'db', start: 2, duration: hit ? 2 : 0, self: hit ? 2 : 0, attrs: { system: 'nextjs', statement: 'GET http://api/products', hit } },
    ...(hit ? [] : [{ id: 'f', parentId: 'h', name: 'GET api', kind: 'http', start: 2, duration: 8, self: 8, attrs: { host: 'api', url: 'http://api/products', method: 'GET', status: 200 } }]),
    { id: 'q', parentId: 'h', name: 'SELECT', kind: 'db', start: 10, duration: 2, self: 2, attrs: { system: 'postgres', statement: 'SELECT 1' } }],
});
/** Served from the page cache: no render. */
const cached = () => base({
  name: 'GET /products/[id]', method: 'GET', route: '/products/[id]', path: '/products/2', duration: 3,
  spans: [{ ...root, duration: 3 }, mw, { id: 'p', parentId: 'r', name: 'Next.js page cache', kind: 'db', start: 0, duration: 0, self: 0, attrs: { system: 'nextjs', statement: 'page /products/[id]', hit: true } }],
});
const regen = (failed = false) => base({
  kind: 'job', name: 'revalidate /products/[id]', route: 'revalidate /products/[id]', queue: 'nextjs', duration: 30, failed, status: failed ? 500 : 200,
  spans: [{ id: 'j', parentId: null, name: 'revalidate /products/[id]', kind: 'job', start: 0, duration: 30, self: 30 }],
});

test('a Next.js route: middleware, render and data, the two caches, and background regenerations', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const traces = [rendered(true), rendered(false), cached(), cached(), cached(), cached(), cached(), cached(), regen(), regen(true),
    base({ name: 'ACTION addToCart', method: 'ACTION', route: '/cart', path: '/cart', spans: [root] }),
    base({ name: 'GET /api/health', method: 'GET', route: '/api/health', path: '/api/health', spans: [root] })];
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: 't', version: '0' }, service: { id: 'shop', instance: 'a', frameworks: ['nextjs@16.5.3'] }, traces } as never });
  assert.equal(r.statusCode, 200);
  const get = async (url: string) => (await srv.app.inject({ url })).json() as any;

  const op = await get(`/api/operation?kind=http&service=shop&name=${encodeURIComponent('GET /products/[id]')}&range=3600000`);
  const nx = op.nextjs;
  assert.ok(nx, 'a Next.js summary');
  assert.equal(nx.middleware, 1, 'middleware per request');
  assert.equal(nx.rendered, 25, '2 of 8 requests rendered');
  assert.equal(nx.render, 6, 'render: its own time, per render');
  assert.equal(nx.data, 7, '(2 lookup + 2 query) + (0 lookup + 8 fetch + 2 query), over 2 renders');
  assert.deepEqual(nx.dataCache, { lookups: 2, hits: 1, hitRatio: 50 });
  assert.deepEqual(nx.pageCache, { lookups: 8, hits: 6, hitRatio: 75 });
  assert.deepEqual(nx.revalidations, { count: 2, avg: 30, failed: 1, job: 'revalidate /products/[id]' });

  // Not Next.js: no summary.
  const plain = await get(`/api/operation?kind=http&service=shop&name=${encodeURIComponent('GET /api/health')}&range=3600000`);
  assert.equal(plain.nextjs, null);

  // 0.32.1: server actions in their own tab, not among HTTP routes.
  const actions = await get('/api/operations?kind=http&protocol=action&range=3600000');
  assert.deepEqual(actions.map((o: Json) => o.name), ['ACTION addToCart']);
  const http = await get('/api/operations?kind=http&protocol=http&range=3600000');
  assert.ok(!http.some((o: Json) => o.name.startsWith('ACTION')));
  const series = await get('/api/operations/series?protocol=action&range=3600000');
  assert.equal(series.points.reduce((s: number, p: Json) => s + p.count, 0), 1);
  await srv.app.close();
});
