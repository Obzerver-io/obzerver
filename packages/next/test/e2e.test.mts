// @obzerver/next end to end (0.32.0): a real Next.js 16 build of test/app with the one-line setup (instrumentation.ts
// and withObzerver), @obzerver/node and @obzerver/next installed in it as packages, and a stub collector. Checks that
// requests are named by Next.js's routes, server actions by their names, errors come with their route and a source
// line in the app, and Next.js's own files aren't requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const here = path.dirname(fileURLToPath(import.meta.url));
// OBZ_NEXT_APP / OBZ_NEXT_BIN / OBZ_NEXT_BUILD_ARGS: the same checks on a copy of this app set up with another Next.js
// version (for 15.5: its own next, react and TypeScript 6, and middleware.ts in place of proxy.ts), and its build flags.
const app = process.env.OBZ_NEXT_APP ?? path.join(here, 'app');
const pkg = path.resolve(here, '..');
const sdk = path.resolve(pkg, '../sdk');
const nextBin = process.env.OBZ_NEXT_BIN ?? path.resolve(pkg, '../../node_modules/next/dist/bin/next');
const buildArgs = (process.env.OBZ_NEXT_BUILD_ARGS ?? '').split(' ').filter(Boolean);

const traces: any[] = [];
const errors: any[] = [];
let collector: http.Server;
let upstream: ChildProcess | null = null;
let server: ChildProcess | null = null;
let base = '';
let log = '';

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const freePort = async () => { const s = http.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };

before(async () => {
  // Both packages as installed packages (not workspace links): what users get, and what serverExternalPackages matches.
  for (const [name, dir] of [['node', sdk], ['next', pkg]]) {
    const dest = path.join(app, 'node_modules', '@obzerver', name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(path.join(dir, 'dist'), path.join(dest, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(dir, 'package.json'), path.join(dest, 'package.json'));
  }

  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString());
        traces.push(...(body.traces || []));
        errors.push(...(body.errors || []));
      } catch { /* not a batch */ }
      res.end('{"ok":true}');
    });
  });
  const cport = await listen(collector);
  // 0.32.2: an API the pages fetch from, through Next.js's data cache.
  // Its own process: `next build` prerenders /catalog, fetching from it while this process waits on the build.
  const uport = await freePort();
  upstream = spawn(process.execPath, ['-e', `require('http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(q.url === '/stock' ? '{"left":3}' : '["lamp","chair"]'); }).listen(${uport}, '127.0.0.1')`]);
  process.env.UPSTREAM = `http://127.0.0.1:${uport}`;
  for (let i = 0; i < 40; i++) { try { await fetch(`${process.env.UPSTREAM}/products`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  fs.rmSync(path.join(app, '.next'), { recursive: true, force: true });
  const build = spawnSync(process.execPath, [nextBin, 'build', ...buildArgs, app], { cwd: app, encoding: 'utf8', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }, timeout: 240000 });
  assert.equal(build.status, 0, `next build failed:\n${build.stdout}\n${build.stderr}`);

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [nextBin, 'start', app, '-p', String(port), '-H', '127.0.0.1'], {
    cwd: app,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', OBZERVER_ENDPOINT: `http://127.0.0.1:${cport}`, OBZERVER_KEY: 'obz_test', OBZERVER_SERVICE: 'next-fixture', OBZERVER_VERSION: '1.0.0' },
  });
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${base}/api/hello`); if (r.ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250));
  }
}, { timeout: 300000 });

after(async () => {
  server?.kill('SIGTERM');
  await new Promise((r) => collector.close(r));
  upstream?.kill('SIGTERM');
});

/** Wait until the SDK has sent what a check needs (it sends every 5 s). */
async function until<T>(get: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 80; i++) { const v = get(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  assert.fail(`not received: ${what}\nnames: ${traces.map((t) => t.name).join(', ')}\nserver log:\n${log.slice(-3000)}`);
}

test('pages and route handlers are named by Next.js\'s routes', { timeout: 60000 }, async () => {
  for (const p of ['/', '/orders/42', '/orders/7', '/api/hello']) assert.equal((await fetch(base + p)).status, 200, p);
  await until(() => traces.filter((t) => t.name === 'GET /orders/[id]').length >= 2 || undefined, 'GET /orders/[id] twice');
  await until(() => traces.find((t) => t.name === 'GET /api/hello'), 'GET /api/hello');
  await until(() => traces.find((t) => t.name === 'GET /'), 'GET /');
  assert.ok(!traces.some((t) => /:id|\/42|\/7/.test(t.name)), 'raw or guessed paths');
});

test('middleware (proxy.ts) is a step of the request it ran in', { timeout: 60000 }, async () => {
  const t = await until(() => traces.find((x) => x.name === 'GET /orders/[id]'), 'a request with middleware');
  assert.ok(t.spans.some((s: any) => s.kind === 'middleware' && s.name === 'middleware'), JSON.stringify(t.spans.map((s: any) => [s.kind, s.name])));
});

test('server actions are named by the action, not POST /the-page', { timeout: 60000 }, async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(app, '.next', 'server', 'server-reference-manifest.json'), 'utf8')).node as Record<string, { exportedName: string }>;
  const id = (name: string) => Object.entries(manifest).find(([, v]) => v.exportedName === name)![0];
  const call = (action: string, body: string) => fetch(`${base}/form`, { method: 'POST', headers: { 'Next-Action': action, 'Content-Type': 'text/plain;charset=UTF-8', Accept: 'text/x-component' }, body });
  assert.equal((await call(id('deleteOrder'), '["7"]')).status, 200);
  const t = await until(() => traces.find((x) => x.name === 'ACTION deleteOrder'), 'ACTION deleteOrder');
  assert.equal(t.kind, 'http');
  assert.ok(!traces.some((x) => x.name === 'POST /form'));
});

test('errors Next.js catches while rendering come with their route and the line in the app', { timeout: 60000 }, async () => {
  assert.equal((await fetch(`${base}/orders/boom`)).status, 500);
  const e = await until(() => errors.find((x) => x.message === 'order exploded'), 'the page error');
  const t = await until(() => traces.find((x) => x.traceId === e.traceId), 'its request');
  assert.equal(t.name, 'GET /orders/[id]');
  assert.equal(t.status, 500);
  const top = e.frames.find((f: any) => f.inApp);
  assert.equal(top?.rel, path.join('app', 'orders', '[id]', 'page.tsx'), JSON.stringify(e.frames));
  assert.equal(top.line, 4);
});

test('Next.js\'s own files aren\'t requests', { timeout: 60000 }, async () => {
  const html = await (await fetch(`${base}/`)).text();
  const asset = /\/_next\/static\/[^"']+\.js/.exec(html)?.[0];
  assert.ok(asset, 'a static chunk in the page');
  assert.equal((await fetch(base + asset)).status, 200);
  await (await fetch(`${base}/api/hello`)).text();
  await until(() => traces.filter((t) => t.name === 'GET /api/hello').length >= 2 || undefined, 'a later request');
  assert.ok(!traces.some((t) => t.name.includes('/_next/')), traces.map((t) => t.name).join(', '));
});

// ---------------------------------------------------------------- 0.32.2: inside a request, and Next.js's caches

test('a rendered page is a render step holding the fetches it ran, and a cached fetch is a data-cache lookup', { timeout: 60000 }, async () => {
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/deals`)).status, 200);
  const t = await until(() => traces.find((x) => x.name === 'GET /deals' && x.spans.some((s: any) => s.attrs?.system === 'nextjs' && s.attrs?.hit === true)), 'a /deals request with a data-cache hit');
  const render = t.spans.find((s: any) => s.name === 'render' && s.kind === 'function');
  assert.ok(render, JSON.stringify(t.spans.map((s: any) => [s.kind, s.name])));
  const hit = t.spans.find((s: any) => s.attrs?.system === 'nextjs');
  assert.equal(hit.attrs.statement, `GET ${process.env.UPSTREAM}/products`);
  assert.equal(hit.parentId, render.id, 'the lookup is inside the render');
  const live = t.spans.find((s: any) => s.kind === 'http' && /stock/.test(String(s.attrs?.url ?? '')) || (s.kind === 'http' && s.id !== hit.id));
  assert.equal(live?.parentId, render.id, 'the uncached fetch is inside the render');
  assert.ok(!t.spans.some((s: any) => s.attrs?.system === 'nextjs' && /stock/.test(s.attrs.statement)), 'no-store fetches are not lookups');
});

test('ISR: a page served from the page cache says so, and a stale one is regenerated as a job', { timeout: 60000 }, async () => {
  assert.equal((await fetch(`${base}/catalog`)).status, 200);
  await new Promise((r) => setTimeout(r, 2600)); // revalidate: 2
  assert.equal((await fetch(`${base}/catalog`)).status, 200);
  const served = await until(() => traces.find((x) => x.name === 'GET /catalog' && x.spans.some((s: any) => s.name === 'Next.js page cache')), 'a /catalog request from the page cache');
  const mark = served.spans.find((s: any) => s.name === 'Next.js page cache');
  assert.equal(mark.attrs.statement, 'page /catalog');
  assert.equal(mark.attrs.hit, true);
  assert.ok(!served.spans.some((s: any) => s.name === 'render'), 'served from the cache: no render ' + JSON.stringify(traces.filter((x) => /catalog/.test(x.name)).map((x) => [x.name, x.duration, x.spans.map((s: any) => [s.name, s.attrs?.cache, Math.round(s.start), Math.round(s.duration)])])));
  const job = await until(() => traces.find((x) => x.kind === 'job' && x.name === 'revalidate /catalog'), 'the background regeneration');
  assert.equal(job.queue, 'nextjs');
  assert.ok(job.spans.some((s: any) => s.kind === 'http'), 'its fetch');
});

// ---------------------------------------------------------------- 0.32.4: unstable_cache and 'use cache'

test("unstable_cache and 'use cache' calls are lookups that hit or miss, by their function's name", { timeout: 60000 }, async () => {
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/cached`)).status, 200);
  const all = () => traces.filter((x) => x.name === 'GET /cached').flatMap((x) => x.spans.filter((s: any) => s.attrs?.system === 'nextjs').map((s: any) => [s.attrs.statement, s.attrs.hit]));
  await until(() => all().some(([n, h]) => n === "'use cache' getFeatured" && h === true) && all().some(([n, h]) => n === 'unstable_cache [categories]' && h === true) ? true : undefined, `both caches hit: ${JSON.stringify(all())}`);
  const seen = all();
  assert.ok(seen.some(([n, h]) => n === 'unstable_cache [categories]' && h === false) || seen.filter(([n]) => n === 'unstable_cache [categories]').length >= 2, JSON.stringify(seen));
  // The lookups sit inside the render.
  const t = traces.find((x) => x.name === 'GET /cached' && x.spans.some((s: any) => s.attrs?.statement === "'use cache' getFeatured"));
  const render = t.spans.find((s: any) => s.name === 'render');
  assert.ok(render, 'a render step');
  assert.ok(t.spans.filter((s: any) => s.attrs?.system === 'nextjs').every((s: any) => s.parentId === render.id), 'inside the render');
});

test('tRPC in a route handler: procedures by name, a batch split, errors with their code (0.32.7)', { timeout: 60000 }, async () => {
  const input = (v: unknown) => encodeURIComponent(JSON.stringify(v));
  assert.equal((await fetch(`${base}/api/trpc/user.byId?input=${input({ id: 1 })}`)).status, 200);
  assert.equal((await fetch(`${base}/api/trpc/user.byId?input=${input({ id: 0 })}`)).status, 500);
  assert.equal((await fetch(`${base}/api/trpc/user.byId?input=${input({ id: 404 })}`)).status, 404);
  await (await fetch(`${base}/api/trpc/user.byId,post.list?batch=1&input=${input({ 0: { id: 2 }, 1: null })}`)).text();
  const trpc = await until(() => { const t = traces.filter((x) => x.method === 'TRPC'); return t.length >= 5 ? t : undefined; }, 'five tRPC requests');
  assert.deepEqual(trpc.map((t) => `${t.name} ${t.status}`), ['QUERY user.byId 200', 'QUERY user.byId 500', 'QUERY user.byId 404', 'QUERY user.byId 200', 'QUERY post.list 200']);
  assert.ok(!traces.some((t) => t.name.includes('[trpc]')), 'no request is named after the catch-all route');
  const [, failed, missing, b1, b2] = trpc;
  assert.equal(failed.failed, true);
  assert.equal(missing.failed, false);
  assert.ok(b2.duration > b1.duration, 'post.list ends after user.byId');
  assert.ok(b1.spans?.some((s: any) => s.kind === 'trpc' && s.name === 'QUERY user.byId'));
  const err = await until(() => errors.find((e) => e.message === 'users table is locked'), 'the procedure\'s error');
  assert.equal(err.handled, false);
  assert.ok(err.frames?.some((f: any) => /route\.ts/.test(f.file)), `a frame in the route file: ${JSON.stringify(err.frames?.slice(0, 3))}`);
});
