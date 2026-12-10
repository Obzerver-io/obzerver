// 0.27.3: sign in with Google, Microsoft, GitHub or any OIDC provider. A fake provider plays each part: discovery,
// the token endpoint (checking the PKCE verifier) and GitHub's API. Who gets in: a linked account, an account with the
// same verified email, a pending invite, an email domain that may join; and who doesn't.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from '../dist/server.js';
import { cleanJoin, MSA_TENANT } from '../dist/sso.js';

type Json = Record<string, any>;
const PW = 'correct horse battery';
const jwt = (claims: Json) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`;

/** The provider side: codes handed out by the test, each with the claims (or GitHub user) it stands for. */
async function fakeProvider() {
  const codes = new Map<string, { claims?: Json; gh?: { user: Json; emails: Json[] }; challenge: string }>();
  let base = '';
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }).on('end', () => {
      const send = (code: number, j: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      const url = new URL(req.url!, base);
      if (url.pathname === '/.well-known/openid-configuration') return send(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` });
      if (url.pathname === '/token' || url.pathname === '/gh/token') {
        const f = new URLSearchParams(raw);
        const c = codes.get(f.get('code') ?? '');
        codes.delete(f.get('code') ?? '');
        if (!c || f.get('client_secret') !== 'shh-secret') return send(400, { error: 'invalid_grant', error_description: 'bad code' });
        // PKCE: the verifier must hash to the challenge the start sent.
        if (crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
        return c.gh ? send(200, { access_token: `gh-${f.get('code')}`, token_type: 'bearer' }) : send(200, { access_token: 'at', id_token: jwt(c.claims!) });
      }
      if (url.pathname === '/gh/api/user' || url.pathname === '/gh/api/user/emails') {
        const who = ghTokens.get(String(req.headers.authorization).replace('Bearer ', ''));
        if (!who) return send(401, {});
        return send(200, url.pathname.endsWith('emails') ? who.emails : who.user);
      }
      send(404, {});
    });
  });
  const ghTokens = new Map<string, { user: Json; emails: Json[] }>();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    base, srv,
    /** Stands in for the person signing in at the provider: a code for these claims (the nonce and challenge from the start). */
    code(start: URL, claims: Json | ((nonce: string) => Json)) {
      const code = crypto.randomBytes(6).toString('hex');
      const nonce = start.searchParams.get('nonce') ?? '';
      codes.set(code, { claims: typeof claims === 'function' ? claims(nonce) : { nonce, ...claims }, challenge: start.searchParams.get('code_challenge')! });
      return code;
    },
    ghCode(start: URL, user: Json, emails: Json[]) {
      const code = crypto.randomBytes(6).toString('hex');
      codes.set(code, { gh: { user, emails }, challenge: start.searchParams.get('code_challenge')! });
      ghTokens.set(`gh-${code}`, { user, emails });
      return code;
    },
  };
}

async function setup() {
  const idp = await fakeProvider();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-sso-'));
  const srv = await createServer({
    dbFile: path.join(dir, 'o.db'), defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0, publicUrl: 'https://obz.acme.io',
    ssoEndpoints: { microsoft: { authorize: `${idp.base}/authorize`, token: `${idp.base}/token` }, github: { authorize: `${idp.base}/gh/authorize`, token: `${idp.base}/gh/token`, api: `${idp.base}/gh/api` } },
  });
  const browser = () => {
    let cookie = '';
    const req = async (method: string, url: string, body?: unknown) => {
      const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie } });
      const set = r.headers['set-cookie'];
      const c = Array.isArray(set) ? set[0] : set;
      if (c) cookie = c.split(';')[0];
      return { status: r.statusCode, json: () => r.json() as Json, body: r.body, location: String(r.headers.location ?? '') };
    };
    /** Start at Obzerver, come back from the provider with `make(start)` as the code. */
    const signIn = async (provider: string, make: (start: URL) => string, link = false) => {
      const s = await req('GET', `/api/auth/sso/${provider}/start${link ? '?link=1' : ''}`);
      assert.equal(s.status, 302, s.body);
      const start = new URL(s.location);
      assert.equal(start.searchParams.get('redirect_uri'), `https://obz.acme.io/api/auth/sso/${provider}/callback`);
      assert.equal(start.searchParams.get('code_challenge_method'), 'S256');
      const back = await req('GET', `/api/auth/sso/${provider}/callback?code=${make(start)}&state=${start.searchParams.get('state')}`);
      assert.equal(back.status, 302);
      return { location: back.location, error: new URL(back.location, 'https://x').searchParams.get('sso_error'), start };
    };
    return { req, signIn };
  };
  const owner = browser();
  assert.equal((await owner.req('POST', '/api/auth/setup', { email: 'dana@acme.io', name: 'Dana Levi', password: PW })).status, 200);
  return { idp, srv, owner, browser, close: async () => { await srv.app.close(); idp.srv.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const now = () => Math.floor(Date.now() / 1000);

test('OIDC: set up by an admin; an invited person, a domain that may join, an existing account, and who is refused', async () => {
  const t = await setup();
  try {
    const { owner, idp } = t;
    // Set up: an OIDC provider by issuer URL. The secret is never shown back.
    const add = await owner.req('POST', '/api/settings/sso/providers', { kind: 'oidc', name: 'Acme SSO', issuer: idp.base, clientId: 'obz', clientSecret: 'shh-secret' });
    assert.equal(add.status, 200, add.body);
    assert.equal(add.json().provider.id, 'oidc-1');
    const list = (await owner.req('GET', '/api/settings/sso')).json();
    assert.equal(list.providers[0].clientSecret, 'shh-••••');
    assert.equal(list.callbackBase, 'https://obz.acme.io/api/auth/sso/');
    // The sign-in page lists it.
    assert.deepEqual((await t.browser().req('GET', '/api/auth')).json().sso, [{ id: 'oidc-1', kind: 'oidc', name: 'Acme SSO' }]);
    const claims = (email: string, extra: Json = {}) => (start: URL) => idp.code(start, { iss: idp.base, aud: 'obz', exp: now() + 300, sub: `sub-${email}`, email, email_verified: true, name: email.split('@')[0], ...extra });

    // No account, no invite, no domain: refused, with what to do.
    const stranger = t.browser();
    const no = await stranger.signIn('oidc-1', claims('eve@acme.io'));
    assert.equal(no.location.split('?')[0], '/');
    assert.equal(no.error, 'There is no Obzerver account for eve@acme.io. Ask an admin to invite you.');
    assert.equal((await stranger.req('GET', '/api/auth')).json().ok, false);

    // An invite: the person signs in with the provider instead of setting a password; the invite is used up.
    await owner.req('POST', '/api/team/invites', { email: 'noa@acme.io', role: 'admin' });
    const noa = t.browser();
    assert.equal((await noa.signIn('oidc-1', claims('noa@acme.io'))).location, '/');
    const me = (await noa.req('GET', '/api/auth')).json().user;
    assert.deepEqual([me.email, me.role, me.password, me.signIns], ['noa@acme.io', 'admin', false, ['oidc-1']]);
    assert.equal((await owner.req('GET', '/api/team')).json().invites.length, 0);
    // No password yet: password sign-in doesn't work, and the first one is set without a current one.
    assert.equal((await t.browser().req('POST', '/api/auth/login', { email: 'noa@acme.io', password: '' })).status, 401);
    assert.equal((await noa.req('POST', '/api/account/password', { next: 'river stones 42' })).status, 200);
    assert.equal((await t.browser().req('POST', '/api/auth/login', { email: 'noa@acme.io', password: 'river stones 42' })).status, 200);

    // A domain that may join, with a role.
    assert.equal((await owner.req('PUT', '/api/settings/sso/join', { domains: 'acme.io, @Acme.co.il', role: 'viewer' })).status, 200);
    const yossi = t.browser();
    assert.equal((await yossi.signIn('oidc-1', claims('yossi@acme.co.il', { name: 'Yossi Cohen' }))).location, '/');
    assert.deepEqual(((await yossi.req('GET', '/api/auth')).json().user as Json).role, 'viewer');
    assert.equal(((await yossi.req('GET', '/api/auth')).json().user as Json).name, 'Yossi Cohen');

    // An existing account with the same verified email: connected, then found by the provider's id next time, even
    // if the email at the provider changed.
    const dana = t.browser();
    assert.equal((await dana.signIn('oidc-1', claims('dana@acme.io'))).location, '/');
    assert.equal(((await dana.req('GET', '/api/auth')).json().user as Json).id, 1);
    const again = t.browser();
    assert.equal((await again.signIn('oidc-1', claims('dana@acme.io', { email: 'dana.levi@elsewhere.io' }))).location, '/');
    assert.equal(((await again.req('GET', '/api/auth')).json().user as Json).id, 1);

    // An unverified email matches nothing.
    const unverified = await t.browser().signIn('oidc-1', claims('ron@acme.io', { email_verified: false }));
    assert.match(unverified.error!, /didn't confirm your email/);

    // Tokens that aren't right: another issuer, another app, expired, another sign-in's nonce.
    for (const [bad, why] of [[{ iss: 'https://evil.example' }, /not from Acme SSO/], [{ aud: 'other-app' }, /another application/], [{ exp: now() - 3600 }, /expired/], [{ nonce: 'stale' }, /not for this sign-in/]] as const)
      assert.match((await t.browser().signIn('oidc-1', claims('dana@acme.io', bad))).error!, why);
    // A callback can't be replayed, or forged without a start.
    const s = await t.browser().req('GET', '/api/auth/sso/oidc-1/callback?code=x&state=made-up');
    assert.match(decodeURIComponent(s.location), /took too long or was already used/);

    // Disabled accounts stay out.
    const noaId = me.id as number;
    await owner.req('POST', `/api/team/${noaId}`, { disabled: true });
    assert.equal((await t.browser().signIn('oidc-1', claims('noa@acme.io'))).error, 'This account is disabled. Ask an admin.');

    // Turned off: not on the sign-in page, and starting it is refused.
    await owner.req('PUT', '/api/settings/sso/providers/oidc-1', { enabled: false });
    assert.deepEqual((await t.browser().req('GET', '/api/auth')).json().sso, []);
    assert.match(decodeURIComponent((await t.browser().req('GET', '/api/auth/sso/oidc-1/start')).location), /turned off/);
  } finally { await t.close(); }
});

test('GitHub and Microsoft: their own ways of saying who someone is', async () => {
  const t = await setup();
  try {
    const { owner, idp } = t;
    for (const kind of ['github', 'microsoft']) assert.equal((await owner.req('POST', '/api/settings/sso/providers', { kind, clientId: 'obz', clientSecret: 'shh-secret' })).status, 200);
    assert.equal((await owner.req('POST', '/api/settings/sso/providers', { kind: 'github', clientId: 'x', clientSecret: 'y' })).status, 409, 'one GitHub');
    await owner.req('PUT', '/api/settings/sso/join', { domains: ['acme.io'], role: 'member' });

    // GitHub: the primary email, only if verified.
    const gh = t.browser();
    const ok = await gh.signIn('github', (s) => idp.ghCode(s, { id: 77, login: 'vera-k', name: 'Vera Klein' }, [{ email: 'vera@acme.io', primary: true, verified: true }, { email: 'v@other.io', primary: false, verified: true }]));
    assert.equal(ok.location, '/', ok.error ?? '');
    assert.equal(ok.start.searchParams.get('scope'), 'read:user user:email');
    assert.deepEqual([((await gh.req('GET', '/api/auth')).json().user as Json).email, ((await gh.req('GET', '/api/auth')).json().user as Json).name], ['vera@acme.io', 'Vera Klein']);
    assert.equal((await t.browser().signIn('github', (s) => idp.ghCode(s, { id: 78, login: 'x' }, [{ email: 'x@acme.io', primary: true, verified: false }]))).error, 'Verify your primary email on GitHub first.');

    // Microsoft: a work account's email counts only with xms_edov (the tenant owns the domain); personal accounts are verified.
    const tid = '72f988bf-86f1-41af-91ab-2d7cd011db47';
    const ms = (email: string, extra: Json = {}) => (s: URL) => idp.code(s, { iss: `https://login.microsoftonline.com/${extra.tid ?? tid}/v2.0`, tid, aud: 'obz', exp: now() + 300, sub: `ms-${email}`, email, name: 'Someone', ...extra });
    assert.match((await t.browser().signIn('microsoft', ms('ron@acme.io'))).error!, /xms_edov/);
    const ron = t.browser();
    assert.equal((await ron.signIn('microsoft', ms('ron@acme.io', { xms_edov: true }))).location, '/');
    assert.equal(((await ron.req('GET', '/api/auth')).json().user as Json).role, 'member');
    // A personal Microsoft account, matched to an existing account.
    const dana = t.browser();
    assert.equal((await dana.signIn('microsoft', ms('dana@acme.io', { tid: MSA_TENANT }))).location, '/');
    assert.equal(((await dana.req('GET', '/api/auth')).json().user as Json).id, 1);
    // The issuer has to be Microsoft's for that tenant; a set tenant refuses others.
    assert.match((await t.browser().signIn('microsoft', ms('ron@acme.io', { iss: 'https://login.microsoftonline.com/x/v2.0', xms_edov: true }))).error!, /not from Microsoft/);
    await owner.req('PUT', '/api/settings/sso/providers/microsoft', { tenant: '11111111-2222-3333-4444-555555555555' });
    assert.match((await t.browser().signIn('microsoft', ms('ron@acme.io', { xms_edov: true }))).error!, /another organization/);
  } finally { await t.close(); }
});

test('connecting and disconnecting on Account; an account always keeps a way in', async () => {
  const t = await setup();
  try {
    const { owner, idp } = t;
    await owner.req('POST', '/api/settings/sso/providers', { kind: 'oidc', issuer: idp.base, clientId: 'obz', clientSecret: 'shh-secret' });
    // Dana, signed in with her password, connects the provider: its email doesn't have to match.
    const c = await owner.signIn('oidc-1', (s) => idp.code(s, { iss: idp.base, aud: 'obz', exp: now() + 300, sub: 'dana-at-idp', email: 'dlevi@personal.io', email_verified: false }), true);
    assert.equal(c.location, '/account?connected=oidc-1');
    const acc = (await owner.req('GET', '/api/account')).json();
    assert.deepEqual(acc.identities.map((i: Json) => [i.provider, i.email, i.name]), [['oidc-1', 'dlevi@personal.io', 'OpenID Connect']]);
    // Someone else can't take it over by connecting the same provider account.
    await owner.req('POST', '/api/team/invites', { email: 'eli@acme.io' });
    const invite = (await owner.req('POST', '/api/team/invites', { email: 'eli@acme.io' })).json().link.split('/invite/')[1];
    const eli = t.browser();
    await eli.req('POST', `/api/auth/invite/${invite}`, { name: 'Eli', password: PW });
    const steal = await eli.signIn('oidc-1', (s) => idp.code(s, { iss: idp.base, aud: 'obz', exp: now() + 300, sub: 'dana-at-idp' }), true);
    assert.equal(steal.error, 'This OpenID Connect account is already connected to dana@acme.io.');
    assert.equal(steal.location.split('?')[0], '/account');
    // Disconnect: fine with a password; the last way in can't go.
    assert.equal((await owner.req('DELETE', `/api/account/identities/${acc.identities[0].id}`)).status, 200);
    await owner.req('PUT', '/api/settings/sso/join', { domains: 'acme.io' });
    const ron = t.browser();
    await ron.signIn('oidc-1', (s) => idp.code(s, { iss: idp.base, aud: 'obz', exp: now() + 300, sub: 'ron', email: 'ron@acme.io', email_verified: true }));
    const only = (await ron.req('GET', '/api/account')).json().identities[0].id;
    assert.equal((await ron.req('DELETE', `/api/account/identities/${only}`)).json().error, 'This is your only way to sign in: set a password first.');
    // Members can't see or change providers.
    assert.equal((await ron.req('GET', '/api/settings/sso')).status, 403);
  } finally { await t.close(); }
});

test('who may join by domain: real domains, not public mail services, and never as owner', () => {
  assert.deepEqual(cleanJoin({ domains: 'Acme.io @acme.co.il,acme.io', role: 'viewer' }), { domains: ['acme.io', 'acme.co.il'], role: 'viewer' });
  assert.throws(() => cleanJoin({ domains: 'gmail.com' }), /Anyone can get an address at gmail.com/);
  assert.throws(() => cleanJoin({ domains: 'not a domain' }), /isn't a domain/);
  assert.throws(() => cleanJoin({ domains: 'acme.io', role: 'owner' }), /admin, member or viewer/);
});
