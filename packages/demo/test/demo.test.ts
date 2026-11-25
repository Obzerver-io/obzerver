// The demo's stand-ins, run in Node: SQLite on sql.js, the Fastify subset, and the scripted Ask Obzeri model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { initSqlite, DatabaseSync } from '../src/shims/sqlite.ts';
import Fastify from '../src/shims/fastify.ts';
import { respond } from '../src/model.ts';

const require = createRequire(import.meta.url);

test('node:sqlite on sql.js: prepare, get, all, run, transactions', async () => {
  await initSqlite(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n REAL)');
  const ins = db.prepare('INSERT INTO t(name, n) VALUES(?, ?)');
  assert.deepEqual(ins.run('a', 1.5), { changes: 1, lastInsertRowid: 1 });
  assert.equal(ins.run('b', undefined).lastInsertRowid, 2);
  db.exec('BEGIN'); ins.run('c', 3); db.exec('ROLLBACK');
  assert.deepEqual(db.prepare('SELECT name, n FROM t ORDER BY id').all(), [{ name: 'a', n: 1.5 }, { name: 'b', n: null }]);
  assert.equal(db.prepare('SELECT ceil(n) c FROM t WHERE id = ?').get(1)!.c, 2, 'native math functions');
  assert.equal(db.prepare('SELECT 1 FROM t WHERE id = ?').get(99), undefined);
  assert.equal(db.prepare("SELECT json_remove('{\"a\":1,\"b\":2}', '$.a') j").get()!.j, '{"b":2}');
});

test('sql.js runs what the 0.16 read path uses: covering index, JSON columns, upserts, immediate transactions', async () => {
  await initSqlite(require.resolve('sql.js/dist/sql-wasm.wasm'));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE traces (id INTEGER PRIMARY KEY, kind TEXT, ts INTEGER, duration REAL, failed INTEGER, status INTEGER, service TEXT, name TEXT);
    CREATE INDEX traces_window ON traces(kind, ts, duration, failed, status, service, name);
    CREATE TABLE m (op TEXT NOT NULL, t INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(op, t)) WITHOUT ROWID;`);
  db.exec('BEGIN IMMEDIATE');
  const ins = db.prepare('INSERT INTO traces(kind, ts, duration, failed, status, service, name) VALUES(?, ?, ?, ?, ?, ?, ?)');
  ins.run('http', 1000, 1.5, 0, 200, 'api', 'GET /a');
  ins.run('http', 61000, 2.25, 1, null, 'api', 'GET /b');
  const up = db.prepare('INSERT INTO m(op, t, n) VALUES(?, ?, ?) ON CONFLICT(op, t) DO UPDATE SET n = n + excluded.n');
  up.run('GET /a', 0, 1); up.run('GET /a', 0, 2);
  db.exec('COMMIT');
  const r = db.prepare(`SELECT COUNT(*) n, json_group_array(ts) ts, json_group_array(duration) d, group_concat(failed, '') f, json_group_array(status) st, json_group_array(name) nm
    FROM traces INDEXED BY traces_window WHERE kind = ? AND ts >= ? AND ts <= ?`).get('http', 0, 1e9) as Record<string, any>;
  assert.deepEqual({ n: r.n, ts: JSON.parse(r.ts), d: JSON.parse(r.d), f: r.f, st: JSON.parse(r.st), nm: JSON.parse(r.nm) },
    { n: 2, ts: [1000, 61000], d: [1.5, 2.25], f: '01', st: [200, null], nm: ['GET /a', 'GET /b'] });
  assert.equal(db.prepare('SELECT n FROM m WHERE op = ?').get('GET /a')!.n, 3);
  assert.deepEqual(db.prepare('SELECT CAST(ts / 60000 AS INTEGER) * 60000 m, CAST(ROUND(duration * 1000) AS INTEGER) us FROM traces ORDER BY ts').all(), [{ m: 0, us: 1500 }, { m: 60000, us: 2250 }]);
});

test('Fastify subset: params, query, hooks in both styles, scopes, 404 and errors', async () => {
  const app = Fastify();
  const seen: string[] = [];
  app.addHook('onRequest', async (req) => { seen.push(`root ${req.url}`); });
  app.addHook('preHandler', (req, _reply, done: () => void) => { (req as any).project = 'demo'; done(); });
  app.get('/api/items/:id', async (req) => ({ id: req.params.id, q: req.query, project: (req as any).project }));
  app.post('/api/items', async (req, reply) => reply.code(201).send({ got: req.body }));
  app.get('/api/boom', async () => { throw Object.assign(new Error('nope'), { statusCode: 409 }); });
  await app.register(async (scope) => {
    scope.addHook('onRequest', async (_req, reply) => { reply.code(401).send({ error: 'key' }); });
    scope.post('/v1/ingest', async () => ({ ok: true }));
  });
  const a = await app.inject({ url: '/api/items/42?x=1&x=2&y=b' });
  assert.deepEqual(a.json(), { id: '42', q: { x: ['1', '2'], y: 'b' }, project: 'demo' });
  const b = await app.inject({ method: 'POST', url: '/api/items', headers: { 'Content-Type': 'application/json' }, payload: '{"a":1}' });
  assert.deepEqual([b.statusCode, b.json()], [201, { got: { a: 1 } }]);
  assert.deepEqual([(await app.inject({ url: '/api/boom' })).statusCode, (await app.inject({ url: '/nope' })).statusCode], [409, 404]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/ingest' })).statusCode, 401, 'scoped hook');
  assert.equal((await app.inject({ method: 'POST', url: '/api/items' })).statusCode, 201, 'scoped hook stays in its scope');
  assert.ok(seen.includes('root /v1/ingest'), 'root hooks run inside scopes');
});

test('Fastify subset: a hijacked reply streams while the handler runs', async () => {
  const app = Fastify();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  app.post('/api/ai/ask', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.write('data: {"type":"step"}\n\n');
    await gate;
    reply.raw.write('data: {"type":"done"}\n\n');
    reply.raw.end();
  });
  const r = await app.inject({ method: 'POST', url: '/api/ai/ask' });
  assert.equal(r.headers['content-type'], 'text/event-stream');
  const reader = r.stream!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /step/, 'arrives before the handler finishes');
  release();
  let rest = '';
  for (let c = await reader.read(); !c.done; c = await reader.read()) rest += new TextDecoder().decode(c.value);
  assert.match(rest, /done/);
});

test('the scripted model calls real tools, then answers from their results', () => {
  const tools = ['get_health', 'list_operations', 'list_queries', 'list_releases', 'answer'].map((name) => ({ name }));
  const ask = (messages: unknown[]) => respond({ tools, messages });
  const q = { role: 'user', content: [{ type: 'text', text: 'Which endpoint spends the most time in the database?' }] };
  const step1 = ask([q]);
  assert.deepEqual([step1.content[0].name, step1.content[0].input.limit], ['list_queries', 6]);
  const result = (id: string, v: unknown) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(v) }] });
  const queries = [{ name: 'SELECT order_items', service: 'shop-api', calls: 8740, total: 13938, avg: 1.6, p95: 3.6, nPlusOne: true, perRequest: 18.8 }];
  const step2 = ask([q, { role: 'assistant', content: step1.content }, result('a', queries)]);
  assert.equal(step2.content[0].name, 'list_operations');
  const ops = [{ name: 'POST /checkout', service: 'shop-api', calls: 162, totalTime: 45679, p95: 552 }];
  const done = ask([q, { role: 'assistant', content: step1.content }, result('a', queries), { role: 'assistant', content: step2.content }, result('b', ops)]);
  const a = done.content[0];
  assert.equal(a.name, 'answer');
  assert.match(a.input.summary, /SELECT order_items/);
  assert.match(a.input.summary, /N\+1/);
  assert.deepEqual(a.input.links[0], { kind: 'operation', ref: 'POST /checkout', service: 'shop-api', opKind: 'http', label: 'POST /checkout (shop-api)' });
  assert.ok(done.usage.input_tokens > 0);
  // Anything else gets the health check.
  assert.equal(ask([{ role: 'user', content: 'hello?' }]).content[0].name, 'get_health');
});
