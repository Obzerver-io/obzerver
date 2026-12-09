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

// 0.27.1: the demo broke in 0.27.0 because the server started calling crypto.scryptSync, which the shim lacked.
test('the crypto shim has every node:crypto function the server calls, and scrypt matches Node', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const shim = await import('../src/shims/crypto.ts');
  const dir = path.join(import.meta.dirname, '../../server/src');
  const used = new Set<string>();
  for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
    if (!f.endsWith('.ts')) continue;
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/\bcrypto\.([a-zA-Z]+)\(/g)) used.add(m[1]);
  }
  assert.ok(used.has('scryptSync') && used.has('createHash'));
  for (const fn of used) assert.equal(typeof (shim.default as Record<string, unknown>)[fn], 'function', `shims/crypto.ts lacks ${fn}`);
  const node = await import('node:crypto');
  const o = { N: 1024, r: 8, p: 1 };
  assert.equal(shim.scryptSync('correct horse battery', 'salt', 64, o).toString('hex'), node.scryptSync('correct horse battery', 'salt', 64, o).toString('hex'));
});

// 0.27.2: since 0.26.2 the server wraps tool results in <obzerver-data>, and the scripted model couldn't read them, so
// every demo question ended in "I couldn't put that together". This runs the real server on demo data with the
// scripted model behind a local HTTP endpoint, and asks every question the panel suggests (and a few people type).
test('Ask Obzeri in the demo answers every suggested question from real data, never a dead end', async () => {
  const http = await import('node:http');
  const { createServer } = await import('../../server/dist/server.js');
  const { generate, seedConfig } = await import('../../server/dist/seed.js');
  const model = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }).on('end', () => {
      const body = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body.tools?.length ? respond(body) : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, anomalyIntervalMs: 1e9, port: 0 });
  try {
    await generate(srv.ingest, { hours: 6, rpm: 8, now: Date.now() });
    seedConfig(srv.db);
    const put = await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'anthropic', apiKey: 'sk-ant-demo-scripted-model-0000', baseUrl: base, model: 'obzeri-demo' } });
    assert.equal(put.statusCode, 200, put.body);
    const questions = [
      // The panel's suggestions (AskPanel.tsx), Advanced and Simple.
      'What changed since yesterday?', 'Why is the API slower this week?', 'Which endpoint spends the most time in the database?',
      'Are Redis timeouts related to checkout errors?', 'Which release was the most stable this month?', "Find problems I haven't noticed yet",
      'Is my app healthy right now?', 'What broke today?', 'What should I fix first?', 'Is my latest deploy OK?', 'Which page is the slowest for my users?',
      // And what people type.
      'What is slowest?', 'Why is checkout failing?', 'How many events did we use?', 'hello?', 'מה הכי איטי?', 'Tell me a joke',
    ];
    for (const question of questions) {
      const r = await srv.app.inject({ method: 'POST', url: '/api/ai/ask', payload: { question } });
      assert.equal(r.statusCode, 200, `${question}: ${r.body}`);
      const evs = r.body.split('\n\n').filter((b: string) => b.startsWith('data: ')).map((b: string) => JSON.parse(b.slice(6)));
      const a = evs.find((e: { type: string }) => e.type === 'answer')?.answer;
      assert.ok(a, `${question}: no answer (${JSON.stringify(evs.filter((e: { type: string }) => e.type === 'error'))})`);
      assert.doesNotMatch(a.summary, /couldn't|could not/i, `${question}: ${a.summary}`);
      assert.notEqual(a.confidence, 'low', `${question}: ${a.summary}`);
      assert.match(a.summary, /\d/, `${question}: an answer with real numbers`);
    }
  } finally { await srv.app.close(); model.close(); }
});
