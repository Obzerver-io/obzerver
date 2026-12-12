// 0.27.4: per person. Personal MCP tokens (each acts as its person, with their role), who did what (activity), and
// Ask Obzeri counted and limited per person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { AiMeter } from '../dist/aiusage.js';
import { Db } from '../dist/db.js';
// A role per project is Obzerver Plus since 0.28.1 (enforced here, in the server).
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

type Json = Record<string, any>;
const PW = 'correct horse battery';

async function team() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-pp-'));
  const srv = await createServer({ dbFile: path.join(dir, 'o.db'), defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
  const browser = () => {
    let cookie = '';
    const req = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie, ...headers } });
      const set = r.headers['set-cookie'];
      const c = Array.isArray(set) ? set[0] : set;
      if (c) cookie = c.split(';')[0];
      return { status: r.statusCode, json: () => r.json() as Json, body: r.body };
    };
    return { req };
  };
  const owner = browser();
  assert.equal((await owner.req('POST', '/api/auth/setup', { email: 'dana@acme.io', name: 'Dana Levi', password: PW })).status, 200);
  const join = async (email: string, name: string, role: string) => {
    const link = (await owner.req('POST', '/api/team/invites', { email, role })).json().link as string;
    const b = browser();
    const r = await b.req('POST', `/api/auth/invite/${link.split('/invite/')[1]}`, { name, password: PW });
    return Object.assign(b, { id: r.json().user.id as number });
  };
  const mcp = (token: string, project?: string) => srv.app.inject({ method: 'POST', url: `/mcp${project ? `?project=${project}` : ''}`, headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  return { srv, owner, join, browser, mcp, close: async () => { await srv.app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('personal MCP tokens act as their person: their projects, their role, gone when they are', async () => {
  const t = await team();
  try {
    const vera = await t.join('vera@acme.io', 'Vera Klein', 'viewer');
    await t.owner.req('POST', '/api/projects', { name: 'Payments', slug: 'payments' });
    await t.owner.req('PUT', `/api/team/${vera.id}/projects`, { project: 'payments', role: 'none' });

    const made = await vera.req('POST', '/api/account/tokens', { name: 'Claude Code' });
    assert.equal(made.status, 200, made.body);
    const token = made.json().token as string;
    assert.match(token, /^obz_pat_/);
    const list = (await vera.req('GET', '/api/account/tokens')).json();
    assert.equal(list.tokens.length, 1);
    assert.equal(list.tokens[0].name, 'Claude Code');
    assert.equal(list.tokens[0].prefix, token.slice(0, 14));
    assert.ok(!JSON.stringify(list).includes(token), 'the token is never shown again');
    assert.deepEqual(list.projects.map((p: Json) => p.slug), ['default'], 'only the projects she can see');

    // A viewer can read over MCP (MCP is read-only), in her projects only.
    const ok = await t.mcp(token);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok(ok.json().result.tools.length > 5);
    assert.equal((await vera.req('GET', '/api/account/tokens')).json().tokens[0].lastProject, 'default');
    const no = await t.mcp(token, 'payments');
    assert.equal(no.statusCode, 403);
    assert.match(no.json().error.message, /no access to project "payments"/);
    assert.equal((await t.mcp(token, 'nope')).statusCode, 401);
    assert.equal((await t.mcp('obz_pat_madeup')).statusCode, 401);

    // Disabled: the token stops; enabled again: it works again. Revoked: gone for good.
    await t.owner.req('POST', `/api/team/${vera.id}`, { disabled: true });
    assert.equal((await t.mcp(token)).statusCode, 401);
    await t.owner.req('POST', `/api/team/${vera.id}`, { disabled: false });
    const v2 = t.browser();
    await v2.req('POST', '/api/auth/login', { email: 'vera@acme.io', password: PW });
    assert.equal((await t.mcp(token)).statusCode, 200);
    const id = (await v2.req('GET', '/api/account/tokens')).json().tokens[0].id;
    assert.equal((await t.owner.req('DELETE', `/api/account/tokens/${id}`)).status, 404, "someone else's token can't be revoked by id");
    assert.equal((await v2.req('DELETE', `/api/account/tokens/${id}`)).status, 200);
    assert.equal((await t.mcp(token)).statusCode, 401);

    // The shared project token still works.
    const shared = (await t.owner.req('POST', '/api/settings/mcp-token')).json().token as string;
    assert.equal((await t.mcp(shared)).statusCode, 200);
  } finally { await t.close(); }
});

test('activity: who did what, on the page of the thing, and in Settings → Activity for admins', async () => {
  const t = await team();
  try {
    const yossi = await t.join('yossi@acme.io', 'Yossi Cohen', 'member');
    const issue = (await yossi.req('POST', '/api/issues', { title: 'Checkout 500s', severity: 'high' })).json();
    assert.equal((await yossi.req('PATCH', `/api/issues/${issue.id}`, { status: 'resolved' })).status, 200);
    // Refused or failed changes are not activity.
    assert.equal((await yossi.req('POST', '/api/keys', { name: 'x', kind: 'ingest' })).status, 403);
    assert.equal((await yossi.req('PATCH', '/api/issues/999', { status: 'open' })).status, 404);
    await t.owner.req('POST', '/api/keys', { name: 'ci', kind: 'read' });
    await yossi.req('POST', '/api/account/password', { current: PW, next: 'river stones 42' });

    // On the issue's page.
    const last = (await yossi.req('GET', `/api/activity/last?targets=issue:${issue.id},issue:999`)).json();
    assert.deepEqual(Object.keys(last), [`issue:${issue.id}`]);
    assert.equal(last[`issue:${issue.id}`].text, `set issue #${issue.id} to resolved`);
    assert.equal(last[`issue:${issue.id}`].userName, 'Yossi Cohen');

    // The feed: newest first, with the project; account-wide changes have none.
    const feed = (await t.owner.req('GET', '/api/activity')).json();
    assert.equal(feed.days, 7);
    assert.deepEqual(feed.entries.map((e: Json) => `${e.userName}: ${e.text}${e.project ? ` [${e.project}]` : ''}`), [
      'Yossi Cohen: changed their password',
      'Dana Levi: created read API key "ci" [default]',
      `Yossi Cohen: set issue #${issue.id} to resolved [default]`,
      'Yossi Cohen: created issue "Checkout 500s" [default]',
      'Yossi Cohen: signed in for the first time, from an invite',
      'Dana Levi: invited yossi@acme.io as member',
      'Dana Levi: signed in for the first time, creating the owner account',
    ]);
    // One person's.
    const his = (await t.owner.req('GET', `/api/activity?user=${yossi.id}`)).json().entries;
    assert.equal(his.length, 4);
    // Members don't see the feed.
    assert.equal((await yossi.req('GET', '/api/activity')).status, 403);
  } finally { await t.close(); }
});

test('Ask Obzeri per person: counted, shown by name, and a daily share per person', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-ai-'));
  try {
    const db = new Db(path.join(dir, 'r.db'));
    const m = new AiMeter(db);
    const now = Date.UTC(2026, 11, 12, 12);
    m.record('default', 'claude', { input: 40_000, output: 2_000 }, true, now, 1);
    m.record('default', 'claude', { input: 30_000, output: 1_000 }, false, now, 1);
    m.record('default', 'claude', { input: 5_000, output: 500 }, true, now, 2);
    m.record('default', 'claude', { input: 1_000, output: 100 }, true, now); // no account: counted overall only
    const r = m.report(now, (id) => (id === 1 ? 'Dana Levi' : id === 2 ? 'Yossi Cohen' : null));
    assert.deepEqual(r.byPerson!.map((p: Json) => [p.name, p.questions, p.tokens]), [['Dana Levi', 1, 73_000], ['Yossi Cohen', 1, 5_500]]);
    assert.equal(r.month.questions, 3);
    // A daily share: Dana is over it, Yossi isn't; the message says whose and when it's back.
    assert.equal(m.check('u:1', now, 1), null, 'no share set yet');
    m.save({ perPersonDaily: 50_000 });
    assert.equal(m.check('u:1', now, 1)?.kind, 'person');
    assert.match(m.check('u:1', now, 1)!.error, /your daily share of Ask Obzeri \(50,000 tokens\)/);
    assert.equal(m.check('u:2', now, 2), null);
    assert.equal(m.check('u:1', now + 86400e3, 1), null, 'back the next day');
    assert.throws(() => m.save({ perPersonDaily: -1 as never }), /per person must be a number/);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('without Plus: no daily share per person and no by-person view of Ask Obzeri (use is still counted)', async () => {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0 });
  const put = await srv.app.inject({ method: 'PUT', url: '/api/ai/usage', payload: { perPersonDaily: 5000 } });
  assert.equal(put.statusCode, 402);
  assert.match(put.json().error, /part of Obzerver Plus/);
  const r = (await srv.app.inject({ url: '/api/ai/usage' })).json();
  assert.equal(r.governance, false);
  assert.equal(r.byPerson, null);
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/ai/usage', payload: { perPersonDaily: null } })).statusCode, 200, 'turning it off is fine');
  await srv.app.close();
});

test('0.28.2: sign-ins, failed sign-ins and sign-outs are activity, with the address; entries are kept as long as set', async () => {
  const t = await team();
  try {
    const bad = await t.browser().req('POST', '/api/auth/login', { email: 'dana@acme.io', password: 'not it' });
    assert.equal(bad.status, 401);
    await t.owner.req('POST', '/api/auth/logout');
    const again = t.browser();
    assert.equal((await again.req('POST', '/api/auth/login', { email: 'dana@acme.io', password: PW })).status, 200);
    const feed = (await again.req('GET', '/api/activity')).json().entries as Json[];
    assert.deepEqual(feed.slice(0, 3).map((e) => [e.action, e.userName, e.text]), [
      ['auth.login', 'Dana Levi', 'signed in with a password'],
      ['auth.logout', 'Dana Levi', 'signed out'],
      ['auth.failed', 'dana@acme.io', 'failed to sign in: wrong email or password'],
    ]);
    assert.ok(feed.slice(0, 3).every((e) => typeof e.ip === 'string' && e.ip.length > 0), 'with the address');
  } finally { await t.close(); }

  // Kept 90 days, or longer when Plus's audit log set it (a license that ends deletes nothing).
  const { Activity, activityKeepDays } = await import('../dist/activity.js');
  const { setSetting } = await import('../dist/db.js');
  const db = new Db(':memory:');
  const a = new Activity(db);
  const now = Date.now();
  for (const days of [10, 100, 300]) a.event({ action: 'x', text: `${days} days ago`, userId: null, userName: 'n' }, now - days * 86400e3);
  a.prune(now);
  assert.deepEqual(a.list({ since: 0 }).map((e: Json) => e.text), ['10 days ago']);
  setSetting(db, 'activity_keep_days', '365');
  assert.equal(activityKeepDays(db), 365);
  a.event({ action: 'x', text: '300 days ago', userId: null, userName: 'n' }, now - 300 * 86400e3);
  a.prune(now);
  assert.deepEqual(a.list({ since: 0 }).map((e: Json) => e.text), ['10 days ago', '300 days ago']);
});
