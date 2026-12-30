import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { generate } from '../dist/seed.js';

type Json = Record<string, any>;

const clean = (n: number, now = Date.now()): IngestPayload => ({
  sdk: { name: '@obzerver/node', version: '0.22.2' },
  service: { id: 'site', version: '1.0.0', instance: 'h:1', frameworks: ['express@5'] },
  traces: Array.from({ length: n }, (_, i) => ({
    traceId: i.toString(16).padStart(32, '0'), spanId: i.toString(16).padStart(16, '0'), parentSpanId: null, kind: 'http', name: 'GET /', method: 'GET', route: '/', path: '/',
    status: 200, ts: now - i * 1000, duration: 20 + (i % 7), userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null,
    attempt: null, sampled: false, spans: [],
  })),
} as unknown as IngestPayload);

test('Simple mode: health, what broke, what changed, what to do', async (t) => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const get = async (url: string) => { const r = await srv.app.inject({ url }); assert.equal(r.statusCode, 200, r.body); return r.json() as Json; };
  const send = (method: 'PUT' | 'POST', url: string, payload?: unknown) => srv.app.inject({ method, url, payload: payload as never });

  await t.test('starts in simple mode and waits for the first app', async () => {
    assert.equal((await get('/api/meta')).defaultMode, 'simple');
    const h = await get('/api/simple');
    assert.equal(h.health, 'no_data');
    assert.deepEqual([h.broke, h.todo], [[], []]);
  });

  await t.test('a quiet, clean app is healthy', async () => {
    const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: clean(60) });
    assert.equal(r.statusCode, 200, r.body);
    const h = await get(`/api/simple?range=${3600e3}`);
    assert.equal(h.health, 'healthy', JSON.stringify(h.broke));
    assert.equal(h.headline, 'Your app is healthy');
    assert.deepEqual(h.vitals.map((v: Json) => v.id), ['working', 'speed', 'traffic', 'server']);
    assert.equal(h.vitals[0].value, '100%');
    assert.deepEqual(h.broke, []);
    // Nothing broken: the only things to do are about getting told and tagging deploys.
    assert.ok(h.todo.every((x: Json) => x.urgency === 'later'));
    assert.ok(h.todo.some((x: Json) => x.id === 'notify'));
  });

  await t.test('the demo: secrets first, then crashes, the bad release and a fix prompt', async () => {
    await generate(srv.ingest, { hours: 6, rpm: 20, flat: true });
    // The demo's leaking login is random; make sure one leak is there.
    const leak = { ...clean(1), service: { id: 'shop-api', version: '1.5.0', instance: 'h:1' }, traces: [], logs: [{ ts: Date.now(), level: 'debug', message: 'login attempt password=Sup3rS3cretValue!', logger: 'AuthService', traceId: null, spanId: null }] };
    assert.equal((await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: leak })).statusCode, 200);
    const h = await get(`/api/simple?range=${6 * 3600e3}`);
    assert.equal(h.health, 'broken');
    assert.equal(h.broke[0].kind, 'secret');
    assert.match(h.broke[0].title, /^A password is being written to your logs$/);
    const crash = h.broke.find((b: Json) => b.kind === 'error' && /TypeError/.test(b.title));
    assert.ok(crash, 'the checkout TypeError is listed');
    assert.ok(crash.executionId, 'with an execution for the fix prompt');
    const prompt = (await get(`/api/executions/${crash.executionId}/prompt`)).prompt as string;
    assert.match(prompt, /TypeError/);
    const release = h.changed.find((c: Json) => c.kind === 'release' && /1\.5\.0/.test(c.title));
    assert.ok(release && release.tone === 'bad', JSON.stringify(h.changed));
    assert.match(release.detail, /^Made things worse/);
    assert.equal(h.todo[0].title, 'Stop logging a password');
    // 1.5.1 (the canary) came after the bad release, so rolling back is no longer the advice; it fixed the TypeError.
    assert.ok(!h.todo.some((x: Json) => x.title === 'Roll back shop-api to 1.4.0'));
    // How sure it is depends on the canary's traffic (the demo is quieter at night and on weekends): never "still happening".
    const fix = ((await get(`/api/errors/${crash.id.replace(/^error:/, '')}/fixes`)) as Json[]).find((f) => f.version === '1.5.1');
    assert.ok(!fix || ['fixed', 'too_early', 'not_enough_data'].includes(fix.verdict), fix?.reason);
    if (fix?.verdict === 'fixed') assert.deepEqual(crash.badge, { text: 'Fixed in 1.5.1', tone: 'good' });
    else assert.notEqual(crash.badge?.tone, 'bad');
    assert.ok(h.todo.length <= 5 && h.todo.every((x: Json) => x.steps.length > 0));
    assert.ok(h.suggestions.length >= 4 && h.suggestions.length <= 6);
    // Releases: the bad one first for its app, with a before/after and what to do.
    const rels = (await (async () => { const r = await srv.app.inject({ url: `/api/simple/releases?range=${6 * 3600e3}` }); return r.json() as Json[]; })());
    const bad = rels.find((r) => r.service === 'shop-api' && r.version === '1.5.0')!;
    assert.ok(!bad.latest);
    assert.deepEqual([bad.verdict, bad.label, bad.tone], ['regression', 'Made things worse', 'bad']);
    assert.equal(bad.compare.find((c: Json) => c.label === 'Requests failing').tone, 'bad');
    assert.ok(bad.newErrors.some((e: Json) => e.class === 'TypeError'));
    assert.match(bad.advice[0], /^A later version replaced it/);
    const first = rels.find((r) => r.service === 'shop-api' && r.version === '1.4.0')!;
    assert.deepEqual([first.latest, first.verdict, first.newErrors.length, first.advice], [false, 'baseline', 0, null]);
    assert.equal(release.link, '/releases?release=shop-api%401.5.0');
    // No jargon in the headline numbers.
    assert.ok(h.vitals.every((v: Json) => !/p95|5xx|rpm/i.test(`${v.label} ${v.note}`)));
  });

  await t.test('alert switches and where to send them', async () => {
    const a = await get('/api/simple/alerts');
    const on = Object.fromEntries(a.presets.map((p: Json) => [p.id, p.enabled]));
    assert.deepEqual(on, { attack: true, down: true, errors: true, slow: true, new_error: true, secret: true, llm_errors: false, llm_cost: false, jobs: false }, 'the demo makes LLM calls: its switch is offered');
    assert.equal(a.emailReady, false);
    assert.equal((await send('POST', '/api/simple/alerts/test')).statusCode, 400, 'nothing to test without a channel');

    let r = await send('PUT', '/api/simple/alerts', { presets: { jobs: true, slow: false } });
    assert.equal(r.statusCode, 200, r.body);
    const after = Object.fromEntries((r.json() as Json).presets.map((p: Json) => [p.id, p.enabled]));
    assert.equal(after.jobs, true);
    assert.equal(after.slow, false);
    const rules = (await get('/api/alerts')).rules as Json[];
    assert.equal(rules.find((x) => x.type === 'job_failure_rate')?.params.preset, 'jobs');

    assert.equal((await send('PUT', '/api/simple/alerts', { channels: { slack: 'http://not-https' } })).statusCode, 400);
    assert.equal((await send('PUT', '/api/simple/alerts', { channels: { email: 'nope' } })).statusCode, 400);
    r = await send('PUT', '/api/simple/alerts', { channels: { slack: 'https://hooks.slack.com/services/T/B/x' } });
    assert.equal((r.json() as Json).channels.slack, 'https://hooks.slack.com/services/T/B/x');
    const enabled = ((await get('/api/alerts')).rules as Json[]).filter((x) => x.enabled && ['silence', 'error_rate', 'new_error_group', 'secret_leak', 'job_failure_rate'].includes(x.type));
    assert.ok(enabled.length >= 5 && enabled.every((x) => x.channels.some((c: Json) => c.type === 'slack') && x.channels.some((c: Json) => c.type === 'inapp')));
    // Clearing it removes Slack and keeps the dashboard.
    r = await send('PUT', '/api/simple/alerts', { channels: { slack: '' } });
    assert.equal((r.json() as Json).channels.slack, '');
  });

  await t.test('MCP get_health answers the same questions', async () => {
    const token = (await send('POST', '/api/settings/mcp-token')).json().token as string;
    const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_health', arguments: { minutes: 360 } } } });
    const h = JSON.parse((r.json() as Json).result.content[0].text) as Json;
    assert.equal(h.health, 'broken');
    assert.equal(h.timeline, undefined);
    assert.ok(Array.isArray(h.todo));
  });
  await srv.app.close();
});

test('OBZERVER_DASHBOARD_MODE=advanced starts visitors in Advanced', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, port: 0, dashboardMode: 'advanced' });
  assert.equal((await srv.app.inject({ url: '/api/meta' })).json().defaultMode, 'advanced');
  await srv.app.close();
});
