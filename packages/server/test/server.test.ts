import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@tracebeam/node/protocol';
import { createServer } from '../dist/server.js';
import { generate } from '../dist/seed.js';

type Json = Record<string, any>;

test('collector, API, alerts, issues and MCP', async (t) => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k_test', alertIntervalMs: 1e9, port: 0 });
  const { app } = srv;
  const get = async (url: string) => { const r = await app.inject({ url }); return { status: r.statusCode, json: () => r.json() as Json, body: r.body }; };
  const send = async (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers?: Record<string, string>) => {
    const r = await app.inject({ method, url, payload: payload as never, headers });
    return { status: r.statusCode, json: () => r.json() as Json, headers: r.headers, body: r.body };
  };

  await t.test('rejects telemetry without a valid key', async () => {
    assert.equal((await send('POST', '/v1/ingest', { service: { id: 'x' } })).status, 401);
  });

  await t.test('accepts gzipped SDK payloads', async () => {
    const now = Date.now();
    const payload: IngestPayload = {
      sdk: { name: '@tracebeam/node', version: '2.0.0' },
      service: { id: 'api', version: '1.0.0', instance: 'h:1', frameworks: ['express@5'] },
      traces: [{
        traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /x', method: 'GET', route: '/x', path: '/x', status: 500, ts: now, duration: 12,
        userId: null, failed: true, errorClass: 'Error', fingerprint: 'fp1', errorMessage: 'bad', queue: null, queueWait: null, attempt: null, sampled: true,
        spans: [
          { id: 'b'.repeat(16), parentId: null, name: 'GET /x', kind: 'request', start: 0, duration: 12, self: 2 },
          { id: 'c'.repeat(16), parentId: 'b'.repeat(16), name: 'SELECT t', kind: 'db', start: 1, duration: 10, self: 10, attrs: { system: 'postgres', statement: 'SELECT * FROM t WHERE id = ?' } },
        ],
      }],
      errors: [{ ts: now, class: 'Error', message: 'bad', stack: '', frames: [], fingerprint: 'fp1', status: 500, handled: false, code: null, traceId: 'a'.repeat(32), operation: 'GET /x' }],
      logs: [{ ts: now, level: 'error', message: 'bad thing', logger: null, traceId: 'a'.repeat(32), spanId: null }],
    };
    const r = await send('POST', '/v1/ingest', zlib.gzipSync(JSON.stringify(payload)), { 'x-tracebeam-key': 'k_test', 'content-type': 'application/json', 'content-encoding': 'gzip' });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json().accepted, { traces: 1, spans: 1, errors: 1, logs: 1, runtime: 0, metrics: 0 });
    await new Promise((res) => setImmediate(res));
    const events = (await get('/api/alerts/events')).json() as unknown as Json[];
    assert.ok(events.some((e) => e.rule === 'New error group'), 'new error group alert fired');
  });

  await t.test('demo history powers every read endpoint', async () => {
    await generate(srv.ingest, { hours: 6, rpm: 20 });
    const q = `?range=${6 * 3600e3}`;
    for (const url of ['/api/meta', `/api/overview${q}`, `/api/operations${q}`, `/api/operations${q}&kind=job`, `/api/traces${q}`, `/api/errors${q}`, `/api/logs${q}`,
      `/api/functions${q}`, `/api/queries${q}`, `/api/outbound${q}`, `/api/users${q}`, `/api/runtime${q}`, `/api/metrics${q}`, '/api/releases', `/api/map${q}`, '/api/alerts', '/api/issues', '/api/settings']) {
      const r = await get(url);
      assert.equal(r.status, 200, `${url}: ${r.body.slice(0, 200)}`);
    }
    const ops = (await get(`/api/operations${q}`)).json() as unknown as Json[];
    assert.ok(ops.find((o) => o.name === 'POST /checkout'));
    const op = (await get(`/api/operation${q}&name=${encodeURIComponent('POST /checkout')}&service=shop-api&filter=failed`)).json();
    assert.ok(op.executions.length > 0);
    const ex = (await get(`/api/executions/${op.executions[0].id}`)).json();
    assert.ok(ex.waterfall.spans.length > 1 && ex.errors.length > 0);
    assert.match((await get(`/api/executions/${op.executions[0].id}/prompt`)).json().prompt, /## Error/);
    assert.equal((await get('/api/releases/shop-api/1.5.0')).json().verdict, 'regression');
  });

  await t.test('alert rules evaluate and transition', async () => {
    const r = await send('POST', '/api/alerts', { name: 'any traffic', type: 'throughput', params: { op: '>', threshold: 0.001, windowMin: 600 }, channels: [{ type: 'inapp' }], create_issue: true });
    assert.equal(r.status, 200);
    assert.equal((await send('POST', '/api/alerts', { type: 'nonsense' })).status, 400);
    await send('POST', '/api/alerts/evaluate');
    const rules = (await get('/api/alerts')).json().rules as Json[];
    assert.equal(rules.find((x) => x.name === 'any traffic')!.state, 'firing');
    const issues = (await get('/api/issues')).json() as unknown as Json[];
    assert.ok(issues.some((i) => i.title === 'Alert: any traffic'), 'alert opened an issue');
  });

  await t.test('issue lifecycle and fix verification', async () => {
    const { id } = (await send('POST', '/api/issues', { title: 'coupon crash', sourceType: 'error', sourceRef: 'a1c0ffee00000001', service: 'shop-api' })).json();
    await send('PATCH', `/api/issues/${id}`, { status: 'resolved' });
    const issue = (await get(`/api/issues/${id}`)).json();
    assert.equal(issue.status, 'verifying');
    assert.equal(issue.incident?.introducedIn, '1.5.0');
    assert.equal((await get(`/api/issues/${id}/verify?version=1.5.0`)).json().verdict, 'not_fixed');
  });

  await t.test('MCP: auth, initialize, tools/list, tools/call', async () => {
    const token = (await get('/api/settings')).json().mcp.token as string;
    assert.equal((await send('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 401);
    const call = (body: unknown) => send('POST', '/mcp', body, { authorization: `Bearer ${token}` });
    const init = (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.serverInfo.name, 'tracebeam');
    assert.equal(init.result.serverInfo.version, '2.0.0');
    assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const tools = (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools as Json[];
    assert.ok(tools.length >= 20 && tools.every((x) => x.annotations.readOnlyHint));
    const groups = (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_error_groups', arguments: { minutes: 600 } } })).json();
    const list = JSON.parse(groups.result.content[0].text as string) as Json[];
    assert.ok(list.some((g) => g.class === 'TypeError'));
    assert.ok((await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_everything' } })).json().error);
    assert.equal((await get('/mcp')).status, 405);
  });

  await t.test('password protection', async () => {
    const locked = await createServer({ dbFile: ':memory:', password: 'pw', port: 0 });
    assert.equal((await locked.app.inject({ url: '/api/meta' })).statusCode, 401);
    const login = await locked.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'pw' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    assert.equal((await locked.app.inject({ url: '/api/meta', headers: { cookie } })).statusCode, 200);
    assert.equal((await locked.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'nope' } })).statusCode, 401);
    await locked.app.close();
  });

  await t.test('webhook delivery', async () => {
    const got: Json[] = [];
    const hook = http.createServer((req, res) => { let b = ''; req.on('data', (c: Buffer) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b) as Json); res.end('ok'); }); });
    await new Promise<void>((r) => hook.listen(0, r));
    const port = (hook.address() as AddressInfo).port;
    const { id } = (await send('POST', '/api/alerts', { name: 'hooked', type: 'cpu', params: { threshold: 1e9 }, channels: [{ type: 'inapp' }, { type: 'webhook', url: `http://127.0.0.1:${port}/x` }] })).json();
    const res = (await send('POST', `/api/alerts/${id}/test`)).json();
    assert.ok((res.deliveries as Json[]).some((d) => d.type === 'webhook' && d.ok));
    assert.equal(got[0].rule.name, 'hooked');
    hook.close();
  });

  await app.close();
});
