// 0.33.0: security headers and the content security policies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';

test('every response has the headers; the dashboard runs only its own scripts and is never framed', async () => {
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, plus: null, password: 'right-password' });
  for (const url of ['/', '/requests', '/api/auth', '/api/meta', '/api/nope']) {
    const h = (await srv.app.inject({ url })).headers;
    assert.equal(h['x-content-type-options'], 'nosniff', url);
    assert.equal(h['referrer-policy'], 'same-origin', url);
    assert.equal(h['x-frame-options'], 'DENY', url);
    const csp = String(h['content-security-policy']);
    assert.match(csp, /script-src 'self'(;|$)/, url);
    assert.match(csp, /frame-ancestors 'none'/, url);
    assert.match(csp, /connect-src 'self'(;|$)/, url);
    assert.equal(h['strict-transport-security'], undefined, 'no HSTS without an https public URL');
  }
  await srv.app.close();
});

test('a public status page runs no scripts and may be embedded', async () => {
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, plus: null });
  const made = await srv.app.inject({ method: 'POST', url: '/api/status-pages', payload: { name: 'Shop', title: 'Shop', slug: 'shop', published: true, components: [] } });
  assert.ok(made.statusCode < 300, made.body);
  const r = await srv.app.inject({ url: '/status/shop' });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-security-policy']), /^default-src 'none'; style-src 'unsafe-inline'/);
  assert.equal(r.headers['x-frame-options'], undefined);
  assert.doesNotMatch(String(r.headers['content-security-policy']), /frame-ancestors/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  await srv.app.close();
});

test('HSTS when the public URL is https', async () => {
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, plus: null, publicUrl: 'https://obz.acme.com' });
  assert.equal((await srv.app.inject({ url: '/api/auth' })).headers['strict-transport-security'], 'max-age=15552000');
  await srv.app.close();
});
