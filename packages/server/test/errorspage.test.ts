// The Errors page: status-code chips, search, and the handled/unhandled chart with its rate and trend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();
const err = (status: number | null, cls: string, message: string, handled: boolean, ts = now - 60e3) =>
  ({ ts, class: cls, message, fingerprint: `fp_${cls}_${status}`, handled, httpStatus: status ?? undefined, operation: status ? 'POST /orders' : 'job send-mail' });
const calls = (n: number, ts: number) => Array.from({ length: n }, (_, i) => {
  const id = (++seq).toString(16).padStart(32, '0');
  return { traceId: id, spanId: id.slice(16), parentSpanId: null, kind: 'http', name: 'POST /orders', method: 'POST', route: '/orders', path: '/orders', status: 200,
    ts: ts - i * 10, duration: 5, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false, spans: [] };
});

test('errors: status-code chips, search, and the chart', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const send = async (traces: Json[], errors: Json[]) => assert.equal((await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' },
    payload: { sdk: { name: '@obzerver/node', version: '0.22.1' }, service: { id: 'shop', version: '1.0.0', instance: 'shop:1' }, traces, errors, logs: [], runtime: [] } })).statusCode, 200);
  // This hour: 100 calls; 3 × 500, 2 × 503, 4 × 429, 1 × 401, 1 job error. The hour before: 100 calls, 22 errors.
  await send(calls(100, now - 30e3), [
    ...Array.from({ length: 3 }, () => err(500, 'DbTimeout', 'pool exhausted', false)),
    ...Array.from({ length: 2 }, () => err(503, 'UpstreamDown', 'payments unavailable', false)),
    ...Array.from({ length: 4 }, () => err(429, 'RateLimited', 'too many orders', true)),
    err(401, 'Unauthorized', 'bad token', true),
    err(null, 'SmtpError', 'mail relay refused', false),
  ]);
  await send(calls(100, now - 3600e3 - 60e3), Array.from({ length: 22 }, () => err(500, 'DbTimeout', 'pool exhausted', false, now - 3600e3 - 60e3)));
  const get = async (url: string) => (await srv.app.inject({ url })).json() as Json;
  const W = `range=3600000&to=${now}`;
  const fps = async (q: string) => (await get(`/api/errors?${W}&handled=all${q}`) as Json[]).map((g) => g.class).sort();

  assert.deepEqual(await fps(''), ['DbTimeout', 'RateLimited', 'SmtpError', 'Unauthorized', 'UpstreamDown']);
  assert.deepEqual(await fps('&codes=429'), ['RateLimited']);
  assert.deepEqual(await fps('&codes=5xx'), ['DbTimeout', 'UpstreamDown']);
  assert.deepEqual(await fps('&codes=401,5xx'), ['DbTimeout', 'Unauthorized', 'UpstreamDown']);
  assert.deepEqual(await fps('&codes=410'), []);
  assert.deepEqual(await fps('&q=payments'), ['UpstreamDown'], 'search by message');
  assert.deepEqual(await fps('&q=send-mail'), ['SmtpError'], 'search by operation');
  assert.deepEqual(await fps('&q=rate&codes=5xx'), [], 'search and chips together');
  assert.deepEqual(await fps('&q=100%25'), [], 'LIKE wildcards are literal');
  const rl = (await get(`/api/errors?${W}&handled=all&codes=429`) as Json[])[0];
  assert.deepEqual(rl.statuses, [429]);

  const c = await get(`/api/errors/chart?${W}`);
  assert.deepEqual(c.totals, { unhandled: 6, handled: 5 });
  assert.equal(c.points.reduce((a: number, p: Json) => a + p.unhandled + p.handled, 0), 11);
  assert.equal(c.calls, 100);
  assert.equal(c.rate, 11);
  assert.equal(c.prevRate, 22);
  assert.equal(c.change, -50);
  const chips = Object.fromEntries(c.chips.map((x: Json) => [x.code, x.count]));
  assert.deepEqual(chips, { 400: 0, 401: 1, 403: 0, 404: 0, 409: 0, 410: 0, 422: 0, 429: 4, '5xx': 5 });

  const c5 = await get(`/api/errors/chart?${W}&codes=5xx`);
  assert.deepEqual(c5.totals, { unhandled: 5, handled: 0 });
  assert.equal(Object.fromEntries(c5.chips.map((x: Json) => [x.code, x.count]))['429'], 4, 'chip counts ignore the chips');
  await srv.app.close();
});
