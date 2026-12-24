// tRPC (0.32.7): procedures named after themselves (QUERY user.byId) as TRPC requests, a batch kept as one request per
// procedure, and what a procedure threw recorded with its tRPC code, on Express 5 and Fastify 5 with no setup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireError } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const received = { traces: [] as WireTrace[], errors: [] as WireError[] };
let collector: http.Server;
let collectorUrl = '';
const portOf = (s: { address(): AddressInfo | string | null }): number => (s.address() as AddressInfo).port;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      received.traces.push(...(body.traces || []));
      received.errors.push(...(body.errors || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  collectorUrl = `http://127.0.0.1:${portOf(collector)}`;
});
after(() => { collector.close(); });

test('tRPC on Express and Fastify: procedures by name, batches split, errors with their code', async () => {
  const { default: sdk } = require('../dist/index.js') as { default: Obzerver };
  const obz = sdk.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'trpc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
  // Loaded after init, through the loader the SDK hooks: the adapters first, as an app would.
  const { createExpressMiddleware } = require('@trpc/server/adapters/express') as typeof import('@trpc/server/adapters/express');
  const { fastifyTRPCPlugin } = require('@trpc/server/adapters/fastify') as typeof import('@trpc/server/adapters/fastify');
  const { initTRPC, TRPCError } = require('@trpc/server') as typeof import('@trpc/server');
  const { z } = require('zod') as typeof import('zod');
  const express = require('express') as typeof import('express');
  const Fastify = require('fastify') as typeof import('fastify').default;

  const t = initTRPC.create();
  const router = t.router({
    user: t.router({
      byId: t.procedure.input(z.object({ id: z.number() })).query(async ({ input }) => {
        await sleep(2);
        if (input.id === 0) throw new Error('users database is down');
        if (input.id === 404) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such user' });
        return { id: input.id };
      }),
    }),
    post: t.router({
      list: t.procedure.query(async () => { await sleep(25); return [{ id: 1 }]; }),
      create: t.procedure.input(z.object({ title: z.string().min(1) })).mutation(async ({ input }) => { await sleep(3); return { id: 7, ...input }; }),
    }),
  });

  const app = express();
  app.use('/trpc', createExpressMiddleware({ router }));
  // Calls made on the server (createCaller, as a server component does): steps of the request that made them.
  const createCaller = t.createCallerFactory(router);
  app.get('/dashboard', async (_req, res) => { const caller = createCaller({}); const posts = await caller.post.list(); res.json({ posts }); });
  const ex = await new Promise<http.Server>((r) => { const s = app.listen(0, () => r(s)); });
  const fy = Fastify();
  await fy.register(fastifyTRPCPlugin, { prefix: '/trpc', trpcOptions: { router } });
  await fy.listen({ port: 0, host: '127.0.0.1' });

  const call = async (port: number, pathAndQuery: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/trpc/${pathAndQuery}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await r.text();
    return r.status;
  };
  const input = (v: unknown) => encodeURIComponent(JSON.stringify(v));
  for (const port of [portOf(ex), portOf(fy.server)]) {
    assert.equal(await call(port, `user.byId?input=${input({ id: 1 })}`), 200);
    assert.equal(await call(port, 'post.create', { title: 'hello' }), 200);
    assert.equal(await call(port, `user.byId?input=${input({ id: 404 })}`), 404);
    assert.equal(await call(port, `user.byId?input=${input({ id: 0 })}`), 500);
    assert.equal(await call(port, 'post.create', { title: '' }), 400);
    assert.equal(await call(port, 'nope.missing'), 404);
    // httpBatchLink: two procedures in one request; the slow one ends last.
    await call(port, `user.byId,post.list?batch=1&input=${input({ 0: { id: 1 }, 1: null })}`);
  }
  await (await fetch(`http://127.0.0.1:${portOf(ex)}/dashboard`)).text();
  // httpBatchStreamLink: the same batch, streamed as each procedure finishes (JSON lines).
  const st = await fetch(`http://127.0.0.1:${portOf(ex)}/trpc/post.list,user.byId?batch=1&input=${input({ 0: null, 1: { id: 3 } })}`, { headers: { 'trpc-accept': 'application/jsonl' } });
  assert.equal(st.headers.get('transfer-encoding'), 'chunked');
  await st.text();
  await sleep(50);
  await obz.flush();

  for (const svcPort of [0, 1]) {
    const ts = received.traces.filter((x) => x.kind === 'http').slice(svcPort * 8, svcPort * 8 + 8);
    const names = ts.map((x) => `${x.method} ${x.name} ${x.status}`);
    assert.deepEqual(names, [
      'TRPC QUERY user.byId 200',
      'TRPC MUTATION post.create 200',
      'TRPC QUERY user.byId 404',
      'TRPC QUERY user.byId 500',
      'TRPC MUTATION post.create 400',
      'TRPC GET nope.missing 404',
      'TRPC QUERY user.byId 200',
      'TRPC QUERY post.list 200',
    ], `requests on ${svcPort ? 'Fastify' : 'Express'}`);
    // Each procedure has its own span, named like its request.
    const first = ts[0];
    assert.ok(first.spans?.some((x) => x.kind === 'trpc' && x.name === 'QUERY user.byId'), 'procedure span');
    assert.equal(first.route, 'user.byId');
    // A batch: one request per procedure, each with its own span only and ending with its own procedure.
    const [b1, b2] = ts.slice(6);
    assert.equal(b1.traceId === b2.traceId, false);
    assert.deepEqual(b1.spans!.filter((x) => x.kind === 'trpc').map((x) => x.name), ['QUERY user.byId']);
    assert.deepEqual(b2.spans!.filter((x) => x.kind === 'trpc').map((x) => x.name), ['QUERY post.list']);
    assert.ok(b2.duration > b1.duration, `post.list (${b2.duration}ms) ends after user.byId (${b1.duration}ms)`);
    assert.match(b1.path!, /\/trpc\/user\.byId$/);
    // Each procedure of a batch carries its own input, not the whole batch's.
    assert.equal(decodeURIComponent(b1.request!.query!), 'input={"id":1}');
    assert.equal(decodeURIComponent(b2.request!.query!), 'input=null');
    // Failures: the 500 is unhandled with the app's own error; the 404 and the bad input are handled.
    assert.equal(ts[3].failed, true);
    assert.equal(ts[2].failed, false);
    assert.equal(ts[4].failed, false);
  }
  const page = received.traces.filter((x) => x.kind === 'http')[16];
  assert.equal(page.name, 'GET /dashboard', 'a page that calls a procedure keeps its own name');
  assert.ok(page.spans?.some((x) => x.kind === 'trpc' && x.name === 'QUERY post.list'), 'createCaller: the procedure is a step');
  // The standalone server (adapters/standalone, on node-http).
  const { createHTTPServer } = require('@trpc/server/adapters/standalone') as typeof import('@trpc/server/adapters/standalone');
  const sa = createHTTPServer({ router });
  await new Promise<void>((r) => sa.listen(0, () => r()));
  const saPort = portOf(sa as unknown as http.Server);
  const before = received.traces.length;
  await (await fetch(`http://127.0.0.1:${saPort}/user.byId,post.list?batch=1&input=${input({ 0: { id: 5 }, 1: null })}`)).text();
  await sleep(50); await obz.flush();
  assert.deepEqual(received.traces.slice(before).filter((x) => x.kind === 'http').map((x) => `${x.method} ${x.name}`), ['TRPC QUERY user.byId', 'TRPC QUERY post.list'], 'standalone server');
  sa.close();
  const streamed = received.traces.filter((x) => x.kind === 'http').slice(17, 19);
  assert.deepEqual(streamed.map((x) => x.name), ['QUERY post.list', 'QUERY user.byId']);
  assert.ok(streamed[0].duration > streamed[1].duration, 'streamed: each ends with its own procedure');
  const errs = received.errors.filter((e) => e.traceId);
  const down = errs.filter((e) => e.message === 'users database is down');
  assert.equal(down.length, 2);
  assert.equal(down[0].handled, false);
  assert.ok(down[0].frames?.some((f) => f.file.includes('trpc.test')), 'stack points at the procedure');
  const nf = errs.filter((e) => e.message === 'No such user');
  assert.equal(nf.length, 2);
  assert.equal(nf[0].handled, true);

  ex.close();
  await fy.close();
});
