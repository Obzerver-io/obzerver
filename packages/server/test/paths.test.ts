// 0.32.6: the requests behind a route, split by the value of each param, or by path on a catch-all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db, bootstrap } from '../dist/db.js';
import * as Q from '../dist/queries.js';

type Json = Record<string, any>;
let seq = 0;
const now = Date.now();
const fresh = () => { const db = new Db(':memory:'); bootstrap(db); return db; };
function req(db: Db, route: string, path: string, duration: number, failed = false) {
  const traceId = (++seq).toString(16).padStart(32, '0');
  db.run(`INSERT INTO traces(trace_id, service, version, instance, kind, name, path, status, duration, ts, failed, sampled, env)
    VALUES(?, 'shop', '1.0.0', 'shop:1', 'http', ?, ?, ?, ?, ?, ?, 1, 'production')`, traceId, route, path, failed ? 500 : 200, duration, now - 60000 - seq, failed ? 1 : 0);
}
const w: Q.Window = { from: now - 3600e3, to: now, service: 'shop' };
const op = (db: Db, name: string, pathsLimit?: number) => (Q.operation(db, w, { kind: 'http', name, service: 'shop', pathsLimit }) as Json).paths;

test('routeParams understands each framework\'s params and catch-alls', () => {
  assert.deepEqual(Q.routeParams('/products/[id]'), { params: [{ name: 'id', index: 1 }], catchAll: false, segments: 2 });
  assert.deepEqual(Q.routeParams('/orgs/:org/projects/:id').params.map((p) => p.name), ['org', 'id']);
  assert.deepEqual(Q.routeParams('/users/{userId}').params.map((p) => p.name), ['userId']);
  assert.equal(Q.routeParams('/docs/[...slug]').catchAll, true);
  assert.equal(Q.routeParams('/shop/[[...slug]]').catchAll, true);
  assert.equal(Q.routeParams('/files/*').catchAll, true);
  assert.equal(Q.routeParams('/orders').params.length, 0);
});

test('one value of a param that takes most of the time stands out', () => {
  const db = fresh();
  for (let i = 0; i < 40; i++) for (const id of ['1', '2', '3']) req(db, 'GET /products/:id', `/products/${id}`, 10);
  for (let i = 0; i < 6; i++) req(db, 'GET /products/:id', `/products/${100 + i}`, 10);
  for (let i = 0; i < 8; i++) req(db, 'GET /products/:id', '/products/329', 400, i < 3);
  const p = op(db, 'GET /products/:id');
  assert.equal(p.by, 'param');
  assert.equal(p.params[0].name, 'id');
  assert.equal(p.standout.param, 'id');
  assert.equal(p.standout.value, '329');
  assert.equal(p.standout.path, '/products/329');
  assert.equal(p.standout.failed, 3);
  // The values seen often enough to judge, plus the standout; the rest in one row.
  assert.deepEqual(p.params[0].top.map((t: Json) => t.value), ['329', '1', '2', '3']);
  assert.equal(p.params[0].other.count, 6);
  // Asked for all of them, nothing is left out.
  assert.equal(op(db, 'GET /products/:id', 500).params[0].other, null);
});

test('a slow org spread over many paths stands out by org, where no single path does', () => {
  const db = fresh();
  for (let i = 0; i < 30; i++) for (const org of ['a', 'b', 'c']) req(db, 'GET /orgs/:org/projects/:id', `/orgs/${org}/projects/${i % 3}`, 10);
  for (let i = 0; i < 30; i++) req(db, 'GET /orgs/:org/projects/:id', `/orgs/acme/projects/${i}`, 120);
  const p = op(db, 'GET /orgs/:org/projects/:id');
  assert.equal(p.by, 'param');
  assert.deepEqual(p.params.map((g: Json) => g.name), ['org', 'id']);
  assert.equal(p.standout.param, 'org');
  assert.equal(p.standout.value, 'acme');
  // With more than one param, a value is searched for by itself.
  assert.equal(p.standout.path, 'acme');
});

test('a catch-all is split by path, and a route with one path has nothing to split', () => {
  const db = fresh();
  for (let i = 0; i < 20; i++) { req(db, 'GET /docs/[...slug]', '/docs/a/b', 10); req(db, 'GET /docs/[...slug]', '/docs/intro', 10); }
  const p = op(db, 'GET /docs/[...slug]');
  assert.equal(p.by, 'path');
  assert.deepEqual(p.params[0].top.map((t: Json) => t.value).sort(), ['/docs/a/b', '/docs/intro']);
  for (let i = 0; i < 5; i++) req(db, 'GET /orders', '/orders', 10);
  assert.equal(op(db, 'GET /orders'), null);
});
