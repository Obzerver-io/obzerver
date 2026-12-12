// 0.27.1: roles. What a viewer, member and admin can and can't do; that only owners touch owners; a different role in one
// project (including none, which hides it); and that every listed route exists and every write route is listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { ROUTES, needOf, deniedText, ROLE_PERMISSIONS } from '../dist/permissions.js';
// A role per project is Obzerver Plus since 0.28.1 (enforced here, in the server).
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';

type Json = Record<string, any>;
const PW = 'correct horse battery';

async function team() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-roles-'));
  const srv = await createServer({ dbFile: path.join(dir, 'o.db'), defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0, plus: UNLIMITED_PLAN });
  const browser = () => {
    let cookie = '';
    const req = async (method: string, url: string, body?: unknown, project?: string) => {
      const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie, ...(project ? { 'x-obzerver-project': project } : {}) } });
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
    const inv = await owner.req('POST', '/api/team/invites', { email, role });
    assert.equal(inv.status, 200, inv.body);
    const b = browser();
    const r = await b.req('POST', `/api/auth/invite/${inv.json().link.split('/invite/')[1]}`, { name, password: PW });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json().user.role, role);
    return Object.assign(b, { id: r.json().user.id as number });
  };
  return { srv, dir, owner, join, browser, close: async () => { await srv.app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('viewer, member, admin: each can do what its role says, and the refusal says what it takes', async () => {
  const t = await team();
  try {
    const viewer = await t.join('vera@acme.io', 'Vera', 'viewer');
    const member = await t.join('yossi@acme.io', 'Yossi', 'member');
    const admin = await t.join('noa@acme.io', 'Noa', 'admin');

    // Everyone reads.
    for (const b of [viewer, member, admin]) assert.equal((await b.req('GET', '/api/overview?from=0&to=1')).status, 200);

    // A viewer changes nothing.
    const triage = await viewer.req('PATCH', '/api/errors/abc', { status: 'resolved' });
    assert.equal(triage.status, 403);
    assert.equal(triage.json().error, "Your role (viewer) can't do this: it takes a member or above.");
    for (const [m, u, b] of [['POST', '/api/ai/ask', { question: 'why?' }], ['POST', '/api/alerts', { name: 'x' }], ['POST', '/api/keys', { name: 'x', kind: 'ingest' }], ['PUT', '/api/redaction', {}], ['POST', '/api/team/invites', { email: 'x@acme.io' }]] as const)
      assert.equal((await viewer.req(m, u, b)).status, 403, `viewer: ${m} ${u}`);

    // A member works on problems: past the role check (whatever the handler then says), but no keys or settings.
    for (const [m, u, b] of [['PATCH', '/api/errors/abc', { status: 'resolved' }], ['POST', '/api/ai/ask', { question: 'why?' }], ['POST', '/api/alerts/evaluate', undefined]] as const)
      assert.notEqual((await member.req(m, u, b)).status, 403, `member: ${m} ${u}`);
    const key = await member.req('POST', '/api/keys', { name: 'x', kind: 'ingest' });
    assert.equal(key.status, 403);
    assert.match(key.json().error, /takes an admin or above/);
    assert.equal((await member.req('PUT', '/api/settings/email', { smtpUrl: '' })).status, 403);

    // An admin: keys, settings and the team; not projects, and not owners.
    assert.equal((await admin.req('POST', '/api/keys', { name: 'ci', kind: 'read' })).status, 200);
    assert.equal((await admin.req('POST', '/api/team/invites', { email: 'eli@acme.io', role: 'member' })).status, 200);
    assert.equal((await admin.req('POST', '/api/team/invites', { email: 'eli2@acme.io', role: 'owner' })).json().error, 'Only an owner can make someone an owner.');
    assert.equal((await admin.req('POST', '/api/team/1', { role: 'member' })).json().error, 'Only an owner can change an owner.');
    assert.equal((await admin.req('POST', '/api/team/1/reset')).status, 403, 'no reset link for an owner');
    assert.equal((await admin.req('POST', `/api/team/${admin.id}`, { role: 'owner' })).status, 403, 'no promoting yourself');
    assert.equal((await admin.req('POST', `/api/team/${viewer.id}`, { role: 'member' })).status, 200, 'promotes a viewer');
    assert.equal((await viewer.req('PATCH', '/api/errors/abc', { status: 'resolved' })).status !== 403, true, 'the new role applies on the next request');
    const proj = await admin.req('POST', '/api/projects', { name: 'Payments' });
    assert.equal(proj.status, 403);
    assert.match(proj.json().error, /takes an owner/);

    // The team page tells each what they can do.
    assert.equal((await member.req('GET', '/api/team')).json().canManage, false);
    const asAdmin = (await admin.req('GET', '/api/team')).json();
    assert.equal(asAdmin.canManage, true);
    assert.deepEqual(asAdmin.users.map((u: Json) => u.role), ['owner', 'admin', 'member', 'member']);
    assert.equal(asAdmin.invites.length, 1);
    assert.deepEqual((await member.req('GET', '/api/auth')).json().permissions.viewer, ['data.view']);
      } finally { await t.close(); }
});

test('a different role in one project; none hides it', async () => {
  const t = await team();
  try {
    const vera = await t.join('vera@acme.io', 'Vera', 'viewer');
    const yossi = await t.join('yossi@acme.io', 'Yossi', 'member');
    assert.equal((await t.owner.req('POST', '/api/projects', { name: 'Payments', slug: 'payments' })).status, 200);

    // Vera: viewer by default, member in payments.
    assert.equal((await t.owner.req('PUT', `/api/team/${vera.id}/projects`, { project: 'payments', role: 'member' })).status, 200);
    assert.notEqual((await vera.req('PATCH', '/api/errors/abc', { status: 'resolved' }, 'payments')).status, 403);
    assert.equal((await vera.req('PATCH', '/api/errors/abc', { status: 'resolved' })).status, 403, 'still a viewer in the default project');
    assert.deepEqual((await vera.req('GET', '/api/auth')).json().user.projects, { payments: 'member' });

    // Yossi: no access to payments. It isn't listed, and naming it is refused.
    assert.equal((await t.owner.req('PUT', `/api/team/${yossi.id}/projects`, { project: 'payments', role: 'none' })).status, 200);
    assert.deepEqual((await yossi.req('GET', '/api/projects')).json().map((p: Json) => p.slug), ['default']);
    const no = await yossi.req('GET', '/api/overview?from=0&to=1', undefined, 'payments');
    assert.equal(no.status, 403);
    assert.equal(no.json().error, 'You have no access to this project: it takes a viewer or above.');
    assert.deepEqual((await t.owner.req('GET', '/api/projects')).json().map((p: Json) => p.slug).sort(), ['default', 'payments'], 'owners see every project');

    // Back to the default; a bad role or project is refused; owners have no per-project role.
    assert.equal((await t.owner.req('PUT', `/api/team/${yossi.id}/projects`, { project: 'payments', role: null })).status, 200);
    assert.equal((await yossi.req('GET', '/api/overview?from=0&to=1', undefined, 'payments')).status, 200);
    assert.equal((await t.owner.req('PUT', `/api/team/${yossi.id}/projects`, { project: 'payments', role: 'owner' })).status, 400);
    assert.equal((await t.owner.req('PUT', `/api/team/${yossi.id}/projects`, { project: 'nope', role: 'viewer' })).status, 404);
    assert.equal((await t.owner.req('PUT', '/api/team/1/projects', { project: 'payments', role: 'viewer' })).status, 409);
    // A member can't hand out project roles, nor change their own.
    assert.equal((await yossi.req('PUT', `/api/team/${vera.id}/projects`, { project: 'payments', role: 'admin' })).status, 403);

    // Deleting the project takes its roles with it.
    assert.equal((await t.owner.req('DELETE', '/api/projects/payments')).status, 200);
    assert.deepEqual((await vera.req('GET', '/api/auth')).json().user.projects, {});
  } finally { await t.close(); }
});

test('every listed route exists, every route that changes something is listed, and the text names the role it takes', async () => {
  const t = await team();
  try {
    for (const k of Object.keys(ROUTES)) {
      const [method, url] = k.split(' ');
      assert.ok(t.srv.app.hasRoute({ method: method as 'GET', url }), `${k} is listed but there is no such route`);
    }
    // A write that isn't listed has no permission (and the server refuses to start with one: see onRoute in server.ts).
    assert.equal(needOf('POST', '/api/something-new'), null);
    assert.deepEqual(needOf('GET', '/api/something-new'), { perm: 'data.view', scope: 'project' });
    assert.equal(deniedText('projects.manage', 'admin'), "Your role (admin) can't do this: it takes an owner.");
    // Each role has everything the one below it has.
    const order = ['viewer', 'member', 'admin', 'owner'] as const;
    for (let i = 1; i < order.length; i++) for (const p of ROLE_PERMISSIONS[order[i - 1]]) assert.ok(ROLE_PERMISSIONS[order[i]].includes(p), `${order[i]} lacks ${p}`);
  } finally { await t.close(); }
});

