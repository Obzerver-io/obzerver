import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import http from 'node:http';
import { createServer } from '../src/server.js';
import { generate } from '../src/seed.js';

test('collector, API, alerts, issues and MCP', async (t) => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k_test', alertIntervalMs: 1e9, port: 0 });
  const { app } = srv;
  const inject = (o) => app.inject(o);

  await t.test('rejects telemetry without a valid key', async () => {
    const r = await inject({ method: 'POST', url: '/v1/ingest', payload: { service: { id: 'x' } } });
    assert.equal(r.statusCode, 401);
  });

  await t.test('accepts gzipped SDK payloads', async () => {
    const now = Date.now();
    const payload = {
      sdk: { name: '@tracebeam/node', version: '0.1.0' },
      service: { id: 'api', version: '1.0.0', instance: 'h:1', frameworks: ['express@5'] },
      traces: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), kind: 'http', name: 'GET /x', method: 'GET', route: '/x', status: 500, ts: now, duration: 12, failed: true, errorClass: 'Error', fingerprint: 'fp1', sampled: true,
        spans: [{ id: 'b'.repeat(16), parentId: null, name: 'GET /x', kind: 'request', start: 0, duration: 12, self: 2 }, { id: 'c'.repeat(16), parentId: 'b'.repeat(16), name: 'SELECT t', kind: 'db', start: 1, duration: 10, self: 10, attrs: { system: 'postgres', statement: 'SELECT * FROM t WHERE id = ?' } }] }],
      errors: [{ ts: now, class: 'Error', message: 'bad', fingerprint: 'fp1', frames: [], handled: false, traceId: 'a'.repeat(32), operation: 'GET /x' }],
      logs: [{ ts: now, level: 'error', message: 'bad thing', traceId: 'a'.repeat(32) }],
    };
    const r = await inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-tracebeam-key': 'k_test', 'content-type': 'application/json', 'content-encoding': 'gzip' }, payload: zlib.gzipSync(JSON.stringify(payload)) });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().accepted, { traces: 1, spans: 1, errors: 1, logs: 1, runtime: 0, metrics: 0 });
    const ev = (await inject({ url: '/api/alerts/events' })).json();
    assert.ok(ev.some((e) => e.rule === 'New error group'), 'new error group alert fired');
  });

  await t.test('demo history powers every read endpoint', async () => {
    await generate(srv.ingest, { hours: 3, rpm: 20 });
    const q = `?range=${3 * 3600e3}`;
    for (const url of ['/api/meta', `/api/overview${q}`, `/api/operations${q}`, `/api/operations${q}&kind=job`, `/api/traces${q}`, `/api/errors${q}`, `/api/logs${q}`,
      `/api/functions${q}`, `/api/queries${q}`, `/api/outbound${q}`, `/api/users${q}`, `/api/runtime${q}`, `/api/metrics${q}`, '/api/releases', `/api/map${q}`, '/api/alerts', '/api/issues', '/api/settings']) {
      const r = await inject({ url });
      assert.equal(r.statusCode, 200, `${url}: ${r.body.slice(0, 200)}`);
    }
    const ops = (await inject({ url: `/api/operations${q}` })).json();
    const checkout = ops.find((o) => o.name === 'POST /checkout');
    const op = (await inject({ url: `/api/operation${q}&name=${encodeURIComponent(checkout.name)}&service=shop-api&filter=failed` })).json();
    assert.ok(op.executions.length > 0);
    const ex = (await inject({ url: `/api/executions/${op.executions[0].id}` })).json();
    assert.ok(ex.waterfall.spans.length > 1 && ex.errors.length > 0);
    const prompt = (await inject({ url: `/api/executions/${op.executions[0].id}/prompt` })).json().prompt;
    assert.match(prompt, /## Error/);
    const rel = (await inject({ url: '/api/releases/shop-api/1.5.0' })).json();
    assert.equal(rel.verdict, 'regression');
  });

  await t.test('alert rules evaluate and transition', async () => {
    const r = await inject({ method: 'POST', url: '/api/alerts', payload: { name: 'any traffic', type: 'throughput', params: { op: '>', threshold: 0.001, windowMin: 600 }, channels: [{ type: 'inapp' }], create_issue: true } });
    assert.equal(r.statusCode, 200);
    await inject({ method: 'POST', url: '/api/alerts/evaluate' });
    const rules = (await inject({ url: '/api/alerts' })).json().rules;
    assert.equal(rules.find((x) => x.name === 'any traffic').state, 'firing');
    const issues = (await inject({ url: '/api/issues' })).json();
    assert.ok(issues.some((i) => i.title === 'Alert: any traffic'), 'alert opened an issue');
  });

  await t.test('issue lifecycle and fix verification', async () => {
    const { id } = (await inject({ method: 'POST', url: '/api/issues', payload: { title: 'coupon crash', sourceType: 'error', sourceRef: 'a1c0ffee00000001', service: 'shop-api' } })).json();
    await inject({ method: 'PATCH', url: `/api/issues/${id}`, payload: { status: 'resolved' } });
    const issue = (await inject({ url: `/api/issues/${id}` })).json();
    assert.equal(issue.status, 'verifying');
    assert.ok(issue.incident && issue.incident.introducedIn === '1.5.0');
    const v = (await inject({ url: `/api/issues/${id}/verify?version=1.5.0` })).json();
    assert.equal(v.verdict, 'not_fixed');
  });

  await t.test('MCP: auth, initialize, tools/list, tools/call', async () => {
    const token = (await inject({ url: '/api/settings' })).json().mcp.token;
    const bad = await inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    assert.equal(bad.statusCode, 401);
    const call = (body) => inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: body });
    const init = (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.serverInfo.name, 'tracebeam');
    assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode, 202);
    const tools = (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json().result.tools;
    assert.ok(tools.length >= 20 && tools.every((x) => x.annotations.readOnlyHint));
    const groups = (await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_error_groups', arguments: { minutes: 600 } } })).json();
    const list = JSON.parse(groups.result.content[0].text);
    assert.ok(list.some((g) => g.class === 'TypeError'));
    const unknown = (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_everything' } })).json();
    assert.ok(unknown.error);
    assert.equal((await inject({ method: 'GET', url: '/mcp' })).statusCode, 405);
  });

  await t.test('password protection', async () => {
    const locked = await createServer({ dbFile: ':memory:', password: 'pw', port: 0 });
    assert.equal((await locked.app.inject({ url: '/api/meta' })).statusCode, 401);
    const login = await locked.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'pw' } });
    const cookie = login.headers['set-cookie'].split(';')[0];
    assert.equal((await locked.app.inject({ url: '/api/meta', headers: { cookie } })).statusCode, 200);
    assert.equal((await locked.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'nope' } })).statusCode, 401);
    await locked.app.close();
  });

  await t.test('webhook delivery', async () => {
    const got = [];
    const hook = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
    await new Promise((r) => hook.listen(0, r));
    const { id } = (await inject({ method: 'POST', url: '/api/alerts', payload: { name: 'hooked', type: 'cpu', params: { threshold: 1e9 }, channels: [{ type: 'inapp' }, { type: 'webhook', url: `http://127.0.0.1:${hook.address().port}/x` }] } })).json();
    const res = (await inject({ method: 'POST', url: `/api/alerts/${id}/test` })).json();
    assert.ok(res.deliveries.some((d) => d.type === 'webhook' && d.ok));
    assert.equal(got[0].rule.name, 'hooked');
    hook.close();
  });

  await app.close();
});
