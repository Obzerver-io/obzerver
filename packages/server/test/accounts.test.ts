// 0.27.0: accounts. The first account on a fresh server and on one that had a dashboard password; sign-in, sessions and
// signing out elsewhere; invites and reset links (single use, expiring); what a member can't do; the last owner; and
// nothing a copy of the database could sign in with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
const OWNER = { email: 'dana@acme.io', name: 'Dana Levi', password: 'correct horse battery' };

async function server(opts: Json = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-acc-'));
  const srv = await createServer({ dbFile: path.join(dir, 'o.db'), defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0, ...opts });
  /** A browser: keeps its session cookie. */
  const browser = (ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36') => {
    let cookie = '';
    const req = async (method: string, url: string, body?: unknown) => {
      const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie, 'user-agent': ua } });
      const set = r.headers['set-cookie'];
      const c = Array.isArray(set) ? set[0] : set;
      if (c) cookie = c.split(';')[0].endsWith('=') ? '' : c.split(';')[0];
      return { status: r.statusCode, json: () => r.json() as Json, body: r.body, setCookie: c };
    };
    return { req, get cookie() { return cookie; } };
  };
  return { srv, dir, browser };
}

test('a fresh server: open until the first account; then everyone signs in, and sessions can be listed and ended', async () => {
  const { srv, dir, browser } = await server();
  try {
    const a = browser();
    let auth = (await a.req('GET', '/api/auth')).json();
    assert.deepEqual([auth.required, auth.ok, auth.setup, auth.legacy, auth.user], [false, true, true, false, null]);
    assert.equal((await a.req('GET', '/api/team')).status, 403, 'no team before the first account');

    // Weak password, bad email: refused.
    assert.match((await a.req('POST', '/api/auth/setup', { ...OWNER, password: 'short' })).json().error, /at least 10 characters/);
    assert.match((await a.req('POST', '/api/auth/setup', { ...OWNER, email: 'nope' })).json().error, /valid email/);
    const made = await a.req('POST', '/api/auth/setup', OWNER);
    assert.equal(made.status, 200, made.body);
    assert.deepEqual(made.json().user, { id: 1, email: 'dana@acme.io', name: 'Dana Levi', role: 'owner', projects: {}, password: true, signIns: [] });
    assert.match(made.setCookie!, /obz_session=[\w-]{40,}; HttpOnly; Path=\/; SameSite=Lax/);
    assert.equal((await a.req('POST', '/api/auth/setup', { ...OWNER, email: 'other@acme.io' })).status, 409, 'only one first account');

    // Now sign-in is required.
    const b = browser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1');
    auth = (await b.req('GET', '/api/auth')).json();
    assert.deepEqual([auth.required, auth.ok, auth.setup], [true, false, false]);
    assert.equal((await b.req('GET', '/api/overview?from=0&to=1')).status, 401);
    assert.equal((await b.req('POST', '/api/auth/login', { email: OWNER.email, password: 'wrong password!' })).json().error, 'Wrong email or password');
    assert.equal((await b.req('POST', '/api/auth/login', { email: 'nobody@acme.io', password: 'wrong password!' })).json().error, 'Wrong email or password', 'the same answer for an unknown email');
    assert.equal((await b.req('POST', '/api/auth/login', { email: 'DANA@acme.io', password: OWNER.password })).status, 200, 'email is case-insensitive');
    assert.equal((await b.req('GET', '/api/auth')).json().user.name, 'Dana Levi');

    // Two devices, listed; the other one signed out from here.
    const acct = (await a.req('GET', '/api/account')).json();
    assert.equal(acct.sessions.length, 2);
    assert.equal(acct.sessions.filter((s: Json) => s.current).length, 1);
    assert.ok(acct.sessions.some((s: Json) => /iPhone/.test(s.userAgent)));
    assert.equal((await a.req('POST', '/api/account/sessions/revoke-others')).json().signedOut, 1);
    assert.equal((await b.req('GET', '/api/account')).status, 401, 'the phone is signed out');

    // A new password: needs the current one, and signs out every other device.
    await b.req('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password });
    assert.equal((await a.req('POST', '/api/account/password', { current: 'nope', next: 'a brand new password' })).status, 401);
    const ch = (await a.req('POST', '/api/account/password', { current: OWNER.password, next: 'a brand new password' })).json();
    assert.equal(ch.signedOut, 1);
    assert.equal((await b.req('GET', '/api/account')).status, 401);
    assert.equal((await a.req('GET', '/api/account')).status, 200, 'this device stays signed in');
    assert.equal((await b.req('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password })).status, 401, 'the old password no longer works');

    // Signing out ends the session on the server, not only in the browser.
    const before = a.cookie;
    await a.req('POST', '/api/auth/logout');
    const r = await srv.app.inject({ method: 'GET', url: '/api/account', headers: { cookie: before } });
    assert.equal(r.statusCode, 401, 'a copied cookie is dead after signing out');

    // Nothing in the database signs anyone in: no password, no session token.
    const raw = fs.readdirSync(dir).filter((f) => f.startsWith('o.db')).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
    for (const secret of [OWNER.password, 'a brand new password', before.split('=')[1]]) assert.ok(!raw.includes(secret), `${secret.slice(0, 6)}… is not in the database`);
  } finally { await srv.app.close(); }
});

test('a server that had a dashboard password: it creates the owner (only), then stops signing anyone in', async () => {
  const { srv, browser } = await server({ password: 'old shared password' });
  try {
    const a = browser();
    let auth = (await a.req('GET', '/api/auth')).json();
    assert.deepEqual([auth.required, auth.ok, auth.setup, auth.legacy], [true, false, true, true]);
    assert.equal((await a.req('POST', '/api/auth/setup', OWNER)).status, 401, 'without the old password: no');
    assert.equal((await a.req('POST', '/api/auth/setup', { ...OWNER, currentPassword: 'guess' })).status, 401);

    // Someone already signed in with the old password can create it without typing it again.
    const legacy = browser();
    assert.equal((await legacy.req('POST', '/api/auth/login', { password: 'old shared password' })).status, 200);
    assert.equal((await legacy.req('GET', '/api/overview?from=0&to=1')).status, 200, 'the old password works until the first account');
    assert.equal((await legacy.req('POST', '/api/auth/setup', OWNER)).status, 200);

    auth = (await a.req('GET', '/api/auth')).json();
    assert.deepEqual([auth.setup, auth.legacy], [false, false]);
    assert.equal((await a.req('POST', '/api/auth/login', { password: 'old shared password' })).status, 401, 'the shared password signs nobody in now');
    assert.equal((await a.req('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password })).status, 200);
  } finally { await srv.app.close(); }
});

test('invites and reset links: single use, expiring; members can\'t manage the team; the last owner stays', async () => {
  const { srv, browser } = await server();
  try {
    const owner = browser();
    await owner.req('POST', '/api/auth/setup', OWNER);
    const inv = (await owner.req('POST', '/api/team/invites', { email: 'Yossi@Acme.io' })).json();
    assert.match(inv.link, /\/invite\/[\w-]{40,}$/);
    assert.equal(inv.emailed, false, 'no SMTP here: the link is passed on by hand');
    const token = inv.link.split('/invite/')[1];
    assert.equal((await owner.req('GET', '/api/team')).json().invites[0].email, 'Yossi@Acme.io');

    const yossi = browser();
    assert.deepEqual((await yossi.req('GET', `/api/auth/link/invite/${token}`)).json(), { kind: 'invite', email: 'Yossi@Acme.io' });
    assert.equal((await yossi.req('GET', '/api/auth/link/invite/not-a-token')).status, 410);
    const joined = await yossi.req('POST', `/api/auth/invite/${token}`, { name: 'Yossi Cohen', password: 'harbor lantern eleven' });
    assert.equal(joined.status, 200, joined.body);
    assert.equal(joined.json().user.role, 'member');
    assert.equal((await browser().req('POST', `/api/auth/invite/${token}`, { name: 'Again', password: 'another long password' })).status, 410, 'used once');
    assert.equal((await owner.req('POST', '/api/team/invites', { email: 'yossi@acme.io' })).status, 409, 'already has an account');

    // A member: reads everything, manages nobody.
    assert.equal((await yossi.req('GET', '/api/overview?from=0&to=1')).status, 200);
    const team = (await yossi.req('GET', '/api/team')).json();
    assert.equal(team.canManage, false);
    assert.deepEqual(team.invites, []);
    for (const [m, u, b] of [['POST', '/api/team/invites', { email: 'x@acme.io' }], ['POST', '/api/team/1/reset', {}], ['POST', '/api/team/1', { role: 'member' }], ['DELETE', '/api/team/1', undefined]] as const)
      assert.equal((await yossi.req(m, u, b)).status, 403, `${m} ${u}`);

    // A reset link: sets a new password, signs every device out, then works no more.
    const yid = team.users.find((u: Json) => u.email === 'Yossi@Acme.io').id;
    const reset = (await owner.req('POST', `/api/team/${yid}/reset`)).json();
    const rt = reset.link.split('/reset/')[1];
    assert.equal((await browser().req('POST', `/api/auth/reset/${rt}`, { password: 'short' })).status, 400);
    const other = browser();
    assert.equal((await other.req('POST', `/api/auth/reset/${rt}`, { password: 'quiet river morning' })).status, 200);
    assert.equal((await yossi.req('GET', '/api/account')).status, 401, 'his old session ended');
    assert.equal((await browser().req('POST', `/api/auth/reset/${rt}`, { password: 'yet another password' })).status, 410);
    assert.equal((await yossi.req('POST', '/api/auth/login', { email: 'yossi@acme.io', password: 'quiet river morning' })).status, 200);

    // Disabled: signed out at once, and can't sign in.
    await owner.req('POST', `/api/team/${yid}`, { disabled: true });
    assert.equal((await yossi.req('GET', '/api/account')).status, 401);
    assert.equal((await yossi.req('POST', '/api/auth/login', { email: 'yossi@acme.io', password: 'quiet river morning' })).status, 401);

    // The only owner can't be demoted, disabled or removed (someone must be able to manage the team).
    assert.match((await owner.req('POST', '/api/team/1', { role: 'member' })).json().error, /only owner/);
    assert.match((await owner.req('DELETE', '/api/team/1')).json().error, /only owner/);
    await owner.req('POST', `/api/team/${yid}`, { disabled: false, role: 'owner' });
    assert.equal((await owner.req('POST', '/api/team/1', { role: 'member' })).status, 200, 'with another owner, fine');

    // Expired links: an invite after 7 days.
    const late = (await yossi.req('POST', '/api/auth/login', { email: 'yossi@acme.io', password: 'quiet river morning' }), await yossi.req('POST', '/api/team/invites', { email: 'late@acme.io' })).json();
    srv.db.run("UPDATE user_tokens SET expires = ? WHERE email = 'late@acme.io'", Date.now() - 1000);
    assert.equal((await browser().req('GET', `/api/auth/link/invite/${late.link.split('/invite/')[1]}`)).status, 410);
  } finally { await srv.app.close(); }
});

test('guessing is slowed down: per address and per account', async () => {
  const { srv, browser } = await server();
  try {
    const a = browser();
    await a.req('POST', '/api/auth/setup', OWNER);
    const g = browser();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await g.req('POST', '/api/auth/login', { email: OWNER.email, password: `guess number ${i}` })).status;
    assert.equal(last, 429);
    // Read keys never reach the team or your account.
    const key = (await a.req('POST', '/api/keys', { name: 'ci', kind: 'read' })).json().key as string;
    const r = await srv.app.inject({ method: 'GET', url: '/api/team', headers: { authorization: `Bearer ${key}` } });
    assert.equal(r.statusCode, 403);
  } finally { await srv.app.close(); }
});
