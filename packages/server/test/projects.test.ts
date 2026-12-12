// Projects: isolation of data, configuration, keys and tokens; per-project files; upgrade of an existing database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { UNLIMITED_PLAN } from './fixtures/unlimited-plan.ts';
import { Db, bootstrap } from '../dist/db.js';

type Json = Record<string, any>;

let seq = 0;
function payload(service: string, n: number, opts: { fail?: boolean; ts?: number } = {}): IngestPayload {
  const ts = opts.ts ?? Date.now() - 60000;
  const traces = Array.from({ length: n }, (_, i) => ({
    traceId: (++seq).toString(16).padStart(32, '0'), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http' as const, name: 'GET /items', method: 'GET', route: '/items', path: '/items',
    status: opts.fail ? 500 : 200, ts: ts + i * 10, duration: 12, userId: null, failed: !!opts.fail, errorClass: opts.fail ? 'Error' : null, fingerprint: opts.fail ? `fp-${service}` : null,
    errorMessage: opts.fail ? 'boom' : null, queue: null, queueWait: null, attempt: null, sampled: false,
  }));
  return { sdk: { name: '@obzerver/node', version: '0.22.2' }, service: { id: service, version: '1.0.0', instance: 'h:1' }, traces } as unknown as IngestPayload;
}

async function harness(dbFile = ':memory:') {
  const srv = await createServer({ dbFile, defaultKey: 'key_default', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0, publicUrl: 'https://obz.acme.io', plus: UNLIMITED_PLAN });
  const req = async (method: string, url: string, body?: unknown, project?: string, headers: Record<string, string> = {}) => {
    const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: { ...(project ? { 'x-obzerver-project': project } : {}), ...headers } });
    return { status: r.statusCode, json: () => r.json() as Json, body: r.body };
  };
  const ingest = (key: string, p: IngestPayload) => srv.app.inject({ method: 'POST', url: '/v1/ingest', payload: p as never, headers: { 'x-obzerver-key': key } });
  return { srv, req, ingest };
}

test('projects keep data, configuration, keys and tokens apart', async (t) => {
  const { srv, req, ingest } = await harness();
  let acmeKey = '';

  await t.test('the default project exists; a new project gets its own ingest key', async () => {
    assert.deepEqual((await req('GET', '/api/projects')).json().map((p: Json) => p.slug), ['default']);
    assert.equal((await req('POST', '/api/projects', { name: '' })).status, 400);
    const p = (await req('POST', '/api/projects', { name: 'Acme Shop' })).json();
    assert.deepEqual([p.slug, p.name, p.isDefault], ['acme-shop', 'Acme Shop', false]);
    assert.match(p.ingestKey, /^obz_live_/);
    acmeKey = p.ingestKey;
    assert.equal((await req('POST', '/api/projects', { name: 'Acme Shop' })).json().slug, 'acme-shop-2', 'slug made unique');
    assert.equal((await req('POST', '/api/projects', { name: 'X', slug: 'acme-shop' })).status, 409);
  });

  await t.test('the ingest key decides the project; the same app name stays separate', async () => {
    const a = await ingest(acmeKey, payload('api', 7));
    assert.deepEqual([a.statusCode, a.json().project], [200, 'acme-shop']);
    assert.equal((await ingest('key_default', payload('api', 3))).json().project, 'default');
    assert.equal((await ingest('nope', payload('api', 1))).statusCode, 401);
    const count = async (project?: string) => (await req('GET', '/api/overview?range=3600000', undefined, project)).json();
    const acme = await count('acme-shop'), def = await count();
    assert.equal(acme.kpis.requests, 7);
    assert.equal(def.kpis.requests, 3);
    assert.equal((await req('GET', '/api/overview', undefined, 'nope')).status, 404, 'unknown project');
    assert.equal((await req('GET', '/api/overview?project=acme-shop')).status, 200, '?project= works too');
  });

  await t.test('alerts, issues and their async work stay in their project', async () => {
    await ingest(acmeKey, payload('api', 5, { fail: true }));
    const rule = (await req('POST', '/api/alerts', { name: 'acme traffic', type: 'throughput', params: { op: '>', threshold: 0.001, windowMin: 600 }, channels: [{ type: 'inapp' }], create_issue: true }, 'acme-shop')).json();
    await req('POST', '/api/alerts/evaluate', undefined, 'acme-shop');
    const acmeRules = (await req('GET', '/api/alerts', undefined, 'acme-shop')).json().rules as Json[];
    assert.equal(acmeRules.find((r) => r.id === rule.id)!.state, 'firing');
    assert.ok(!((await req('GET', '/api/alerts')).json().rules as Json[]).some((r) => r.name === 'acme traffic'), 'rule not in default');
    const acmeIssues = (await req('GET', '/api/issues', undefined, 'acme-shop')).json() as unknown as Json[];
    assert.ok(acmeIssues.some((i) => i.title === 'Alert: acme traffic'), 'alert-opened issue written after awaits lands in acme');
    assert.ok(!((await req('GET', '/api/issues')).json() as unknown as Json[]).some((i) => i.title === 'Alert: acme traffic'));
  });

  await t.test('issue trackers are per project, and work survives the awaits of an HTTP call', async () => {
    const created: Json[] = [];
    const gh = http.createServer((rq, rs) => {
      let raw = ''; rq.on('data', (c) => { raw += c; }).on('end', () => {
        rs.writeHead(rq.url === '/repos/acme/shop/issues' ? 201 : 200, { 'content-type': 'application/json' });
        if (rq.url === '/repos/acme/shop/issues') { const b = JSON.parse(raw); created.push(b); rs.end(JSON.stringify({ number: created.length, html_url: `https://github.com/acme/shop/issues/${created.length}`, state: 'open' })); return; }
        rs.end(JSON.stringify({ full_name: 'acme/shop', has_issues: true }));
      });
    });
    await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
    process.env.OBZERVER_GITHUB_API_URL = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`;
    try {
      assert.equal((await req('PUT', '/api/settings/trackers', { github: { token: 'gh_token_acme_0000', repo: 'acme/shop' } }, 'acme-shop')).status, 200);
      assert.equal((await req('GET', '/api/settings/trackers')).json().github, null, 'default project has no GitHub');
      const acmeTrackers = (await req('GET', '/api/settings/trackers', undefined, 'acme-shop')).json();
      assert.equal(acmeTrackers.webhooks.github.path, '/api/integrations/acme-shop/github/webhook');
      const r = (await req('POST', '/api/issues', { title: 'Acme bug', sourceType: 'error', sourceRef: 'fp-api', service: 'api', tracker: 'github' }, 'acme-shop')).json();
      assert.equal(r.ticket.key, '#1');
      assert.equal((await req('GET', `/api/issues/${r.id}`, undefined, 'acme-shop')).json().ticket.key, '#1', 'ticket saved in acme after the HTTP await');
      assert.ok(String(created[0].body).includes('https://obz.acme.io/issues/') && String(created[0].body).includes('project=acme-shop'), 'link back carries the project');
      // Webhook on the project path, signed with that project's secret.
      const body = JSON.stringify({ action: 'closed', issue: { number: 1, state: 'closed', state_reason: 'completed' }, repository: { full_name: 'acme/shop' } });
      const sig = `sha256=${crypto.createHmac('sha256', acmeTrackers.webhooks.github.secret).update(body).digest('hex')}`;
      const hook = (url: string) => srv.app.inject({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-hub-signature-256': sig } });
      assert.equal((await hook('/api/integrations/github/webhook')).statusCode, 401, 'default project has another secret');
      assert.equal((await hook('/api/integrations/acme-shop/github/webhook')).json().result, 'resolved');
      assert.equal((await req('GET', `/api/issues/${r.id}`, undefined, 'acme-shop')).json().status, 'verifying');
    } finally { gh.close(); delete process.env.OBZERVER_GITHUB_API_URL; }
  });

  await t.test('an MCP token only sees its own project', async () => {
    const tokenOf = async (project?: string) => (await req('POST', '/api/settings/mcp-token', undefined, project)).json().token as string;
    const [acmeToken, defToken] = [await tokenOf('acme-shop'), await tokenOf()];
    assert.notEqual(acmeToken, defToken);
    const call = async (token: string) => {
      const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_issues', arguments: {} } } });
      return JSON.parse(JSON.parse(r.body).result.content[0].text) as Json[];
    };
    assert.ok((await call(acmeToken)).some((i) => i.title === 'Acme bug'));
    assert.ok(!(await call(defToken)).some((i) => i.title === 'Acme bug'));
    assert.equal((await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer nope' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).statusCode, 401);
  });

  await t.test('status page addresses are unique across projects and served from the right one', async () => {
    const page = { title: 'Acme status', slug: 'acme', published: true, components: [{ name: 'API', service: 'api' }] };
    assert.equal((await req('POST', '/api/status-pages', page, 'acme-shop')).status, 200);
    const clash = await req('POST', '/api/status-pages', { ...page, title: 'Other' });
    assert.equal(clash.status, 400);
    assert.match(clash.json().error, /another project/);
    const pub = (await req('GET', '/api/public/status/acme')).json();
    assert.equal(pub.title ?? pub.page?.title, 'Acme status');
  });

  await t.test('keys are per project; revoking one stops it at once', async () => {
    const k = (await req('POST', '/api/keys', { name: 'ci' }, 'acme-shop')).json();
    assert.equal((await ingest(k.key, payload('api', 1))).json().project, 'acme-shop', 'new key works immediately');
    await req('DELETE', `/api/keys/${k.id}`, undefined, 'acme-shop');
    assert.equal((await ingest(k.key, payload('api', 1))).statusCode, 401);
  });

  await t.test('rename; the default project cannot be deleted; deleting removes data and keys', async () => {
    assert.equal((await req('PATCH', '/api/projects/acme-shop', { name: 'Acme' })).json().name, 'Acme');
    assert.equal((await req('DELETE', '/api/projects/default')).status, 400);
    assert.equal((await req('DELETE', '/api/projects/acme-shop')).status, 200);
    assert.equal((await ingest(acmeKey, payload('api', 1))).statusCode, 401, 'its key is gone');
    assert.equal((await req('GET', '/api/overview', undefined, 'acme-shop')).status, 404);
    assert.equal((await req('GET', '/api/public/status/acme')).status, 404, 'its status page is gone');
  });

  await srv.app.close();
});

test('projects are files next to the main database; an existing database becomes the default project', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-projects-'));
  const file = path.join(dir, 'obzerver.db');
  // A database from before projects existed, with data in it.
  const old = new Db(file);
  bootstrap(old, { defaultKey: 'key_old' });
  old.run("INSERT INTO services(id, first_seen, last_seen, environment, sdk, node, frameworks, instances) VALUES('legacy-api', 1, 2, 'production', '', '', '[]', '[]')");
  old.close();

  let h = await harness(file);
  assert.deepEqual((await h.req('GET', '/api/projects')).json().map((p: Json) => [p.slug, p.apps]), [['default', 1]], 'old data is the default project');
  assert.equal((await h.ingest('key_old', payload('legacy-api', 2))).json().project, 'default', 'old ingest key still works');
  const p = (await h.req('POST', '/api/projects', { name: 'Billing' })).json();
  await h.ingest(p.ingestKey, payload('billing', 4));
  await h.srv.app.close();
  assert.ok(fs.existsSync(path.join(dir, 'projects', 'billing.db')), 'project file created');

  h = await harness(file);
  const list = (await h.req('GET', '/api/projects')).json() as unknown as Json[];
  assert.deepEqual(list.map((x) => [x.slug, x.apps]), [['default', 1], ['billing', 1]], 'survives a restart');
  assert.equal((await h.ingest(p.ingestKey, payload('billing', 1))).json().project, 'billing');
  await h.req('DELETE', '/api/projects/billing');
  assert.ok(!fs.existsSync(path.join(dir, 'projects', 'billing.db')), 'file deleted with the project');
  await h.srv.app.close();
});
