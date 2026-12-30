// 0.33.0: stored credentials encrypted with OBZERVER_ENCRYPTION_KEY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../dist/server.js';
import { open, seal, sealedWith, encryptionKeyId, VaultError } from '../dist/vault.js';

type Json = Record<string, any>;
const A = 'first-key-of-the-tests-0001', B = 'second-key-of-the-tests-0002';
const env = (current?: string, previous?: string) => {
  if (current) process.env.OBZERVER_ENCRYPTION_KEY = current; else delete process.env.OBZERVER_ENCRYPTION_KEY;
  if (previous) process.env.OBZERVER_ENCRYPTION_KEY_PREVIOUS = previous; else delete process.env.OBZERVER_ENCRYPTION_KEY_PREVIOUS;
};
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-vault-')), 'obzerver.db');
const start = (file: string, more: Json = {}) => createServer({ dbFile: file, alertIntervalMs: 1e9, port: 0, plus: null, ...more });
type Srv = Awaited<ReturnType<typeof start>>;

const SECRETS = { github: 'ghp_vaultTestGithub0123456789abcdef', smtp: 'smtpPassw0rdInTheVault', slack: 'https://hooks.slack.com/services/T000/B000/vaultTestSlack', ai: 'sk-ant-vaultTestAiKey0123456789' };
const send = async (srv: Srv, method: string, url: string, payload: Json, project?: string) => {
  const r = await srv.app.inject({ method: method as 'POST', url, payload, headers: project ? { 'x-obzerver-project': project } : {} });
  assert.ok(r.statusCode < 300, `${method} ${url}: ${r.statusCode} ${r.body}`);
  return r.json() as Json;
};
const fill = async (srv: Srv, project?: string) => {
  await send(srv, 'PUT', '/api/settings/trackers', { github: { token: SECRETS.github, repo: 'acme/shop' } }, project);
  await send(srv, 'POST', '/api/alerts', { name: 'to slack', type: 'error_rate', params: {}, channels: [{ type: 'slack', url: SECRETS.slack }] }, project);
};
const fillAccount = async (srv: Srv) => {
  await send(srv, 'PUT', '/api/settings/email', { smtpUrl: `smtp://me:${SECRETS.smtp}@mail.acme.com:587`, from: 'obz@acme.com' });
  await send(srv, 'PUT', '/api/settings/ai', { provider: 'anthropic', apiKey: SECRETS.ai, model: 'claude' });
};
/** What a copy of the data directory would give away. */
const onDisk = (file: string): string[] => {
  const dir = path.dirname(file);
  const raw = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.db(-wal)?$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('\n');
  return Object.entries(SECRETS).filter(([, v]) => raw.includes(v)).map(([k]) => k);
};
const works = async (srv: Srv, project?: string) => {
  const headers: Json = project ? { 'x-obzerver-project': project } : {};
  const rules = (await srv.app.inject({ url: '/api/alerts', headers })).json().rules as Json[];
  assert.equal(rules.find((r) => r.name === 'to slack')!.channels[0].url, SECRETS.slack);
  const t = JSON.stringify((await srv.app.inject({ url: '/api/settings/trackers', headers })).json());
  assert.ok(t.includes(SECRETS.github.slice(-4)) && !t.includes(SECRETS.github), 'read back, masked');
};

test('seal and open: bound to their place, refused when changed, plain without a key', () => {
  env();
  assert.equal(seal('x', 'settings.ai'), 'x');
  assert.equal(encryptionKeyId(), null);
  env(A);
  const s = seal('héllo', 'settings.ai');
  assert.equal(sealedWith(s), encryptionKeyId());
  assert.notEqual(s, seal('héllo', 'settings.ai'), 'a new nonce every time');
  assert.equal(open(s, 'settings.ai'), 'héllo');
  assert.throws(() => open(s, 'settings.smtp_url'), VaultError, 'not openable from another setting');
  const i = s.length - 8;
  assert.throws(() => open(s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1), 'settings.ai'), /changed or damaged/);
  assert.equal(open('plain', 'settings.ai'), 'plain');
  env(B);
  assert.throws(() => open(s, 'settings.ai'), /isn't set/);
  env('too short');
  assert.throws(() => seal('x', 'settings.ai'), /at least 16 characters/);
  env();
});

test('turning it on encrypts what is stored, in every project; then a key change, a missing key, and turning it off', async () => {
  const file = tmp();
  try {
    env('off');
    let srv = await start(file);
    const other = (await send(srv, 'POST', '/api/projects', { name: 'Acme' })).slug as string;
    await fill(srv); await fill(srv, other); await fillAccount(srv);
    await srv.app.close();
    assert.deepEqual(onDisk(file).sort(), ['ai', 'github', 'slack', 'smtp'], 'plain text without a key, as before');

    env(A);
    srv = await start(file);
    await works(srv); await works(srv, other);
    // The read worker, with its own connection, opens them too (Simple mode reads the channels).
    assert.equal((await srv.app.inject({ url: '/api/simple' })).statusCode, 200);
    await srv.app.close();
    assert.deepEqual(onDisk(file), [], 'nothing readable is left in any database file');

    // No key, or another one: the server doesn't start, says which key it needs, and changes nothing.
    const before = fs.readFileSync(file);
    env();
    await assert.rejects(start(file), (e: Error) => e instanceof VaultError && /isn't set/.test(e.message) && /encryption forget/.test(e.message));
    env(B);
    await assert.rejects(start(file), /is a different one/);
    const raw = new DatabaseSync(file, { readOnly: true });
    env(A);
    assert.ok(open((raw.prepare("SELECT v FROM settings WHERE k = 'trackers'").get() as { v: string }).v, 'settings.trackers').includes(SECRETS.github));
    raw.close();
    assert.ok(before.length > 0);

    // A new key, with the old one for one start; after that the new one is enough.
    env(B, A);
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    env(B);
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    assert.deepEqual(onDisk(file), []);

    // Off again, with the old key for one start.
    env('off', B);
    srv = await start(file); await works(srv); await srv.app.close();
    env();
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    assert.equal(onDisk(file).length, 4, 'plain again');
    assert.ok(!fs.existsSync(path.join(path.dirname(file), 'encryption.key')), 'a server that already has data gets no key file by itself');
  } finally { env(); }
});

test('new credentials are written encrypted, and a rule that only shows in the app stays as it is', async () => {
  const file = tmp();
  try {
    env(A);
    const srv = await start(file);
    await fill(srv); await fillAccount(srv);
    await send(srv, 'POST', '/api/slos', { name: 'up', kind: 'availability', target: 99, windowDays: 7, channels: [{ type: 'webhook', url: SECRETS.slack }] });
    const slos = srv.db.all<Json>('SELECT channels FROM slos UNION ALL SELECT channels FROM alert_rules');
    assert.ok(slos.every((r) => !r.channels.includes('hooks.slack')));
    assert.ok(slos.some((r) => r.channels === '[{"type":"inapp"}]'));
    await works(srv);
    await srv.app.close();
    assert.deepEqual(onDisk(file), []);
  } finally { env(); }
});

test('a lost key: `encryption forget` clears the credentials and keeps the rest', async () => {
  const file = tmp();
  const cli = path.resolve(import.meta.dirname, '../dist/cli.js');
  const run = (key: string | null, ...args: string[]) => {
    const e: NodeJS.ProcessEnv = { ...process.env, OBZERVER_DB: file };
    delete e.OBZERVER_ENCRYPTION_KEY;
    if (key) e.OBZERVER_ENCRYPTION_KEY = key;
    return spawnSync(process.execPath, [cli, ...args], { env: e, encoding: 'utf8' });
  };
  try {
    env(A);
    let srv = await start(file);
    await fill(srv);
    const keys = srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM keys')!.n;
    await srv.app.close();
    env();

    const refused = run(null, 'projects');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Not started\. The credentials stored in/);
    assert.doesNotMatch(refused.stderr, /at .*\.js:\d+/, 'a message, not a stack trace');
    assert.match(run(A, 'encryption').stdout, /encrypted \(key [0-9a-f]{8}, from OBZERVER_ENCRYPTION_KEY\)/);
    const f = run(B, 'encryption', 'forget');
    assert.equal(f.status, 0, f.stderr);
    assert.match(f.stdout, /settings\.trackers/);
    assert.match(f.stdout, /alert_rules\.channels/);

    env(B);
    srv = await start(file);
    const rule = ((await srv.app.inject({ url: '/api/alerts' })).json().rules as Json[]).find((r) => r.name === 'to slack')!;
    assert.deepEqual(rule.channels, [{ type: 'inapp' }], 'the rule stays, in the app only');
    assert.equal(srv.db.get<{ n: number }>('SELECT COUNT(*) n FROM keys')!.n, keys);
    await srv.app.close();
  } finally { env(); }
});

test('a new server makes its own key; an older one only when asked; a key of your own takes over', async () => {
  const file = tmp();
  const keyFile = path.join(path.dirname(file), 'encryption.key');
  try {
    env();
    let srv = await start(file);
    const other = (await send(srv, 'POST', '/api/projects', { name: 'Acme' })).slug as string;
    await fill(srv); await fill(srv, other); await fillAccount(srv);
    assert.equal((await srv.app.inject({ url: '/api/simple' })).statusCode, 200, 'the read worker finds the key too');
    await srv.app.close();
    assert.deepEqual(onDisk(file), []);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const made = fs.readFileSync(keyFile, 'utf8');
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    assert.equal(fs.readFileSync(keyFile, 'utf8'), made, 'made once');

    // The database without its key file: no new key is made over it.
    fs.renameSync(keyFile, `${keyFile}.away`);
    await assert.rejects(start(file), (e: Error) => e instanceof VaultError && /encryption\.key file back/.test(e.message));
    assert.ok(!fs.existsSync(keyFile));
    fs.renameSync(`${keyFile}.away`, keyFile);

    // Your own key: one restart, and the file is no longer needed.
    env(A);
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    fs.rmSync(keyFile);
    srv = await start(file); await works(srv); await srv.app.close();

    // An older server (plain, no file): `auto` makes the key and encrypts what is there.
    env('off', A);
    srv = await start(file); await srv.app.close();
    env();
    srv = await start(file); await srv.app.close();
    assert.equal(onDisk(file).length, 4);
    env('auto');
    srv = await start(file); await works(srv); await works(srv, other); await srv.app.close();
    assert.ok(fs.existsSync(keyFile));
    assert.deepEqual(onDisk(file), []);
  } finally { env(); }
});

test('two servers in one process each use their own key file', async () => {
  const a = tmp(), b = tmp();
  env();
  const x = await start(a), y = await start(b);
  await fill(x); await fill(y); await fill(x);
  await y.app.close(); await x.app.close();
  for (const f of [a, b]) { const s = await start(f); await works(s); await s.app.close(); }
});
