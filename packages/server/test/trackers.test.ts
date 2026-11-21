// GitHub Issues and Linear integration, against fake APIs that behave like the real ones.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';
import { runVerification } from '../dist/issues.js';
import { onVerification, syncTickets, mask } from '../dist/trackers.js';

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

test('GitHub Issues: connect, create, two-way status, verification results', async (t) => {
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

  await t.test('closing the ticket starts verification; a clean release closes the issue and comments', async () => {
    gh.issues[0].state = 'closed'; gh.issues[0].state_reason = 'completed';
    const synced = (await req('POST', `/api/issues/${issueId}/ticket/sync`)).json();
    assert.equal(synced.status, 'verifying');
    srv.ingest(traffic(Date.now() + 1000, 35, null));
    const changes = runVerification(db, Date.now() + 10000);
    assert.deepEqual(changes.map((c) => [c.issueId, c.status]), [[issueId, 'closed']]);
    await onVerification(db, changes);
    assert.match(gh.issues[0].comments.at(-1)!, /Verified fixed by Obzerver/);
  });

  await t.test('resolving here closes the ticket; a recurrence reopens it with the evidence', async () => {
    srv.ingest(traffic(Date.now() - 60000, 3, 'fp-tax', 'POST /tax'));
    const { id } = (await req('POST', '/api/issues', { title: 'Tax rounding', sourceType: 'error', sourceRef: 'fp-tax', service: 'shop', tracker: 'github' })).json();
    const ticket = gh.issues.at(-1)!;
    await req('PATCH', `/api/issues/${id}`, { status: 'resolved' });
    assert.equal(ticket.state, 'closed', 'ticket closed');
    assert.match(ticket.comments.at(-1)!, /Verifying the fix/);
    srv.ingest(traffic(Date.now() + 2000, 2, 'fp-tax', 'POST /tax'));
    const changes = runVerification(db, Date.now() + 10000).filter((c) => c.issueId === id);
    assert.equal(changes[0].status, 'open');
    await onVerification(db, changes);
    assert.equal(ticket.state, 'open', 'ticket reopened');
    assert.match(ticket.comments.at(-1)!, /Reopened by Obzerver: the fix did not hold.*occurrence/);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().ticket.state, 'open');
  });

  await t.test('signed webhooks: bad signatures refused, close and reopen applied', async () => {
    const secret = (await req('GET', '/api/settings/trackers')).json().webhooks.github.secret as string;
    const { id } = (await req('POST', '/api/issues', { title: 'Webhook flow', sourceType: 'error', sourceRef: 'fp-coupon', service: 'shop', tracker: 'github' })).json();
    const n = gh.issues.length;
    const hook = (issue: Json, sig?: string) => {
      const body = JSON.stringify({ action: issue.state === 'open' ? 'reopened' : 'closed', issue: { number: n, ...issue }, repository: { full_name: 'acme/shop' } });
      const s = sig ?? `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
      return req('POST', '/api/integrations/github/webhook', body, { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-hub-signature-256': s });
    };
    assert.equal((await hook({ state: 'closed', state_reason: 'completed' }, 'sha256=00')).status, 401);
    assert.equal((await hook({ state: 'closed', state_reason: 'completed' })).json().result, 'resolved');
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'verifying');
    assert.equal((await hook({ state: 'open', state_reason: 'reopened' })).json().result, 'reopened');
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'open');
    assert.equal((await hook({ state: 'closed', state_reason: 'not_planned' })).json().result, 'canceled');
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'closed', 'not planned closes without verification');
  });

  await t.test('alert-opened issues get a ticket when auto-create is on', async () => {
    await req('PUT', '/api/settings/trackers', { autoCreate: 'github' });
    const before = gh.issues.length;
    await req('POST', '/api/alerts', { name: 'checkout failing', type: 'throughput', params: { op: '>', threshold: 0.001, windowMin: 600 }, channels: [{ type: 'inapp' }], create_issue: true });
    await req('POST', '/api/alerts/evaluate');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gh.issues.length, before + 1);
    assert.equal(gh.issues.at(-1)!.title, 'Alert: checkout failing');
    const issues = (await req('GET', '/api/issues')).json() as unknown as Json[];
    assert.equal(issues.find((i) => i.title === 'Alert: checkout failing')!.ticket.key, `#${before + 1}`);
  });

  await srv.app.close();
});

test('Linear: teams, create, webhook and poll sync, workflow states', async (t) => {
  const { srv, req } = await harness();
  const db = srv.db;
  srv.ingest(traffic(Date.now() - 20 * 60000, 4, 'fp-ship', 'POST /ship'));

  await t.test('connect lists teams; saving needs a team', async () => {
    assert.match((await req('POST', '/api/settings/trackers/linear/test', { linear: { apiKey: 'wrong' } })).json().error, /Authentication required/);
    const ok = (await req('POST', '/api/settings/trackers/linear/test', { linear: { apiKey: 'lin_api_key' } })).json();
    assert.deepEqual(ok.teams, [{ id: 'team-1', key: 'ENG', name: 'Engineering' }]);
    assert.equal((await req('PUT', '/api/settings/trackers', { linear: { apiKey: 'lin_api_key' } })).status, 400);
    const saved = (await req('PUT', '/api/settings/trackers', { linear: { apiKey: 'lin_api_key', teamId: 'team-1', teamName: 'Engineering' }, linearWebhookSecret: 'lin_whsec' })).json();
    assert.equal(saved.linear.teamName, 'Engineering');
    assert.equal(saved.webhooks.linear.secretSet, true);
  });

  let id = 0;
  await t.test('existing issue → Linear ticket in the team, stack as a code block', async () => {
    id = (await req('POST', '/api/issues', { title: 'Shipping label fails', sourceType: 'error', sourceRef: 'fp-ship', service: 'shop' })).json().id;
    const t1 = (await req('POST', `/api/issues/${id}/ticket`, { provider: 'linear' })).json();
    assert.deepEqual([t1.key, t1.state], ['ENG-1', 'open']);
    assert.ok(ln.issues[0].description.includes('**Stack trace**'), 'no <details> on Linear');
    assert.ok(!ln.issues[0].description.includes('<details>'));
  });

  await t.test('signed webhook: Done starts verification; stale or unsigned refused', async () => {
    const hook = (state: Json, ts = Date.now(), secret = 'lin_whsec') => {
      const body = JSON.stringify({ action: 'update', type: 'Issue', data: { id: 'lin-1', state }, webhookTimestamp: ts });
      return req('POST', '/api/integrations/linear/webhook', body, { 'content-type': 'application/json', 'linear-signature': crypto.createHmac('sha256', secret).update(body).digest('hex') });
    };
    assert.equal((await hook({ type: 'completed', name: 'Done' }, Date.now(), 'other')).status, 401);
    assert.equal((await hook({ type: 'completed', name: 'Done' }, Date.now() - 10 * 60000)).status, 401);
    assert.equal((await hook({ type: 'completed', name: 'Done' })).json().result, 'resolved');
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'verifying');
  });

  await t.test('a failed fix moves the ticket back to the team\'s first unstarted state', async () => {
    ln.issues[0].stateId = 's-done';
    srv.ingest(traffic(Date.now() + 1000, 1, 'fp-ship', 'POST /ship'));
    const changes = runVerification(db, Date.now() + 5000).filter((c) => c.issueId === id);
    await onVerification(db, changes);
    assert.equal(ln.issues[0].stateId, 's-todo');
    assert.match(ln.issues[0].comments.at(-1)!, /Reopened by Obzerver/);
  });

  await t.test('polling picks up Canceled', async () => {
    ln.issues[0].stateId = 's-cancel';
    await syncTickets(db);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'closed');
  });

  await srv.app.close();
});

test('ClickUp: list from a URL, statuses by type, close and reopen', async (t) => {
  const { srv, req } = await harness();
  const db = srv.db;
  srv.ingest(traffic(Date.now() - 20 * 60000, 4, 'fp-cu', 'POST /refund'));

  await t.test('connect: bad token refused, list resolved from its URL', async () => {
    assert.match((await req('POST', '/api/settings/trackers/clickup/test', { clickup: { token: 'nope' } })).json().error, /401/);
    const ok = (await req('POST', '/api/settings/trackers/clickup/test', { clickup: { token: 'pk_clickup', listId: 'https://app.clickup.com/9012/v/li/901' } })).json();
    assert.deepEqual([ok.detail, ok.listName], ['Connected as kfir · list "Bugs"', 'Bugs']);
    const saved = (await req('PUT', '/api/settings/trackers', { clickup: { token: 'pk_clickup', listId: 'https://app.clickup.com/9012/v/li/901', listName: 'Bugs' } })).json();
    assert.deepEqual([saved.clickup.listId, saved.clickup.listName, saved.clickup.token], ['901', 'Bugs', '••••']);
  });

  let id = 0;
  await t.test('task created in the list; Complete starts verification; a failed fix reopens it to "to do"', async () => {
    id = (await req('POST', '/api/issues', { title: 'Refund crash', sourceType: 'error', sourceRef: 'fp-cu', service: 'shop', tracker: 'clickup' })).json().id;
    const task = cu.tasks[0];
    assert.equal(task.name, 'Refund crash');
    assert.ok(task.description.includes('**Stack trace**') && !task.description.includes('<details>'));
    task.status = CU_STATUSES[2];
    await syncTickets(db);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'verifying');
    srv.ingest(traffic(Date.now() + 1000, 1, 'fp-cu', 'POST /refund'));
    await onVerification(db, runVerification(db, Date.now() + 5000).filter((c) => c.issueId === id));
    assert.equal(task.status.status, 'to do', 'first open-type status');
    assert.match(task.comments.at(-1)!, /Reopened by Obzerver/);
  });

  await t.test('resolving here moves the task to the closed-type status', async () => {
    await req('PATCH', `/api/issues/${id}`, { status: 'resolved' });
    assert.equal(cu.tasks[0].status.status, 'complete');
  });
  await srv.app.close();
});

test('Trello: board and lists, done list closes, archived elsewhere cancels', async (t) => {
  const { srv, req } = await harness();
  const db = srv.db;
  srv.ingest(traffic(Date.now() - 20 * 60000, 4, 'fp-tr', 'POST /cart'));

  await t.test('connect: boards first, then the board\'s lists; done list must differ', async () => {
    assert.match((await req('POST', '/api/settings/trackers/trello/test', { trello: { apiKey: 'tr_key', token: 'bad' } })).json().error, /401.*invalid key/);
    const boards = (await req('POST', '/api/settings/trackers/trello/test', { trello: { apiKey: 'tr_key', token: 'tr_token' } })).json();
    assert.deepEqual(boards.boards, [{ id: 'board1', name: 'Shop' }]);
    const lists = (await req('POST', '/api/settings/trackers/trello/test', { trello: { apiKey: 'tr_key', token: 'tr_token', boardId: 'https://trello.com/b/AbCd1234/shop' } })).json();
    assert.deepEqual(lists.lists.map((l: Json) => l.name), ['To do', 'Doing', 'Done']);
    assert.equal((await req('PUT', '/api/settings/trackers', { trello: { apiKey: 'tr_key', token: 'tr_token', boardId: 'board1', listId: 'l-todo', doneListId: 'l-todo' } })).status, 400);
    const saved = (await req('PUT', '/api/settings/trackers', { trello: { apiKey: 'tr_key', token: 'tr_token', boardId: 'board1', boardName: 'Shop', listId: 'l-todo', listName: 'To do', doneListId: 'l-done', doneListName: 'Done' } })).json();
    assert.deepEqual([saved.trello.boardName, saved.trello.doneListName, saved.trello.apiKey, saved.trello.token], ['Shop', 'Done', '••••', '••••']);
  });

  await t.test('card in "To do"; moving it to Done starts verification; a clean release comments', async () => {
    const { id, ticket } = (await req('POST', '/api/issues', { title: 'Cart total wrong', sourceType: 'error', sourceRef: 'fp-tr', service: 'shop', tracker: 'trello' })).json();
    assert.deepEqual([ticket.key, ticket.state], ['#1', 'open']);
    const card = tr.cards[0];
    assert.equal(card.idList, 'l-todo');
    card.idList = 'l-doing';
    await syncTickets(db);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'open', 'moving between work lists changes nothing');
    card.idList = 'l-done';
    await syncTickets(db);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'verifying');
    srv.ingest(traffic(Date.now() + 1000, 35, null, 'POST /cart'));
    await onVerification(db, runVerification(db, Date.now() + 5000).filter((c) => c.issueId === id));
    assert.match(card.comments.at(-1)!, /Verified fixed by Obzerver/);
    assert.equal((await req('GET', `/api/issues/${id}`)).json().status, 'closed');
  });

  await t.test('a card archived outside the done list closes the issue without verification', async () => {
    const { id } = (await req('POST', '/api/issues', { title: 'Dropped idea', sourceType: 'error', sourceRef: 'fp-tr', service: 'shop', tracker: 'trello' })).json();
    tr.cards.at(-1)!.closed = true;
    await syncTickets(db);
    const issue = (await req('GET', `/api/issues/${id}`)).json();
    assert.deepEqual([issue.status, issue.ticket.state], ['closed', 'canceled']);
  });
  await srv.app.close();
});

test('secrets are masked to at most their last 4 characters', () => {
  assert.equal(mask('pk_clickup'), '••••', 'short secrets show nothing');
  assert.equal(mask('github_pat_11ABCDEFG0123456789xyz'), '••••9xyz');
  assert.ok(!mask('lin_api_0123456789abcdefghij').includes('lin_'), 'no prefix revealed');
});

test('env-configured trackers are read-only; webhooks bypass the dashboard password', async () => {
  Object.assign(process.env, { OBZERVER_GITHUB_TOKEN: 'gh_token', OBZERVER_GITHUB_REPO: 'acme/shop' });
  try {
    const { srv, req } = await harness({ password: 'pw' });
    const login = await srv.app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'pw' } });
    const auth = { cookie: String(login.headers['set-cookie']).split(';')[0] };
    const s = (await req('GET', '/api/settings/trackers', undefined, auth)).json();
    assert.deepEqual([s.github.source, s.github.repo], ['env', 'acme/shop']);
    assert.equal((await req('PUT', '/api/settings/trackers', { github: { token: 'x', repo: 'a/b' } }, auth)).status, 409);
    assert.equal((await req('GET', '/api/settings/trackers')).status, 401, 'settings need the password');
    const hook = await req('POST', '/api/integrations/github/webhook', '{}', { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' });
    assert.deepEqual([hook.status, hook.json().error], [401, 'bad signature'], 'webhook reached its own signature check');
    await srv.app.close();
  } finally {
    delete process.env.OBZERVER_GITHUB_TOKEN; delete process.env.OBZERVER_GITHUB_REPO;
  }
});
