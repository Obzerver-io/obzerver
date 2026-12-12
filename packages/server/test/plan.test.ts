// 0.28.0: Free's limits, and Plus lifting them. A stand-in for @obzerver/plus takes "valid" and "expired" licenses,
// the way the real package answers (the real package's license tests live in its own repository).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../dist/server.js';
import { FREE_LIMITS } from '../dist/plus.js';

type Json = Record<string, any>;
const PW = 'correct horse battery';
const fakePlus = {
  name: '@obzerver/plus', version: '0.28.0',
  activate: ({ license }: { license: string | null }) => license === 'OBZPLUS1.valid'
    ? { tier: 'plus', licensee: 'Acme Ltd', email: 'it@acme.com', expires: null, licenseId: 'l1', limits: { accounts: 12, projects: null, slosPerProject: null, statusPagesPerProject: null, historyDays: 3650, statusBranding: false } }
    : { tier: 'free', problem: license ? 'This license ended on 2026-01-01. Renew it to keep Obzerver Plus.' : undefined },
};

async function start(plus: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-plan-'));
  const srv = await createServer({ dbFile: path.join(dir, 'o.db'), defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0, plus: plus as never });
  let cookie = '';
  const req = async (method: string, url: string, body?: unknown) => {
    const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { cookie } });
    const set = r.headers['set-cookie'];
    const c = Array.isArray(set) ? set[0] : set;
    if (c) cookie = c.split(';')[0];
    return { status: r.statusCode, json: () => r.json() as Json, body: r.body };
  };
  await req('POST', '/api/auth/setup', { email: 'dana@acme.io', name: 'Dana Levi', password: PW });
  return { srv, req, close: async () => { await srv.app.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const slo = (n: number) => ({ name: `SLO ${n}`, kind: 'availability', target: 99.5, windowDays: 30, scope: { type: 'service', service: 'api' } });
const page = (n: number) => ({ title: `Status ${n}`, slug: `status-${n}`, components: [] });

test("Free: each limit is reached with a message that says what lifts it", async () => {
  const t = await start(null);
  try {
    const plan = (await t.req('GET', '/api/plus')).json();
    assert.equal(plan.tier, 'free');
    assert.deepEqual(plan.limits, FREE_LIMITS);
    assert.deepEqual(FREE_LIMITS, { accounts: 10, projects: 3, slosPerProject: 1, statusPagesPerProject: 1, historyDays: 30, statusBranding: true });
    assert.equal(plan.package, null);

    // Projects: the default one plus two more.
    for (const name of ['Two', 'Three']) assert.equal((await t.req('POST', '/api/projects', { name })).status, 200);
    const p4 = await t.req('POST', '/api/projects', { name: 'Four' });
    assert.equal(p4.status, 402);
    assert.equal(p4.json().error, 'Obzerver Free has up to 3 projects. Obzerver Plus lifts this: Settings → Plus.');

    // Accounts: 1 owner + 9 invites; the 10th invite is refused, a new invite to someone already invited isn't.
    for (let i = 1; i <= 9; i++) assert.equal((await t.req('POST', '/api/team/invites', { email: `p${i}@acme.io` })).status, 200, `invite ${i}`);
    const over = await t.req('POST', '/api/team/invites', { email: 'p10@acme.io' });
    assert.equal(over.status, 402);
    assert.match(over.json().error, /up to 10 accounts \(pending invites count\)/);
    assert.equal((await t.req('POST', '/api/team/invites', { email: 'p3@acme.io' })).status, 200, 'inviting again replaces the old invite');

    // One SLO and one status page per project.
    assert.equal((await t.req('POST', '/api/slos', slo(1))).status, 200);
    const s2 = await t.req('POST', '/api/slos', slo(2));
    assert.equal(s2.status, 402);
    assert.match(s2.json().error, /up to 1 SLO per project/);
    assert.equal((await t.req('POST', '/api/status-pages', page(1))).status, 200);
    assert.equal((await t.req('POST', '/api/status-pages', page(2))).status, 402);
    // The public page says Powered by Obzerver.
    assert.match((await t.srv.app.inject({ url: '/status/status-1' })).body, /Powered by Obzerver/);

    // A license without the package does nothing, and says why.
    const lic = await t.req('PUT', '/api/plus/license', { license: 'OBZPLUS1.valid' });
    assert.equal(lic.status, 402);
    assert.match(lic.json().error, /Install Obzerver Plus/);
    const used = (await t.req('GET', '/api/plus')).json().used;
    assert.deepEqual([used.accounts, used.projects, used.slosPerProject, used.statusPagesPerProject, used.historyDays], [10, 3, 1, 1, 30]);
  } finally { await t.close(); }
});

test('Plus: a valid license lifts the limits; an expired one is refused; removing it goes back to Free', async () => {
  const t = await start(fakePlus);
  try {
    assert.equal((await t.req('GET', '/api/plus')).json().tier, 'free', 'the package alone changes nothing');
    const bad = await t.req('PUT', '/api/plus/license', { license: 'OBZPLUS1.expired' });
    assert.equal(bad.status, 402);
    assert.match(bad.json().error, /ended on 2026-01-01/);

    const ok = await t.req('PUT', '/api/plus/license', { license: 'OBZPLUS1.valid' });
    assert.equal(ok.status, 200, ok.body);
    const p = ok.json();
    assert.deepEqual([p.tier, p.licensee, p.licenseFrom, p.package.name], ['plus', 'Acme Ltd', 'settings', '@obzerver/plus']);
    for (const name of ['Two', 'Three', 'Four', 'Five']) assert.equal((await t.req('POST', '/api/projects', { name })).status, 200);
    for (let n = 1; n <= 3; n++) assert.equal((await t.req('POST', '/api/slos', slo(n))).status, 200);
    for (let n = 1; n <= 2; n++) assert.equal((await t.req('POST', '/api/status-pages', page(n))).status, 200);
    assert.doesNotMatch((await t.srv.app.inject({ url: '/status/status-1' })).body, /Powered by Obzerver/);
    // The license's own account limit (12) applies.
    for (let i = 1; i <= 11; i++) assert.equal((await t.req('POST', '/api/team/invites', { email: `p${i}@acme.io` })).status, 200);
    assert.match((await t.req('POST', '/api/team/invites', { email: 'p12@acme.io' })).json().error, /up to 12 accounts/);
    // Who did it.
    assert.equal((await t.req('GET', '/api/activity')).json().entries.find((e: Json) => e.action === 'PUT /api/plus/license').text, 'added an Obzerver Plus license');

    assert.equal((await t.req('DELETE', '/api/plus/license')).json().tier, 'free');
    assert.equal((await t.req('POST', '/api/projects', { name: 'Six' })).status, 402, 'back to Free: no new projects past 3 (the existing ones stay)');
  } finally { await t.close(); }
});

test('the license can come from the environment; only owners change it', async () => {
  process.env.OBZERVER_LICENSE = 'OBZPLUS1.valid';
  const t = await start(fakePlus);
  try {
    const p = (await t.req('GET', '/api/plus')).json();
    assert.deepEqual([p.tier, p.licenseFrom], ['plus', 'env']);
    const link = (await t.req('POST', '/api/team/invites', { email: 'noa@acme.io', role: 'admin' })).json().link as string;
    const noa = await t.srv.app.inject({ method: 'POST', url: `/api/auth/invite/${link.split('/invite/')[1]}`, payload: { name: 'Noa', password: PW } });
    const cookie = String(noa.headers['set-cookie']).split(';')[0];
    const tryRemove = await t.srv.app.inject({ method: 'DELETE', url: '/api/plus/license', headers: { cookie } });
    assert.equal(tryRemove.statusCode, 403);
    assert.equal((await t.srv.app.inject({ url: '/api/plus', headers: { cookie } })).json().tier, 'plus', 'everyone sees the plan');
  } finally { delete process.env.OBZERVER_LICENSE; await t.close(); }
});
