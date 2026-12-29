// @obzerver/next (0.32.0): the parts that don't need a running Next.js server. The end-to-end test, against a real
// Next.js build, is e2e.test.mts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const next = require('../dist/index.js');

test('withObzerver keeps the SDK out of the server bundle and turns on server source maps, keeping the app\'s settings', async () => {
  assert.deepEqual(next.withObzerver({}), { serverExternalPackages: ['@obzerver/node', '@obzerver/next', '@obzerver/plugin-llm', '@trpc/server'], experimental: { serverSourceMaps: true } });
  const mine = next.withObzerver({ reactStrictMode: true, serverExternalPackages: ['sharp', '@obzerver/node'], experimental: { serverSourceMaps: false, ppr: true } });
  assert.deepEqual(mine, { reactStrictMode: true, serverExternalPackages: ['sharp', '@obzerver/node', '@obzerver/next', '@obzerver/plugin-llm', '@trpc/server'], experimental: { serverSourceMaps: false, ppr: true } });
  // A config function (next.config with phases) stays a function.
  const fn = next.withObzerver(async (phase: string) => ({ env: { phase } }));
  assert.equal(typeof fn, 'function');
  assert.deepEqual(await fn('phase-production-server', { defaultConfig: {} }), { env: { phase: 'phase-production-server' }, serverExternalPackages: ['@obzerver/node', '@obzerver/next', '@obzerver/plugin-llm', '@trpc/server'], experimental: { serverSourceMaps: true } });
});

test('nextRoute drops Next.js\'s file suffix', () => {
  assert.equal(next.nextRoute('/orders/[id]/page'), '/orders/[id]');
  assert.equal(next.nextRoute('/api/hello/route'), '/api/hello');
  assert.equal(next.nextRoute('/page'), '/');
  assert.equal(next.nextRoute('/(shop)/cart'), '/(shop)/cart');
});

test('onNextSpan names the request from Next.js\'s spans, first route wins, internal routes ignored', () => {
  const t = { route: null as string | null };
  next.onNextSpan(t, { 'next.span_type': 'LoadComponents.loadRouteModule' }, 'load route module');
  assert.equal(t.route, null);
  next.onNextSpan(t, { 'next.route': '/_not-found' }, 'resolve page components');
  assert.equal(t.route, null);
  next.onNextSpan(t, { 'next.route': '/orders/[id]' }, 'resolve page components');
  assert.equal(t.route, '/orders/[id]');
  next.onNextSpan(t, { 'next.route': '/api/hello' }, 'resolve page components');
  assert.equal(t.route, '/orders/[id]');
  // A request Next.js handled without a route module: the handleRequest span's name.
  const u = { route: null as string | null };
  next.onNextSpan(u, { 'next.span_type': 'BaseServer.handleRequest' }, 'GET /blog/[slug]/page');
  assert.equal(u.route, null, 'not from its name while it runs: Next.js 15 names it with the raw path');
  next.onNextSpan(u, { 'next.span_type': 'BaseServer.handleRequest' }, 'GET /blog/[slug]/page', true);
  assert.equal(u.route, '/blog/[slug]');
  // Next.js 15: the request's span keeps the raw path; the route comes from a span inside it.
  const v = { route: null as string | null };
  next.onNextSpan(v, { 'next.span_type': 'BaseServer.handleRequest' }, 'GET /orders/42');
  next.onNextSpan(v, { 'next.span_type': 'BaseServer.handleRequest' }, 'GET /orders/42', true); // an outer span ends first
  assert.equal(v.route, '/orders/42');
  next.onNextSpan(v, { 'next.span_type': 'NextNodeServer.findPageComponents', 'next.route': '/orders/[id]' }, 'resolve page components');
  next.onNextSpan(v, { 'next.span_type': 'BaseServer.handleRequest' }, 'GET /orders/42', true);
  assert.equal(v.route, '/orders/[id]');
  next.onNextSpan(null, { 'next.route': '/x' }, 'y'); // no request: nothing to name
});

test('server actions are named from the build\'s manifest: exported by name, inline ones by file and order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-next-'));
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  const manifest = (node: Record<string, unknown>) => fs.writeFileSync(path.join(dir, 'server', 'server-reference-manifest.json'), JSON.stringify({ node, edge: {}, encryptionKey: 'k' }));
  manifest({
    a1: { workers: {}, filename: 'app/actions.ts', exportedName: 'createOrder' },
    a2: { workers: {}, filename: 'app/form/page.tsx', exportedName: '$$RSC_SERVER_ACTION_0' },
    a3: { workers: {}, filename: 'app/form/page.tsx', exportedName: '$$RSC_SERVER_ACTION_1' },
  });
  const before = process.env.OBZERVER_NEXT_DIST_DIR;
  process.env.OBZERVER_NEXT_DIST_DIR = dir;
  try {
    const name = (id: string | undefined) => {
      const t = { method: 'POST', operationId: null as string | null };
      next.nameAction(t, { headers: id ? { 'next-action': id } : {} });
      return `${t.method} ${t.operationId}`;
    };
    assert.equal(name('a1'), 'ACTION createOrder');
    assert.equal(name('a2'), 'ACTION app/form/page.tsx (inline 1)');
    assert.equal(name('a3'), 'ACTION app/form/page.tsx (inline 2)');
    assert.equal(name('ffffffffffff'), 'ACTION unknown action ffffffff');
    assert.equal(name(undefined), 'POST null');
    // A new build (next dev rebuilds it): read again.
    manifest({ b1: { workers: {}, filename: 'app/cart.ts', exportedName: 'addToCart' } });
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'server', 'server-reference-manifest.json'), t, t);
    assert.equal(name('b1'), 'ACTION addToCart');
  } finally {
    if (before === undefined) delete process.env.OBZERVER_NEXT_DIST_DIR; else process.env.OBZERVER_NEXT_DIST_DIR = before;
  }
});

test('on the Edge runtime, register and onRequestError do nothing', () => {
  const before = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = 'edge';
  try {
    next.register({ enabled: false });
    next.onRequestError(new Error('x'), {}, {});
    assert.equal(require('@obzerver/node').default.agent, null);
  } finally {
    if (before === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = before;
  }
});

test('0.32.2: data-cache lookups read as the endpoint, without the query string', () => {
  assert.equal(next.fetchStatement({ 'http.url': 'https://api.example.com/products?token=abc&page=2', 'http.method': 'get' }), 'GET https://api.example.com/products');
  assert.equal(next.fetchStatement({ 'http.url': 'not a url' }), null);
  assert.equal(next.fetchStatement({}), null);
});

test('0.32.2: x-nextjs-cache marks whether the page came from the page cache', () => {
  const marks: any[] = [];
  const adapter = require('@obzerver/node/adapter').adapter;
  const orig = adapter.mark;
  adapter.mark = (t: unknown, name: string, kind: string, attrs: any) => marks.push({ name, kind, attrs });
  try {
    const res = (v?: string) => ({ getHeader: () => v });
    next.markPageCache({ route: '/blog/[slug]' }, null, res('HIT'));
    next.markPageCache({ route: '/blog/[slug]' }, null, res('STALE'));
    next.markPageCache({ route: '/blog/[slug]' }, null, res('MISS'));
    next.markPageCache({ route: '/api/x' }, null, res(undefined)); // not a cached page
    next.markPageCache({ route: null }, null, res('HIT')); // not named: skipped
  } finally { adapter.mark = orig; }
  assert.deepEqual(marks.map((m) => [m.attrs.statement, m.attrs.hit, m.attrs.cache]), [['page /blog/[slug]', true, 'hit'], ['page /blog/[slug]', true, 'stale'], ['page /blog/[slug]', false, 'miss']]);
  assert.ok(marks.every((m) => m.kind === 'db' && m.attrs.system === 'nextjs'));
});

test("0.32.4: unstable_cache lookups by function name, else their tags, else the route", () => {
  assert.equal(next.unstableCacheName({ fetchUrl: 'unstable_cache /products  getCategories' }), 'unstable_cache getCategories');
  assert.equal(next.unstableCacheName({ fetchUrl: 'unstable_cache /products 0a704f3378a7ffc2fe1d4f0db018c7318f79b28f687dd03aeeb568da3199af08', tags: ['products', '_N_T_/layout'] }), 'unstable_cache [products]');
  assert.equal(next.unstableCacheName({ fetchUrl: 'unstable_cache /products 0a704f3378a7ffc2fe1d4f0db018c7318f79b28f687dd03aeeb568da3199af08' }), 'unstable_cache in /products');
  assert.equal(next.unstableCacheName({ fetchUrl: 'https://api.example.com/products' }), null, 'a fetch is not unstable_cache');
  assert.equal(next.unstableCacheName(undefined), null);
});

test("0.32.4: 'use cache' functions named from their source, in the compiler's order", () => {
  const src = `import { db } from './db';
export async function getFeatured(limit: number) {
  'use cache';
  return db.featured(limit);
}
export const getMenu = async () => {
  "use cache: remote";
  return [];
};
export async function notCached() { return 1; }
class Shop { async prices(id: string) { 'use cache'; return id; } }`;
  assert.deepEqual(next.useCacheFunctionNames(src), ['getFeatured', 'getMenu', 'prices']);
  // 'use cache' for the whole file: each exported async function.
  assert.deepEqual(next.useCacheFunctionNames(`// data\n'use cache';\nexport async function a() {}\nexport const b = async () => 1;\nfunction c() {}`), ['a', 'b']);
});

test("0.32.4: a 'use cache' key's id through the manifest: the function's name, else its file and place", () => {
  const refs = new Map([['c0b42e9ff58bbde7ebb0fa1f872bead15d6e7da934', { name: 'lib/nowhere.ts', file: 'lib/nowhere.ts', cacheIndex: 0 }]]);
  assert.equal(next.useCacheName('["c0b42e9ff58bbde7ebb0fa1f872bead15d6e7da934",[1],["x"]]', refs), "'use cache' lib/nowhere.ts #1", 'source not on disk');
  assert.equal(next.useCacheName('["deadbeefdeadbeef",[]]', refs), "'use cache' (deadbeef)", 'not in the manifest');
  assert.equal(next.useCacheName(new ArrayBuffer(4), refs), "'use cache'");
});
