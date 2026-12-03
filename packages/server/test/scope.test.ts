// One tenant's or one user's view: every page narrowed with ?tenant= / ?user= counts only their requests, and the
// spans, errors and log lines that belong to them; "Who called" says which tenants and users called a route or query.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../dist/db.js';
import { createIngest } from '../dist/ingest.js';
import * as Q from '../dist/queries.js';

type Json = Record<string, any>;
const db = new Db(':memory:');
const ingest = createIngest(db);
const now = Math.floor(Date.now() / 60000) * 60000;
let n = 0;
const hex = (len: number) => (++n).toString(16).padStart(len, '0');

/**
 * acme (tenant set by the app): 30 checkouts, 6 failing, each with 2 queries; ann@acme.io makes 20 of them.
 * globex.com (no tenant set: its users' email domain): 10 checkouts, fast, 1 query each.
 * Anonymous: 5 checkouts.
 */
function request(i: number, who: { user: string | null; tenant: string | null }, fail: boolean, slow: number, queries: number) {
  const traceId = hex(32);
  const ts = now - 30 * 60e3 + i * 20e3;
  const spans = [{ id: 'r', parentId: null, name: 'root', kind: 'http', start: 0, duration: slow, self: 1 },
    ...Array.from({ length: queries }, (_, k) => ({ id: `q${k}`, parentId: 'r', name: 'SELECT orders', kind: 'db', start: 1 + k, duration: slow / 4, self: slow / 4,
      attrs: { system: 'postgres', statement: 'SELECT * FROM orders WHERE customer = ?' } }))];
  return {
    trace: { traceId, spanId: 'r'.padEnd(16, '0'), parentSpanId: null, kind: 'http', name: 'POST /checkout', method: 'POST', route: '/checkout', path: '/checkout', status: fail ? 500 : 200,
      ts, duration: slow, userId: who.user, tenantId: who.tenant, failed: fail, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: true, spans },
    error: fail ? { ts: ts + 1, class: 'PaymentError', message: 'card declined', fingerprint: 'fp-pay', stack: '', frames: [], handled: false, traceId, operation: 'POST /checkout', userId: who.user, tenantId: who.tenant, kind: 'http' } : null,
    log: { ts: ts + 2, level: fail ? 'error' : 'info', message: fail ? 'checkout failed' : 'checkout ok', logger: 'shop', traceId, spanId: null },
  };
}
const reqs = [
  ...Array.from({ length: 30 }, (_, i) => request(i, { user: i < 20 ? 'ann@acme.io' : 'bob@acme.io', tenant: 'acme' }, i % 5 === 0, 80 + i, 2)),
  ...Array.from({ length: 10 }, (_, i) => request(30 + i, { user: 'cy@globex.com', tenant: null }, false, 20, 1)),
  ...Array.from({ length: 5 }, (_, i) => request(40 + i, { user: null, tenant: null }, false, 30, 1)),
];
ingest({ sdk: { name: 't', version: '0' }, service: { id: 'shop', instance: 'i', environment: 'production' },
  traces: reqs.map((r) => r.trace), errors: reqs.flatMap((r) => (r.error ? [r.error] : [])), logs: reqs.map((r) => r.log) } as never);

const base: Q.Window = { from: now - 3600e3, to: now, service: null };
const acme: Q.Window = { ...base, tenant: 'acme' };
const globex: Q.Window = { ...base, tenant: 'globex.com', tenantGuessed: true };
const ann: Q.Window = { ...base, user: 'ann@acme.io' };

test('the window takes ?tenant=, ?guessed= and ?user= from the URL', () => {
  assert.deepEqual(Q.windowOf({ range: 3600e3, tenant: 'acme' }).tenant, 'acme');
  assert.equal(Q.windowOf({ tenant: 'globex.com', guessed: '1' }).tenantGuessed, true);
  assert.equal(Q.windowOf({ user: 'ann@acme.io' }).user, 'ann@acme.io');
  assert.equal(Q.isScoped(Q.windowOf({})), false);
});

test('requests: only the tenant\'s, by the tenant the app set or by email domain, or one user\'s', () => {
  const calls = (w: Q.Window) => (Q.operations(db, w) as Json[]).find((o) => o.name === 'POST /checkout')?.calls ?? 0;
  assert.deepEqual([calls(base), calls(acme), calls(globex), calls(ann)], [45, 30, 10, 20]);
  const op = Q.operation(db, acme, { kind: 'http', name: 'POST /checkout' }) as Json;
  assert.deepEqual([op.stats.calls, op.stats.failed], [30, 6]);
  assert.ok(op.executions.length && op.executions.every((e: Json) => /@acme\.io$/.test(e.user_id)), 'its recent executions are its own');
  const o = Q.overview(db, acme) as Json;
  assert.deepEqual([o.kpis.requests, o.kpis.failed, o.kpis.users], [30, 6, 2]);
  assert.equal(o.kpis.usual ?? null, null, 'no "usual" from all tenants');
  assert.equal((Q.traces(db, globex) as Json[]).length, 10);
});

test('queries, errors and logs: only what the tenant\'s requests did', () => {
  const q = (w: Q.Window) => (Q.queries(db, w) as Json[]).find((r) => r.name === 'SELECT orders')?.calls ?? 0;
  assert.deepEqual([q(base), q(acme), q(globex), q(ann)], [75, 60, 10, 40]);
  const errs = (w: Q.Window) => (Q.errorGroups(db, w) as Json[]).reduce((a, g) => a + g.count, 0);
  assert.deepEqual([errs(base), errs(acme), errs(globex)], [6, 6, 0]);
  const logs = (w: Q.Window) => Q.logs(db, w).logs.length;
  assert.deepEqual([logs(base), logs(acme), logs(globex), logs(ann)], [45, 30, 10, 20]);
  const share = (w: Q.Window) => Q.dbShares(db, w).get('shop\u0000POST /checkout');
  assert.equal(share(globex), 25, 'one quarter-length query per request');
  assert.equal(share(acme), 50, 'two quarter-length queries per request');
});

test('who called: tenants and users of a route and of a query, with their numbers', () => {
  const op = Q.operation(db, base, { kind: 'http', name: 'POST /checkout' }) as Json;
  assert.deepEqual(op.who.tenants.map((t: Json) => [t.id, t.guessed ?? false, t.calls, t.failed, t.share]), [['acme', false, 30, 6, 66.7], ['globex.com', true, 10, 0, 22.2]]);
  assert.deepEqual(op.who.users.map((u: Json) => [u.id, u.calls]), [['ann@acme.io', 20], ['bob@acme.io', 10], ['cy@globex.com', 10]]);
  assert.deepEqual([op.who.anonymous, op.who.total, op.who.tenantCount, op.who.userCount], [5, 45, 2, 3]);
  assert.equal(op.who.tenants[1].p95, 20);
  const list = Q.queries(db, base) as Json[];
  const d = Q.queryDetail(db, base, list.find((r) => r.name === 'SELECT orders')!.id) as Json;
  assert.deepEqual(d.who.tenants.map((t: Json) => [t.id, t.calls]), [['acme', 60], ['globex.com', 10]], 'a query\'s callers come from its requests');
  const scoped = Q.operation(db, acme, { kind: 'http', name: 'POST /checkout' }) as Json;
  assert.deepEqual(scoped.who.tenants.map((t: Json) => t.id), ['acme'], 'narrowed: only the tenant itself');
});

test('a tenant\'s latest activity: its newest 20 requests, with their users', () => {
  const t = Q.tenant(db, base, 'acme') as Json;
  assert.equal(t.latest.length, 20);
  assert.ok(t.latest.every((r: Json) => /@acme\.io$/.test(r.user_id)), 'only its own');
  assert.ok(t.latest.every((r: Json, i: number) => i === 0 || t.latest[i - 1].ts >= r.ts), 'newest first');
  assert.equal(t.latest[0].ts, Math.max(...reqs.filter((r) => r.trace.tenantId === 'acme').map((r) => r.trace.ts)));
  const g = Q.tenant(db, base, 'globex.com', true) as Json;
  assert.deepEqual([g.latest.length, g.latest[0].user_id], [10, 'cy@globex.com'], 'email-domain tenants too');
});
