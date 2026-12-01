import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let seq = 0;
const batch = (service: string, environment: string, n: number, opts: { failed?: number; log?: string } = {}) => ({
  sdk: { name: '@obzerver/node', version: '0.18.4-alpha02' },
  service: { id: service, version: '1.0.0', instance: `${service}-${environment}:1`, environment },
  traces: Array.from({ length: n }, (_, i) => {
    const id = (++seq).toString(16).padStart(32, '0');
    const failed = i < (opts.failed ?? 0);
    return {
      traceId: id, spanId: id.slice(16), parentSpanId: null, kind: 'http', name: `GET /${environment}`, method: 'GET', route: `/${environment}`, path: `/${environment}`,
      status: failed ? 500 : 200, ts: Date.now() - i * 1000, duration: 10 + i, userId: null, failed, errorClass: failed ? 'Boom' : null,
      fingerprint: failed ? `fp_${environment}` : null, errorMessage: failed ? `boom in ${environment}` : null, queue: null, queueWait: null, attempt: null, sampled: false, spans: [],
    };
  }),
  errors: Array.from({ length: opts.failed ?? 0 }, () => ({ ts: Date.now(), class: 'Boom', message: `boom in ${environment}`, fingerprint: `fp_${environment}`, handled: false, operation: `GET /${environment}` })),
  logs: opts.log ? [{ ts: Date.now(), level: 'info', message: opts.log }] : [],
  runtime: [{ ts: Date.now(), cpu: environment === 'staging' ? 3 : 40, rss: 1e8, heapUsed: 5e7, heapTotal: 8e7 }],
});

test('every view filters by environment, and apps can report from several', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-env-')), 'o.db');
  const srv = await createServer({ dbFile: file, defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  const send = async (p: unknown) => assert.equal((await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: p as never })).statusCode, 200);
  await send(batch('shop', 'production', 5, { failed: 2, log: 'prod line' }));
  await send(batch('shop', 'staging', 3, { log: 'staging line' }));
  await send(batch('billing', 'staging', 4));
  const get = async (url: string) => (await srv.app.inject({ url })).json() as Json;

  const meta = await get('/api/meta');
  const envs = Object.fromEntries(meta.environments.map((e: Json) => [e.id, e.services.sort()]));
  assert.deepEqual(envs, { production: ['shop'], staging: ['billing', 'shop'] });

  const kpis = async (q: string) => (await get(`/api/overview?range=3600000${q}`)).kpis as Json;
  assert.equal((await kpis('')).requests, 12);
  assert.equal((await kpis('&env=production')).requests, 5);
  assert.equal((await kpis('&env=staging')).requests, 7);
  assert.equal((await kpis('&env=staging&service=shop')).requests, 3);
  assert.equal((await kpis('&env=staging')).failed, 0);
  assert.equal((await kpis('&env=staging')).usual, null, 'no mixed-environment baseline');

  const ops = (await get('/api/operations?range=3600000&env=production')).map((o: Json) => o.name);
  assert.deepEqual(ops, ['GET /production']);
  const logs = (await get('/api/logs?range=3600000&env=staging')).logs.map((l: Json) => l.message);
  assert.deepEqual(logs, ['staging line']);
  assert.equal((await get('/api/errors?range=3600000&env=staging')).length, 0);
  assert.equal((await get('/api/errors?range=3600000&env=production')).length, 1);
  const traces = await get('/api/traces?range=3600000&env=staging');
  assert.ok(traces.length === 7 && traces.every((t: Json) => t.env === 'staging'));

  // Simple mode, and the assistant's tools, follow the same filter.
  const simple = await get('/api/simple?range=3600000&env=staging');
  assert.equal(simple.broke.filter((b: Json) => b.kind === 'error').length, 0);
  const token = (await srv.app.inject({ method: 'POST', url: '/api/settings/mcp-token' })).json().token;
  const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_overview', arguments: { minutes: 60, environment: 'production' } } } });
  assert.equal(JSON.parse(r.json().result.content[0].text).kpis.requests, 5);
  await srv.app.close();

  // Rows from before 0.11.1 had no environment: they take their app's.
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec("UPDATE traces SET env = NULL; DELETE FROM settings WHERE k = 'env_backfill'; UPDATE services SET environment = 'production'");
  raw.close();
  const again = await createServer({ dbFile: file, defaultKey: 'k', alertIntervalMs: 1e9, port: 0 });
  assert.equal((await again.app.inject({ url: '/api/overview?range=3600000&env=production' })).json().kpis.requests, 12);
  await again.app.close();
});
