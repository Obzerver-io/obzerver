// GitHub Issues and Linear integration, against fake APIs that behave like the real ones.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { mask } from '../dist/trackers.js';

type Json = Record<string, any>;

// ---------------------------------------------------------------- fake GitHub
interface GhIssue { number: number; title: string; body: string; labels: string[]; state: 'open' | 'closed'; state_reason: string | null; comments: string[] }
const gh = { issues: [] as GhIssue[], calls: [] as string[] };
const github = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; }).on('end', () => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    gh.calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== 'Bearer gh_token') return send(401, { message: 'Bad credentials' });
    const body = raw ? JSON.parse(raw) as Json : {};
    const url = req.url!;
    if (url === '/repos/acme/shop' && req.method === 'GET') return send(200, { full_name: 'acme/shop', has_issues: true });
    if (url === '/repos/acme/shop/issues' && req.method === 'POST') {
      const i: GhIssue = { number: gh.issues.length + 1, title: body.title, body: body.body, labels: body.labels, state: 'open', state_reason: null, comments: [] };
      gh.issues.push(i);
      return send(201, { ...i, html_url: `https://github.com/acme/shop/issues/${i.number}` });
    }
    const m = /^\/repos\/acme\/shop\/issues\/(\d+)(\/comments)?$/.exec(url);
    const i = m && gh.issues.find((x) => x.number === Number(m[1]));
    if (!i) return send(404, { message: 'Not Found' });
    if (m![2] && req.method === 'POST') { i.comments.push(body.body); return send(201, { id: 1 }); }
    if (req.method === 'PATCH') { i.state = body.state; i.state_reason = body.state_reason ?? (body.state === 'open' ? 'reopened' : null); }
    return send(200, { ...i, html_url: `https://github.com/acme/shop/issues/${i.number}` });
  });
});

// ---------------------------------------------------------------- fake Linear (GraphQL)
const STATES = [
  { id: 's-backlog', type: 'backlog', name: 'Backlog', position: 0 }, { id: 's-todo', type: 'unstarted', name: 'Todo', position: 1 },
  { id: 's-prog', type: 'started', name: 'In Progress', position: 2 }, { id: 's-done', type: 'completed', name: 'Done', position: 3 },
  { id: 's-cancel', type: 'canceled', name: 'Canceled', position: 4 },
];
interface LnIssue { id: string; identifier: string; title: string; description: string; stateId: string; comments: string[] }
const ln = { issues: [] as LnIssue[] };
const lnView = (i: LnIssue) => { const s = STATES.find((x) => x.id === i.stateId)!; return { id: i.id, identifier: i.identifier, url: `https://linear.app/acme/issue/${i.identifier}`, state: { type: s.type, name: s.name } }; };
const linear = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; }).on('end', () => {
    const send = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'lin_api_key') return send({ errors: [{ message: 'Authentication required, not authenticated' }] });
    const { query, variables: v } = JSON.parse(raw) as { query: string; variables: Json };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    const find = (id: string) => ln.issues.find((x) => x.id === id)!;
    switch (op) {
      case 'ObzTest': return send({ data: { viewer: { name: 'Kfir' }, teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }] } } });
      case 'ObzCreate': {
        const i: LnIssue = { id: `lin-${ln.issues.length + 1}`, identifier: `ENG-${ln.issues.length + 1}`, title: v.input.title, description: v.input.description, stateId: 's-todo', comments: [] };
        ln.issues.push(i);
        return send({ data: { issueCreate: { success: true, issue: lnView(i) } } });
      }
      case 'ObzIssue': return send({ data: { issue: lnView(find(v.id)) } });
      case 'ObzComment': find(v.input.issueId).comments.push(v.input.body); return send({ data: { commentCreate: { success: true } } });
      case 'ObzTeamStates': return send({ data: { team: { states: { nodes: STATES } } } });
      case 'ObzUpdate': find(v.id).stateId = v.stateId; return send({ data: { issueUpdate: { success: true } } });
      default: return send({ errors: [{ message: `unknown operation ${op}` }] });
    }
  });
});

// ---------------------------------------------------------------- fake ClickUp (REST v2)
const CU_STATUSES = [
  { status: 'to do', type: 'open', orderindex: 0 }, { status: 'in progress', type: 'custom', orderindex: 1 },
  { status: 'complete', type: 'closed', orderindex: 2 },
];
interface CuTask { id: string; name: string; description: string; status: typeof CU_STATUSES[number]; comments: string[] }
const cu = { tasks: [] as CuTask[] };
const cuView = (t: CuTask) => ({ id: t.id, custom_id: null, url: `https://app.clickup.com/t/${t.id}`, status: { status: t.status.status, type: t.status.type } });
const clickup = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; }).on('end', () => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'pk_clickup') return send(401, { err: 'Token invalid', ECODE: 'OAUTH_025' });
    const body = raw ? JSON.parse(raw) as Json : {};
    const url = req.url!;
    if (url === '/user') return send(200, { user: { username: 'kfir' } });
    if (url === '/list/901') return send(200, { id: '901', name: 'Bugs', statuses: CU_STATUSES });
    if (url === '/list/901/task' && req.method === 'POST') {
      const t: CuTask = { id: `86c${cu.tasks.length + 1}`, name: body.name, description: body.markdown_content, status: CU_STATUSES[0], comments: [] };
      cu.tasks.push(t);
      return send(200, cuView(t));
    }
    const m = /^\/task\/(\w+)(\/comment)?$/.exec(url);
    const t = m && cu.tasks.find((x) => x.id === m[1]);
    if (!t) return send(404, { err: 'Not found' });
    if (m![2]) { t.comments.push(body.comment_text); return send(200, { id: 1 }); }
    if (req.method === 'PUT') { const st = CU_STATUSES.find((x) => x.status === body.status); if (!st) return send(400, { err: 'Status not found' }); t.status = st; }
    return send(200, cuView(t));
  });
});

// ---------------------------------------------------------------- fake Trello
interface TrCard { id: string; idShort: number; name: string; desc: string; idList: string; closed: boolean; comments: string[] }
const tr = { cards: [] as TrCard[] };
const trView = (c: TrCard) => ({ id: c.id, idShort: c.idShort, idList: c.idList, closed: c.closed, shortUrl: `https://trello.com/c/${c.id}` });
const trello = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; }).on('end', () => {
    const u = new URL(req.url!, 'http://x');
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (u.searchParams.get('key') !== 'tr_key' || u.searchParams.get('token') !== 'tr_token') return send(401, 'invalid key');
    const body = raw ? JSON.parse(raw) as Json : {};
    const p = u.pathname;
    if (p === '/members/me') return send(200, { fullName: 'Kfir', username: 'kfir' });
    if (p === '/members/me/boards') return send(200, [{ id: 'board1', name: 'Shop' }]);
    if (p === '/boards/board1' || p === '/boards/AbCd1234') return send(200, { id: 'board1', name: 'Shop', lists: [{ id: 'l-todo', name: 'To do' }, { id: 'l-doing', name: 'Doing' }, { id: 'l-done', name: 'Done' }] });
    if (p === '/cards' && req.method === 'POST') {
      const c: TrCard = { id: `card${tr.cards.length + 1}`, idShort: tr.cards.length + 1, name: body.name, desc: body.desc, idList: body.idList, closed: false, comments: [] };
      tr.cards.push(c);
      return send(200, trView(c));
    }
    const m = /^\/cards\/(\w+)(\/actions\/comments)?$/.exec(p);
    const c = m && tr.cards.find((x) => x.id === m[1]);
    if (!c) return send(404, 'The requested resource was not found.');
    if (m![2]) { c.comments.push(body.text); return send(200, { id: 'a1' }); }
    if (req.method === 'PUT') { if (body.idList) c.idList = body.idList; if (body.closed !== undefined) c.closed = body.closed; }
    return send(200, trView(c));
  });
});

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
before(async () => {
  process.env.OBZERVER_GITHUB_API_URL = `http://127.0.0.1:${await listen(github)}`;
  process.env.OBZERVER_LINEAR_API_URL = `http://127.0.0.1:${await listen(linear)}/graphql`;
  process.env.OBZERVER_CLICKUP_API_URL = `http://127.0.0.1:${await listen(clickup)}`;
  process.env.OBZERVER_TRELLO_API_URL = `http://127.0.0.1:${await listen(trello)}`;
});
after(() => {
  github.close(); linear.close(); clickup.close(); trello.close();
  for (const k of ['GITHUB', 'LINEAR', 'CLICKUP', 'TRELLO']) delete process.env[`OBZERVER_${k}_API_URL`];
});

// ---------------------------------------------------------------- telemetry helpers
let seq = 0;
function traffic(ts: number, n: number, failFp: string | null, op = 'POST /checkout'): IngestPayload {
  const traces = [], errors = [];
  for (let i = 0; i < n; i++) {
    const traceId = (++seq).toString(16).padStart(32, '0');
    const fail = !!failFp;
    traces.push({ traceId, spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http' as const, name: op, method: 'POST', route: '/checkout', path: '/checkout', status: fail ? 500 : 200,
      ts: ts + i * 100, duration: 20, userId: `u${i % 3}@acme.io`, failed: fail, errorClass: fail ? 'TypeError' : null, fingerprint: failFp, errorMessage: fail ? "Cannot read properties of undefined (reading 'discount')" : null,
      queue: null, queueWait: null, attempt: null, sampled: false });
    if (fail) errors.push({ ts: ts + i * 100, class: 'TypeError', message: "Cannot read properties of undefined (reading 'discount')", stack: "TypeError: Cannot read properties of undefined (reading 'discount')\n    at CheckoutService.applyCoupon (shop.service.ts:71:44)", frames: [], fingerprint: failFp, status: 500, handled: false, code: null, traceId, operation: op, userId: `u${i % 3}@acme.io` });
  }
  return { sdk: { name: '@obzerver/node', version: '0.4.0' }, service: { id: 'shop', version: '2.0.0', instance: 'h:1' }, traces, errors } as unknown as IngestPayload;
}

async function harness(opts: Json = {}) {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0, publicUrl: 'https://obz.acme.io', ...opts });
  const req = async (method: string, url: string, payload?: unknown, headers?: Record<string, string>) => {
    const r = await srv.app.inject({ method: method as 'GET', url, payload: payload as never, headers });
    return { status: r.statusCode, json: r.json.bind(r) as () => Json };
  };
  return { srv, req };
}

test('GitHub Issues: connect, and an issue becomes a ticket', async (t) => {
  const { srv, req } = await harness();
  const db = srv.db;
  const t0 = Date.now() - 20 * 60000;
  srv.ingest(traffic(t0, 6, 'fp-coupon'));

  await t.test('connect: test reports bad repos, settings mask the token', async () => {
    const bad = await req('POST', '/api/settings/trackers/github/test', { github: { token: 'gh_token', repo: 'acme/missing' } });
    assert.equal(bad.status, 400);
    assert.match(bad.json().error, /404/);
    const wrongToken = await req('POST', '/api/settings/trackers/github/test', { github: { token: 'nope', repo: 'acme/shop' } });
    assert.match(wrongToken.json().error, /401/);
    assert.equal((await req('POST', '/api/settings/trackers/github/test', { github: { token: 'gh_token', repo: 'acme/shop' } })).json().detail, 'Connected to acme/shop');
    assert.equal((await req('POST', '/api/settings/trackers/github/test', { github: { token: 'gh_token', repo: 'https://github.com/acme/shop.git' } })).json().detail, 'Connected to acme/shop', 'test accepts a repo URL too');
    assert.equal((await req('PUT', '/api/settings/trackers', { github: { token: 'gh_token', repo: 'not a repo' } })).status, 400);
    const saved = (await req('PUT', '/api/settings/trackers', { github: { token: 'gh_token', repo: 'https://github.com/acme/shop', labels: 'bug, obzerver' } })).json();
    assert.equal(saved.github.repo, 'acme/shop', 'repo URL normalised');
    assert.deepEqual(saved.github.labels, ['bug', 'obzerver']);
    assert.ok(!JSON.stringify(saved).includes('gh_token'), 'token never returned');
    assert.equal(saved.github.token, '••••');
    // Saving again with the masked token keeps the real one.
    await req('PUT', '/api/settings/trackers', { github: { token: saved.github.token, repo: 'acme/shop', labels: 'bug' } });
    assert.equal((await req('POST', '/api/settings/trackers/github/test', { github: { token: '••••', repo: 'acme/shop' } })).status, 200);
  });

  let issueId = 0;
  await t.test('an issue becomes a ticket with the telemetry context', async () => {
    const r = (await req('POST', '/api/issues', { title: 'Checkout crashes on unknown coupon', severity: 'high', sourceType: 'error', sourceRef: 'fp-coupon', service: 'shop', tracker: 'github' })).json();
    issueId = r.id;
    assert.equal(r.ticket.key, '#1');
    const ticket = gh.issues[0];
    assert.equal(ticket.title, 'Checkout crashes on unknown coupon');
    assert.deepEqual(ticket.labels, ['bug']);
    for (const s of ["TypeError: Cannot read properties of undefined (reading 'discount')", '`POST /checkout`', 'users affected:** 3', '<details><summary>Stack trace', 'CheckoutService.applyCoupon', 'https://obz.acme.io/issues/']) {
      assert.ok(ticket.body.includes(s), `body has ${s}`);
    }
    const issue = (await req('GET', `/api/issues/${issueId}`)).json();
    assert.deepEqual([issue.ticket.provider, issue.ticket.key, issue.ticket.state], ['github', '#1', 'open']);
    assert.equal((await req('POST', `/api/issues/${issueId}/ticket`, { provider: 'github' })).status, 409, 'cannot link twice');
    const mcp = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${(await req('POST', '/api/settings/mcp-token')).json().token}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_issues', arguments: {} } } });
    const listed = JSON.parse(JSON.parse(mcp.body).result.content[0].text) as Json[];
    assert.deepEqual(listed.find((i) => i.id === issueId)!.ticket, { provider: 'github', key: '#1', url: 'https://github.com/acme/shop/issues/1', state: 'open' }, 'MCP list_issues shows the ticket');
  });

  // Keeping the ticket and the issue in step both ways is Obzerver Plus (0.28.1): not here without it.
  await t.test('without Plus: no sync, no webhooks', async () => {
    assert.equal((await req('POST', `/api/issues/${issueId}/ticket/sync`)).status, 404);
    assert.equal((await req('POST', '/api/integrations/github/webhook', '{}', { 'content-type': 'application/json' })).status, 404);
  });
  await srv.app.close();
});

test('secrets are masked to at most their last 4 characters', () => {
  assert.equal(mask('pk_clickup'), '••••', 'short secrets show nothing');
  assert.equal(mask('github_pat_11ABCDEFG0123456789xyz'), '••••9xyz');
  assert.ok(!mask('lin_api_0123456789abcdefghij').includes('lin_'), 'no prefix revealed');
});

test('env-configured trackers are read-only', async () => {
  Object.assign(process.env, { OBZERVER_GITHUB_TOKEN: 'gh_token', OBZERVER_GITHUB_REPO: 'acme/shop' });
  try {
    const { srv, req } = await harness({ password: 'pw' });
    const login = await srv.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'pw' } });
    const auth = { cookie: String(login.headers['set-cookie']).split(';')[0] };
    const s = (await req('GET', '/api/settings/trackers', undefined, auth)).json();
    assert.deepEqual([s.github.source, s.github.repo], ['env', 'acme/shop']);
    assert.equal((await req('PUT', '/api/settings/trackers', { github: { token: 'x', repo: 'a/b' } }, auth)).status, 409);
    assert.equal((await req('GET', '/api/settings/trackers')).status, 401, 'settings need the password');
    await srv.app.close();
  } finally {
    delete process.env.OBZERVER_GITHUB_TOKEN; delete process.env.OBZERVER_GITHUB_REPO;
  }
});

test('0.29.0: Jira and Azure DevOps are Plus: listed as locked, and 402 without it', async () => {
  const { srv, req } = await harness();
  const s = (await req('GET', '/api/settings/trackers')).json();
  assert.deepEqual([s.jira, s.azure, s.locked], [null, null, ['jira', 'azure']]);
  const r = await req('PUT', '/api/settings/trackers', { azure: { org: 'acme', project: 'Shop', token: 'pat' } });
  assert.deepEqual([r.status, r.json().error], [402, 'Azure DevOps is part of Obzerver Plus: Settings → Plus.']);
  assert.equal((await req('POST', '/api/settings/trackers/jira/test', { jira: { url: 'acme', email: 'a@b.c', token: 't' } })).status, 402);
  const issue = (await req('POST', '/api/issues', { title: 'x', tracker: 'jira' })).json();
  assert.equal(issue.ticketError, 'Jira is part of Obzerver Plus: Settings → Plus.');
  assert.equal((await req('PUT', '/api/settings/trackers', { jira: null })).status, 200, 'disconnecting needs no license');
  await srv.app.close();
});
