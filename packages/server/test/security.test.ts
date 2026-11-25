import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;

const payload = (service: string, environment?: string) => ({
  sdk: { name: '@obzerver/node', version: '0.16.0-alpha01' },
  service: { id: service, version: '1.0.0', instance: 'h:1', environment },
  traces: [{
    traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http', name: 'GET /', method: 'GET', route: '/', path: '/',
    status: 200, ts: Date.now(), duration: 12, userId: null, failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null,
    queueWait: null, attempt: null, sampled: false, spans: [],
  }],
});
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-sec-')), 'obzerver.db');

test('a database from before 0.11 keeps working, with keys and the MCP token stored only as hashes', async () => {
  const file = tmp();
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE keys (id INTEGER PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER DEFAULT 0);
    CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT);
    INSERT INTO keys(name, key, created) VALUES ('default', 'obz_live_oldPlainKey123456789', 1), ('gone', 'obz_live_revokedKey987654321', 1);
    UPDATE keys SET revoked = 1 WHERE name = 'gone';
    INSERT INTO settings VALUES ('mcp_token', 'obz_mcp_oldPlainToken1234567');`);
  old.close();

  const srv = await createServer({ dbFile: file, alertIntervalMs: 1e9, port: 0 });
  const ingest = (key: string) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': key }, payload: payload('legacy') });
  assert.equal((await ingest('obz_live_oldPlainKey123456789')).statusCode, 200, 'the old key still sends');
  assert.equal((await ingest('obz_live_revokedKey987654321')).statusCode, 401, 'a revoked key stays revoked');
  const mcp = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer obz_mcp_oldPlainToken1234567' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(mcp.statusCode, 200, 'the old MCP token still works');

  const s = (await srv.app.inject({ url: '/api/settings' })).json() as Json;
  assert.deepEqual(s.keys.map((k: Json) => [k.name, k.prefix, k.kind, k.revoked]), [['default', 'obz_live_oldPla', 'ingest', false], ['gone', 'obz_live_revoke', 'ingest', true]]);
  assert.equal(s.mcp.tokenPrefix, 'obz_mcp_oldPla');
  assert.equal(s.mcp.token, undefined);
  await srv.app.close();
  const raw = fs.readFileSync(file).toString('latin1') + (fs.existsSync(`${file}-wal`) ? fs.readFileSync(`${file}-wal`).toString('latin1') : '');
  for (const secret of ['obz_live_oldPlainKey123456789', 'obz_mcp_oldPlainToken1234567']) assert.ok(!raw.includes(secret), `${secret} is not in the database`);
});

test('ingest keys: environment limits, read keys, expiry, rotation and revocation', async () => {
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, password: 'correct horse battery staple' });
  // Sign in once for the management calls.
  const login = await srv.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'correct horse battery staple' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const admin = (method: string, url: string, body?: unknown, project?: string) => srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie, ...(project ? { 'x-obzerver-project': project } : {}) } });
  const create = async (body: Json, project?: string) => { const r = await admin('POST', '/api/keys', body, project); assert.equal(r.statusCode, 200, r.body); return r.json() as Json; };
  const send = (key: string, environment?: string, service = 'shop') => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': key }, payload: payload(service, environment) });

  // Environment-limited ingest key.
  const prod = await create({ name: 'prod', kind: 'ingest', environment: 'production' });
  assert.match(prod.key, /^obz_live_/);
  assert.equal(prod.info.environment, 'production');
  assert.equal((await send(prod.key, 'production')).statusCode, 200);
  const wrongEnv = await send(prod.key, 'staging');
  assert.equal(wrongEnv.statusCode, 403);
  assert.match(wrongEnv.json().error, /only accepts the "production" environment/);
  assert.equal((await send(prod.key)).statusCode, 403, 'no environment does not pass a production-only key');
  assert.equal((await admin('POST', '/api/keys', { kind: 'read', environment: 'production' })).statusCode, 400);
  assert.equal((await admin('POST', '/api/keys', { environment: 'no spaces please' })).statusCode, 400);

  // Read keys read one project's data, GET only, and never settings.
  const acme = (await admin('POST', '/api/projects', { name: 'Acme' })).json() as Json;
  assert.match(acme.ingestKey, /^obz_live_/);
  assert.equal((await send(acme.ingestKey, undefined, 'acme-api')).statusCode, 200);
  const reader = await create({ name: 'ci', kind: 'read' }, acme.slug);
  assert.match(reader.key, /^obz_read_/);
  const read = (url: string, method = 'GET', headers: Json = {}) => srv.app.inject({ method: method as 'GET', url, headers: { authorization: `Bearer ${reader.key}`, ...headers } });
  const meta = await read('/api/meta');
  assert.equal(meta.statusCode, 200, 'no session needed');
  assert.deepEqual(meta.json().services.map((x: Json) => x.id), ['acme-api'], 'the key decides the project');
  assert.equal((await read('/api/meta', 'GET', { 'x-obzerver-project': 'default' })).statusCode, 403, 'cannot reach another project');
  assert.equal((await read('/api/overview')).statusCode, 200);
  for (const url of ['/api/settings', '/api/settings/ai', '/api/projects', '/api/alerts', '/api/simple/alerts']) assert.equal((await read(url)).statusCode, 403, url);
  assert.equal((await read('/api/keys', 'POST')).statusCode, 403, 'read keys cannot write');
  assert.equal((await send(reader.key)).statusCode, 403, 'read keys cannot send telemetry');
  assert.equal((await srv.app.inject({ url: '/api/meta', headers: { authorization: `Bearer ${prod.key}` } })).statusCode, 401, 'ingest keys cannot read');
  assert.equal((await srv.app.inject({ url: '/api/meta' })).statusCode, 401, 'and without a key or session the API stays closed');

  // Listing never shows a key, only its prefix; last use is recorded.
  const listed = (await admin('GET', '/api/settings', undefined, acme.slug)).json().keys as Json[];
  const ci = listed.find((k) => k.name === 'ci')!;
  assert.equal(ci.prefix, reader.key.slice(0, 'obz_read_'.length + 6));
  assert.ok(ci.lastUsed > 0);
  assert.ok(!JSON.stringify(listed).includes(reader.key));

  // Rotation: same settings, new key; the old one stops.
  const rotated = (await admin('POST', `/api/keys/${prod.id}/rotate`)).json() as Json;
  assert.notEqual(rotated.key, prod.key);
  assert.equal(rotated.info.environment, 'production');
  assert.equal((await send(prod.key, 'production')).statusCode, 401);
  assert.equal((await send(rotated.key, 'production')).statusCode, 200);

  // Expiry.
  const shortLived = await create({ name: 'temp', expiresInDays: 1 });
  assert.equal((await send(shortLived.key)).statusCode, 200);
  srv.db.run('UPDATE keys SET expires = ? WHERE id = ?', Date.now() - 1, shortLived.id);
  srv.projects.invalidate();
  assert.equal((await send(shortLived.key)).statusCode, 401);
  assert.equal((await admin('GET', '/api/settings')).json().keys.find((k: Json) => k.id === shortLived.id).expired, true);

  // Revocation.
  await admin('DELETE', `/api/keys/${rotated.id}`);
  assert.equal((await send(rotated.key, 'production')).statusCode, 401);
  await srv.app.close();
});

test('rate limits: password guesses, wrong keys and requests per key', async () => {
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, password: 'right-password', defaultKey: 'obz_live_rateLimitKey', ingestRate: 1 });
  const guess = (pw: string, ip = '203.0.113.7') => srv.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: pw }, remoteAddress: ip });
  for (let i = 0; i < 10; i++) assert.equal((await guess(`wrong-${i}`)).statusCode, 401);
  const blocked = await guess('right-password');
  assert.equal(blocked.statusCode, 429, 'even the right password waits once the guesses are used up');
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.equal((await guess('right-password', '203.0.113.8')).statusCode, 200, 'other addresses are not affected');
  // Behind no trusted proxy, a forged X-Forwarded-For does not get a fresh allowance.
  const forged = await srv.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'x' }, remoteAddress: '203.0.113.7', headers: { 'x-forwarded-for': '198.51.100.1' } });
  assert.equal(forged.statusCode, 429);

  const bad = (i: number) => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': `obz_live_guess${i}` }, payload: payload('x'), remoteAddress: '203.0.113.9' });
  for (let i = 0; i < 30; i++) assert.equal((await bad(i)).statusCode, 401);
  assert.equal((await bad(99)).statusCode, 429, 'guessing keys is throttled');

  // ingestRate 1/s: a burst of 10, then 429 with Retry-After.
  const send = () => srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'obz_live_rateLimitKey' }, payload: payload('shop') });
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await send()).statusCode);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(200));
  assert.equal(codes[11], 429);
  await srv.app.close();
});

test('no open dashboard by default: a password is generated, stored as a hash, and changing it signs everyone out', async () => {
  const file = tmp();
  const saved = process.env.OBZERVER_PASSWORD;
  delete process.env.OBZERVER_PASSWORD;
  try {
    const a = await createServer({ dbFile: file, alertIntervalMs: 1e9, port: 0, host: '0.0.0.0', requirePassword: true });
    assert.match(a.generatedPassword ?? '', /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
    assert.equal(a.passwordSource, 'stored');
    assert.equal((await a.app.inject({ url: '/api/meta' })).statusCode, 401);
    const ok = await a.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: a.generatedPassword } });
    assert.equal(ok.statusCode, 200);
    const cookie = String(ok.headers['set-cookie']).split(';')[0];
    assert.equal((await a.app.inject({ url: '/api/meta', headers: { cookie } })).statusCode, 200);
    const pw = a.generatedPassword!;
    await a.app.close();

    // Next start: the same password, not printed again.
    const b = await createServer({ dbFile: file, alertIntervalMs: 1e9, port: 0, host: '0.0.0.0', requirePassword: true });
    assert.equal(b.generatedPassword, null);
    assert.equal((await b.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: pw } })).statusCode, 200);
    assert.equal((await b.app.inject({ url: '/api/meta', headers: { cookie } })).statusCode, 200, 'sessions survive a restart');
    await b.app.close();
    assert.ok(!fs.readFileSync(file).toString('latin1').includes(pw), 'only the hash is stored');

    // A new password (OBZERVER_PASSWORD) invalidates old sessions.
    const c = await createServer({ dbFile: file, alertIntervalMs: 1e9, port: 0, password: 'a-brand-new-password' });
    assert.equal(c.passwordSource, 'env');
    assert.equal((await c.app.inject({ url: '/api/meta', headers: { cookie } })).statusCode, 401);
    await c.app.close();

    // Opting out, and localhost, stay open.
    const d = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, host: '0.0.0.0', requirePassword: true, password: 'off' });
    assert.equal(d.passwordSource, 'none');
    assert.equal((await d.app.inject({ url: '/api/meta' })).statusCode, 200);
    await d.app.close();
    const e = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, host: '127.0.0.1', requirePassword: true });
    assert.equal(e.generatedPassword, null);
    assert.equal((await e.app.inject({ url: '/api/meta' })).statusCode, 200);
    await e.app.close();
  } finally { if (saved !== undefined) process.env.OBZERVER_PASSWORD = saved; }
});
