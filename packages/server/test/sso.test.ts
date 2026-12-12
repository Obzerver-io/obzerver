// 0.27.3: sign in with Google, Microsoft or GitHub. A fake provider plays each part: the token endpoint (checking the
// PKCE verifier) and GitHub's API. Who gets in: a linked account, an account with the same verified email, a pending
// invite. Any OpenID Connect provider and joining by email domain are Obzerver Plus since 0.28.1 (tested there).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from '../dist/server.js';
import { MSA_TENANT } from '../dist/sso.js';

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

test('GitHub and Microsoft: their own ways of saying who someone is', async () => {
  const t = await setup();
  try {
    const { owner, idp } = t;
    for (const kind of ['github', 'microsoft']) assert.equal((await owner.req('POST', '/api/settings/sso/providers', { kind, clientId: 'obz', clientSecret: 'shh-secret' })).status, 200);
    assert.equal((await owner.req('POST', '/api/settings/sso/providers', { kind: 'github', clientId: 'x', clientSecret: 'y' })).status, 409, 'one GitHub');
    for (const email of ['vera@acme.io', 'ron@acme.io']) await owner.req('POST', '/api/team/invites', { email, role: 'member' });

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

test('without Plus: no OpenID Connect provider, no joining by domain, no role per project', async () => {
  const t = await setup();
  try {
    const { owner, idp } = t;
    const oidc = await owner.req('POST', '/api/settings/sso/providers', { kind: 'oidc', issuer: idp.base, clientId: 'obz', clientSecret: 'shh-secret' });
    assert.equal(oidc.status, 402);
    assert.match(oidc.json().error, /part of Obzerver Plus/);
    // Joining by domain is Plus's own route: not there without Plus installed (402 when installed but unlicensed).
    assert.equal((await owner.req('PUT', '/api/settings/sso/join', { domains: 'acme.io' })).status, 404);
    const s = (await owner.req('GET', '/api/settings/sso')).json();
    assert.equal(s.join, null);
    assert.deepEqual(s.kinds.filter((k: Json) => !k.available).map((k: Json) => k.kind), ['oidc']);
    // A role per project: setting one needs Plus; putting a project back to the default doesn't.
    await owner.req('POST', '/api/team/invites', { email: 'eli@acme.io' });
    const invite = (await owner.req('POST', '/api/team/invites', { email: 'eli@acme.io' })).json().link.split('/invite/')[1];
    await t.browser().req('POST', `/api/auth/invite/${invite}`, { name: 'Eli', password: PW });
    const eli = (await owner.req('GET', '/api/team')).json().users.find((u: Json) => u.email === 'eli@acme.io');
    assert.equal((await owner.req('PUT', `/api/team/${eli.id}/projects`, { project: 'default', role: 'viewer' })).status, 402);
    assert.equal((await owner.req('PUT', `/api/team/${eli.id}/projects`, { project: 'default', role: null })).status, 200);
  } finally { await t.close(); }
});
