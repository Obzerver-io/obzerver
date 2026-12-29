import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';
import { generate } from '../dist/seed.js';
import { runAutoIncidents } from '../dist/status.js';
import net from 'node:net';

type Json = Record<string, any>;

test('collector, API, alerts, issues and MCP', async (t) => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k_test', alertIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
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
      sdk: { name: '@obzerver/node', version: '0.22.2' },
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
    const r = await send('POST', '/v1/ingest', zlib.gzipSync(JSON.stringify(payload)), { 'x-obzerver-key': 'k_test', 'content-type': 'application/json', 'content-encoding': 'gzip' });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json().accepted, { traces: 1, spans: 1, errors: 1, logs: 1, runtime: 0, metrics: 0 });
    await new Promise((res) => setImmediate(res));
    const events = (await get('/api/alerts/events')).json() as unknown as Json[];
    assert.ok(events.some((e) => e.rule === 'New error group'), 'new error group alert fired');
  });

  await t.test('demo history powers every read endpoint', async () => {
    await generate(srv.ingest, { hours: 6, rpm: 20, flat: true });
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
    const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token as string;
    assert.equal((await send('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' })).status, 401);
    const call = (body: unknown) => send('POST', '/mcp', body, { authorization: `Bearer ${token}` });
    const init = (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.serverInfo.name, 'obzerver');
    assert.equal(init.result.serverInfo.version, '0.32.14');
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

  await t.test('email alerts through SMTP', async () => {
    const mails: string[] = [];
    const smtp = net.createServer((sock) => {
      let data = false;
      let buf = '';
      sock.write('220 fake ESMTP\r\n');
      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        if (data) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mails.push(buf.slice(0, end));
          buf = buf.slice(end + 5);
          data = false;
          sock.write('250 queued\r\n');
        }
        let i;
        while (!data && (i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          const cmd = line.slice(0, 4).toUpperCase();
          if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 fake\r\n');
          else if (cmd === 'DATA') { data = true; sock.write('354 go\r\n'); }
          else if (cmd === 'QUIT') { sock.end('221 bye\r\n'); }
          else sock.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((r) => smtp.listen(0, r));
    const port = (smtp.address() as AddressInfo).port;
    assert.equal((await get('/api/settings')).json().email.configured, false);
    assert.equal((await send('PUT', '/api/settings/email', { smtpUrl: 'http://nope' })).status, 400);
    assert.equal((await send('PUT', '/api/settings/email', { smtpUrl: `smtp://bot:secret@127.0.0.1:${port}`, from: 'Alerts <alerts@acme.io>' })).status, 200);
    const email = (await get('/api/settings')).json().email;
    assert.equal(email.configured, true);
    assert.ok(!String(email.smtp).includes('secret'), 'password is masked');
    assert.equal((await send('POST', '/api/settings/email/test', { to: 'not-an-email' })).status, 400);
    assert.equal((await send('POST', '/api/settings/email/test', { to: 'ops@acme.io' })).status, 200);
    const { id } = (await send('POST', '/api/alerts', { name: 'mailed', type: 'cpu', params: { threshold: 1e9 }, channels: [{ type: 'inapp' }, { type: 'email', to: 'ops@acme.io, oncall@acme.io' }] })).json();
    const res = (await send('POST', `/api/alerts/${id}/test`)).json();
    assert.ok((res.deliveries as Json[]).some((d) => d.type === 'email' && d.ok), JSON.stringify(res.deliveries));
    assert.equal(mails.length, 2);
    assert.match(mails[1], /oncall@acme\.io/);
    assert.match(mails[1], /Subject: \[TEST\] mailed/);
    smtp.close();
  });

  await t.test('SLOs: budget, history and burn-rate alerts', async () => {
    assert.equal((await send('POST', '/api/slos', { name: 'x', target: 100 })).status, 400);
    const { id } = (await send('POST', '/api/slos', { name: 'Checkout availability', service: 'shop-api', operation: 'POST /checkout', target: 99.9, windowDays: 1 })).json();
    const list = (await get('/api/slos')).json() as unknown as Json[];
    const s = list.find((x) => x.slo.id === id)!;
    assert.ok(s.total > 0 && s.bad > 0, 'counts events in the window');
    assert.ok(s.sli < 99.9 && s.budgetRemaining < 0, 'the seeded coupon bug spends the 99.9% budget');
    assert.equal(s.state, 'exhausted');
    const detail = (await get(`/api/slos/${id}`)).json();
    assert.equal(detail.rules.length, 2, 'fast and slow burn rules created');
    assert.ok(detail.history.points.length >= 24 && detail.history.points.some((p: Json) => p.total > 0));
    // Burn alerts: a fresh burst of failures (inside both the 1h and 5m windows) must fire the fast burn rule.
    const t0 = Date.now() - 2 * 60000;
    srv.ingest({
      service: { id: 'slo-api', version: '1', instance: 's:1' },
      traces: Array.from({ length: 40 }, (_, i) => ({
        traceId: `${i}`.padStart(32, 'c'), spanId: 'd'.repeat(16), parentSpanId: null, kind: 'http' as const, name: 'GET /pay', method: 'GET', route: '/pay', path: '/pay',
        status: i % 4 ? 200 : 500, ts: t0 + i * 1000, duration: 5, userId: null, failed: i % 4 === 0, errorClass: null, fingerprint: null, errorMessage: null,
        queue: null, queueWait: null, attempt: null, sampled: false,
      })),
    });
    const burn = (await send('POST', '/api/slos', { name: 'Pay', service: 'slo-api', target: 99.9, windowDays: 30 })).json();
    await send('POST', '/api/alerts/evaluate');
    const after = (await get(`/api/slos/${burn.id}`)).json();
    assert.ok((after.rules as Json[]).some((r) => r.state === 'firing' && r.params.speed === 'fast'), 'fast burn-rate alert fires');
    assert.ok((after.events as Json[]).length > 0);
    await send('DELETE', `/api/slos/${burn.id}`);
    await send('DELETE', `/api/slos/${id}`);
    const rules = (await get('/api/alerts')).json().rules as Json[];
    assert.ok(!rules.some((r) => r.type === 'slo_burn' && r.params.sloId === id), 'burn rules removed with the SLO');
  });

  await t.test('status pages: live status, public view, incidents, auto incidents', async () => {
    assert.equal((await send('POST', '/api/status-pages', { title: '' })).status, 400);
    const { id } = (await send('POST', '/api/status-pages', {
      title: 'Acme Status', description: 'Live status of Acme services',
      components: [{ name: 'Checkout', service: 'shop-api', operation: 'POST /checkout' }, { name: 'Billing', service: 'billing' }, { name: 'Edge', service: 'edge-api' }],
    })).json();
    const page = (await get(`/api/status-pages/${id}`)).json();
    assert.equal(page.page.slug, 'acme-status');
    assert.equal(page.components.length, 3);
    assert.equal(page.components[0].days.length, 90);
    assert.equal((await send('POST', '/api/status-pages', { title: 'Acme Status' })).status, 400, 'slug must be unique');

    const pub = await get('/api/public/status/acme-status');
    assert.equal(pub.status, 200);
    assert.ok(!pub.body.includes('shop-api') && !pub.body.includes('/checkout'), 'public view hides services and routes');
    const html = await app.inject({ url: '/status/acme-status' });
    assert.equal(html.statusCode, 200);
    assert.match(html.body, /Acme Status/);
    assert.match(String(html.headers['content-type']), /text\/html/);

    const compId = page.components[1].id as string;
    const inc = (await send('POST', `/api/status-pages/${id}/incidents`, { title: 'Invoices delayed', impact: 'major', components: [compId], message: 'Looking into it' })).json();
    let pv = (await get('/api/public/status/acme-status')).json();
    assert.equal(pv.components[1].status, 'partial_outage', 'a declared incident raises the component status');
    assert.equal(pv.incidents[0].title, 'Invoices delayed');
    await send('PATCH', `/api/incidents/${inc.id}`, { status: 'resolved', message: 'Fixed' });
    pv = (await get('/api/public/status/acme-status')).json();
    assert.equal(pv.incidents[0].status, 'resolved');
    assert.equal(pv.incidents[0].updates[0].text, 'Fixed');

    // Auto incident: a burst of failures on edge-api opens one, healthy traffic resolves it.
    const now = Date.now();
    const burst = (ts: number, failing: boolean): IngestPayload => ({
      service: { id: 'edge-api', version: '1', instance: 'e:1' },
      traces: Array.from({ length: 20 }, (_, i) => ({
        traceId: `${i}`.padStart(32, failing ? 'f' : 'a'), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http' as const, name: 'GET /', method: 'GET', route: '/', path: '/',
        status: failing && i % 2 ? 503 : 200, ts: ts + i, duration: 5, userId: null, failed: failing && i % 2 === 1, errorClass: null, fingerprint: null, errorMessage: null,
        queue: null, queueWait: null, attempt: null, sampled: false,
      })),
    });
    srv.ingest(burst(now - 60000, true));
    runAutoIncidents(srv.db, now);
    let incidents = (await get(`/api/status-pages/${id}`)).json().incidents as Json[];
    // Only the Edge component is asserted on: the seeded shop traffic can legitimately trip Checkout too.
    const edgeId = (page.components as Json[]).find((c) => c.name === 'Edge')!.id as string;
    const onEdge = (list: Json[]) => list.filter((i) => i.auto && (i.components as string[]).includes(edgeId));
    const auto = onEdge(incidents)[0];
    assert.ok(auto && auto.status !== 'resolved' && auto.impact === 'critical', 'auto incident opened for a 50% failure rate');
    runAutoIncidents(srv.db, now);
    assert.equal(onEdge((await get(`/api/status-pages/${id}`)).json().incidents as Json[]).length, 1, 'no duplicate auto incidents');
    srv.ingest(burst(now + 15 * 60000, false));
    runAutoIncidents(srv.db, now + 16 * 60000);
    incidents = (await get(`/api/status-pages/${id}`)).json().incidents as Json[];
    assert.equal(onEdge(incidents)[0].status, 'resolved', 'auto incident resolves when traffic is healthy');
    // A manual incident already covering the component suppresses a new automatic one.
    const edge = (page.page.components as Json[]).find((c) => c.name === 'Edge')!;
    await send('POST', `/api/status-pages/${id}/incidents`, { title: 'Edge maintenance', impact: 'minor', components: [edge.id], message: 'Looking into it' });
    srv.ingest(burst(now + 30 * 60000, true));
    runAutoIncidents(srv.db, now + 31 * 60000);
    incidents = (await get(`/api/status-pages/${id}`)).json().incidents as Json[];
    assert.equal(onEdge(incidents).filter((i) => i.status !== 'resolved').length, 0, 'no auto incident on top of a manual one');

    await send('PUT', `/api/status-pages/${id}`, { title: 'Acme Status', published: false, components: page.page.components });
    assert.equal((await get('/api/public/status/acme-status')).status, 404, 'unpublished pages are not public');
  });

  await t.test('public status endpoints bypass the dashboard password', async () => {
    const locked = await createServer({ dbFile: ':memory:', password: 'pw', port: 0 });
    assert.equal((await locked.app.inject({ url: '/api/status-pages' })).statusCode, 401);
    assert.equal((await locked.app.inject({ url: '/api/public/status/none' })).statusCode, 404);
    await locked.app.close();
  });

  await t.test('healthz works without the password and empty env vars count as unset', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { OBZERVER_RETENTION_DAYS: '', OBZERVER_PASSWORD: '', OBZERVER_PUBLIC_URL: '', OBZERVER_DEFAULT_KEY: '' });
    try {
      const s = await createServer({ dbFile: ':memory:', port: 0 });
      assert.equal(s.config.retentionDays, 7, 'empty OBZERVER_RETENTION_DAYS falls back to 7, not 0');
      assert.equal(s.config.password, '');
      assert.equal(s.config.publicUrl, null);
      await s.app.close();
      process.env.OBZERVER_RETENTION_DAYS = 'abc';
      const s2 = await createServer({ dbFile: ':memory:', port: 0 });
      assert.equal(s2.config.retentionDays, 7, 'invalid retention falls back to 7');
      await s2.app.close();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
    const locked = await createServer({ dbFile: ':memory:', password: 'pw', port: 0 });
    const h = await locked.app.inject({ url: '/healthz' });
    assert.equal(h.statusCode, 200);
    assert.deepEqual([h.json().ok, h.json().version], [true, '0.32.14']);
    await locked.app.close();
  });

  await app.close();
});

test('0.22.1: the address apps send to: the public URL, or what the request came in on, never "undefined"', async () => {
  const { originOf } = await import('../dist/server.js');
  assert.equal(originOf({ protocol: 'https', host: 'obz.example.com', headers: {} }, 'https://obz.example.com/'), 'https://obz.example.com', 'OBZERVER_PUBLIC_URL first, without its trailing slash');
  assert.equal(originOf({ protocol: 'https', host: 'obz.example.com', headers: {} }, null), 'https://obz.example.com');
  assert.equal(originOf({ protocol: 'https', headers: { ':authority': 'h2.example.com' } }, null), 'https://h2.example.com', "HTTP/2's :authority");
  assert.equal(originOf({ protocol: 'https', headers: { host: 'a.example.com, b' } }, null), 'https://a.example.com');
  assert.equal(originOf({ protocol: 'https', headers: {} }, null), null, 'no host anywhere: none (the dashboard uses its own address)');
  assert.equal(originOf({ protocol: 'https', host: 'undefined', headers: {} }, null), null);
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, password: 'off' });
  const s = (await srv.app.inject({ url: '/api/settings', headers: { host: 'obz.local:4319' } })).json();
  assert.equal(s.endpoint, 'http://obz.local:4319');
  assert.equal(s.mcp.url, 'http://obz.local:4319/mcp');
  await srv.app.close();
});
