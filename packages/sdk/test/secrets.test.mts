// Secrets in logs: what counts as a secret (and what doesn't), and that the SDK redacts them in the process
// and reports where they were about to leak, without ever sending the value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';
import { scanSecrets } from '../dist/secrets.js';
import { createRedactor } from '../dist/redact.js';

const require = createRequire(import.meta.url);
const scan = (s: string) => { const rules: string[] = []; return { out: scanSecrets(s, '[REDACTED]', (r) => rules.push(r)), rules }; };

test('detects real secrets in the shapes they appear in logs, and leaves look-alikes alone', () => {
  const hits: Array<[string, string, string]> = [
    ['login failed for maya password: hunter2', 'password', 'login failed for maya password: [REDACTED]'],
    ['{"user":"a","password":"s3cr3t!"}', 'password', '{"user":"a","password":"[REDACTED]"}'],
    ['password=Winter2026&user=x', 'password', 'password=[REDACTED]&user=x'],
    ['DATABASE_URL=postgres://app:Sup3rS3cret@db:5432/shop', 'db_url', 'DATABASE_URL=postgres://app:[REDACTED]@db:5432/shop'],
    ['Authorization: Bearer abcdef123456', 'bearer', 'Authorization: Bearer [REDACTED]'],
    ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl here', 'jwt', 'token [REDACTED] here'],
    [`key ${'ghp_'}${'a'.repeat(36)}`, 'github_token', 'key [REDACTED]'],
    ['stripe sk_live_51HxABCDEFGHIJKLMNOPQR', 'stripe_key', 'stripe [REDACTED]'],
    ['AKIAIOSFODNN7EXAMPLE used', 'aws_key', '[REDACTED] used'],
    ['client_secret: 8f2b1c9d0e7a6b5c', 'secret', 'client_secret: [REDACTED]'],
    ['paid with 4111 1111 1111 1111 today', 'card', 'paid with [REDACTED] today'],
  ];
  for (const [input, rule, expected] of hits) {
    const r = scan(input);
    assert.equal(r.out, expected, input);
    assert.deepEqual(r.rules, [rule], input);
  }
  const misses = [
    'took 1763456789012 ms since epoch', // a timestamp is not a card (no card prefix)
    'order 4111 1111 1111 1112', // fails the Luhn check
    'token count: 5', 'tokens: 12345', 'password=[REDACTED]', 'password=null', 'password: ***', 'password: ${PASSWORD}',
    'password reset email sent', 'api_key: short', 'pass: yes',
  ];
  for (const m of misses) assert.deepEqual(scan(m).rules, [], m);
});

test('object keys that hold secrets are redacted and reported; empty values are not', () => {
  const r = createRedactor();
  const rules: string[] = [];
  const out = r.value({ user: 'maya', password: 'hunter2', nested: { apiKey: 'abc12345678', note: 'password: xyz123' }, token: '' }, (x) => rules.push(x));
  assert.deepEqual(out, { user: 'maya', password: '[REDACTED]', nested: { apiKey: '[REDACTED]', note: 'password: [REDACTED]' }, token: '[REDACTED]' });
  assert.deepEqual(rules.sort(), ['password', 'password', 'secret']);
});

test('the SDK redacts secrets in logs and errors before sending, and reports where they were (once a minute per place)', async () => {
  const batches: IngestPayload[] = [];
  const collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { batches.push(JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString())); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  const { default: sdk } = require('../dist/index.js') as { default: Obzerver };
  const obz = sdk.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'auth', serviceVersion: '2.0.0', flushInterval: 60000, runtimeMetricsInterval: 600000 });
  const express = require('express') as typeof import('express');
  const app = express();
  app.use(express.json());
  app.post('/login', function login(req, res) {
    console.warn(`Login failed for ${req.body.user} password: ${req.body.password}`);
    res.status(401).json({ ok: false });
  });
  app.get('/boom', function boom() { throw new Error('upstream rejected Bearer abcdef1234567890'); });
  const server = app.listen(0);
  const port = (server.address() as AddressInfo).port;
  const post = (password: string) => fetch(`http://127.0.0.1:${port}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'maya', password }) });
  await post('hunter2');
  await post('Winter2026!');
  await post('qwerty123');
  await fetch(`http://127.0.0.1:${port}/boom`);
  await new Promise((r) => setTimeout(r, 50));
  await obz.flush();
  server.close();
  collector.close();

  // Logs, error messages and stacks, and the reports (source-code context of error frames is this test file itself).
  const all = JSON.stringify(batches.map((b) => ({ logs: b.logs, secrets: b.secrets, traces: b.traces, errors: (b.errors || []).map((e) => ({ m: e.message, s: e.stack })) })));
  for (const pw of ['hunter2', 'Winter2026!', 'qwerty123', 'abcdef1234567890']) {
    const i = all.indexOf(pw);
    assert.ok(i < 0, `${pw} must never leave the process: …${all.slice(Math.max(0, i - 200), i + 40)}`);
  }
  const logs = batches.flatMap((b) => b.logs || []).filter((l) => l.message.startsWith('Login failed'));
  assert.equal(logs.length, 3);
  assert.ok(logs.every((l) => l.message === 'Login failed for maya password: [REDACTED]'));

  const secrets = batches.flatMap((b) => b.secrets || []);
  const fromLogs = secrets.filter((x) => x.source === 'log' && x.rule === 'password');
  assert.equal(fromLogs.length, 1, `one report for the place, not one per line: ${JSON.stringify(fromLogs)}`);
  assert.equal(fromLogs[0].level, 'warn');
  // The route is final only when the request ends; the report carries the trace, which the server resolves to it.
  const trace = batches.flatMap((b) => b.traces || []).find((t) => t.traceId === fromLogs[0].traceId)!;
  assert.equal(trace.name, 'POST /login');
  assert.equal(fromLogs[0].sample, 'Login failed for maya password: [REDACTED]');
  const fromErrors = secrets.filter((x) => x.source === 'error');
  assert.ok(fromErrors.some((x) => x.rule === 'bearer' && x.operation === 'GET /boom'));
});
