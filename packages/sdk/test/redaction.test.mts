// 0.25.4: redaction per signal, personal data out by default, and pseudonyms: an email, phone number or IP address
// becomes a stable token (the same value, the same token, in every signal), so a customer can still be followed and
// searched for without the value ever being sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireLog, WireRedaction, WireError } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const { pseudonymSecret, pseudonymToken } = require('../dist/pseudonym.js') as typeof import('../dist/pseudonym.js');
const traces: WireTrace[] = [], logs: WireLog[] = [], redactions: WireRedaction[] = [], errors: WireError[] = [];
const bodies: string[] = [];
let collector: http.Server, app: http.Server, appUrl = '';
let obzerver: Obzerver;
const KEY = 'obz_test_redaction_key';
const tok = (kind: 'email' | 'phone' | 'ip', v: string) => pseudonymToken(pseudonymSecret(KEY), kind, v);

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = zlib.gunzipSync(Buffer.concat(chunks)).toString();
      bodies.push(raw);
      const p = JSON.parse(raw) as IngestPayload;
      traces.push(...(p.traces || [])); logs.push(...(p.logs || [])); redactions.push(...(p.redactions || [])); errors.push(...(p.errors || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  obzerver = (require('../dist/index.js') as { default: Obzerver }).default;
  obzerver.init({
    appKey: KEY, endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'redact-svc', flushInterval: 60000, runtimeMetricsInterval: 60000, tracesSampleRate: 1,
    http: { capture: { headers: ['x-contact'], body: true, slowerThanMs: 0 } },
    redaction: {
      // Logs: a field of our own masked whole, and an order-number pattern of our own.
      logs: { keys: ['note'], patterns: [{ name: 'order', pattern: /ORD-\d{4}/ }] },
      // Traces: only emails taken out (phone numbers stay, for this app).
      traces: { pii: ['email'] },
    },
  });
  app = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      console.log(`signup from dana.levi@example.com, +972 54-123-4567, ORD-1234, ip 10.20.30.40`);
      obzerver.captureError(new Error('no account for Dana.Levi@Example.com'));
      if (req.url!.startsWith('/fail')) { res.statusCode = 500; res.end('boom'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, echo: body.length }));
    });
  });
  await new Promise<void>((r) => app.listen(0, () => r()));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(async () => { await obzerver.agent?.shutdown(); collector.close(); app.close(); });

test('0.25.4: the same email is the same token in logs, errors, request paths, query strings and bodies; never the value', async () => {
  const email = 'dana.levi@example.com';
  await fetch(`${appUrl}/fail/users/${encodeURIComponent(email)}?contact=${encodeURIComponent(email)}&phone=%2B972541234567`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-contact': email }, body: JSON.stringify({ email, phone: '+972 54-123-4567', note: 'call after 6pm' }),
  });
  await new Promise((r) => setTimeout(r, 150));
  await obzerver.flush();
  const all = bodies.join('\n');
  assert.ok(!/dana\.levi@example\.com/i.test(all) && !all.includes('dana.levi%40example.com'), 'the email never leaves the app, in any form');
  const t = `[EMAIL:${tok('email', email)}]`;
  // Logs: email and phone as tokens, our own pattern, the IP as a token.
  const line = logs.find((l) => l.message.startsWith('signup from'))!.message;
  assert.equal(line, `signup from ${t}, [PHONE:${tok('phone', '+972541234567')}], [ORDER], ip [IP:${tok('ip', '10.20.30.40')}]`);
  // Errors get the logs' rules; case doesn't change the token.
  assert.equal(errors.find((e) => /no account/.test(e.message))!.message, `no account for ${t}`);
  // Traces: the path, the query string and the captured body; only the email (traces: { pii: ['email'] }).
  const tr = traces.find((x) => x.path?.startsWith('/fail'))!;
  assert.ok(tr.path!.includes(t) || tr.path!.includes(encodeURIComponent(t)) || decodeURIComponent(tr.path!).includes(t), tr.path!);
  const cap = (tr as unknown as { capture?: { query?: string; body?: string } }).capture ?? (tr as unknown as { request?: { query?: string; body?: string } }).request ?? {};
  assert.ok(JSON.stringify(cap).includes(t), 'the captured request has the token');
  assert.ok(JSON.stringify(cap).includes('phone=%2B972541234567'), 'phone numbers stay in traces, as configured');
  // Counts by signal and kind, for the Usage page.
  const count = (signal: string, kind: string) => redactions.filter((r) => r.signal === signal && r.kind === kind).reduce((a, r) => a + r.count, 0);
  assert.ok(count('logs', 'email') >= 2 && count('logs', 'phone') >= 1 && count('logs', 'order') >= 1 && count('traces', 'email') >= 2, JSON.stringify(redactions));
});
