// ORMs and drivers with no setup: Prisma 7 (real client and SQLite adapter), Prisma 6's Rust-engine spans (in the shape
// @prisma/instrumentation receives them), better-sqlite3, @libsql/client, Drizzle on both, Neon over HTTP and
// PlanetScale (against small fake servers), and, with POSTGRES_URL set, postgres.js 3 and 4, Drizzle on postgres.js
// and Prisma's pg adapter. Runs the compiled SDK (dist/).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PG = process.env.POSTGRES_URL;
const traces: WireTrace[] = [];
let collector: http.Server, fake: http.Server;
let collectorUrl = '', fakeUrl = '';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-orm-'));
let obz: Obzerver;

/** A fake Neon /sql endpoint and PlanetScale Execute endpoint. */
function fakeServer(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
  res.setHeader('content-type', 'application/json');
  if (req.url?.startsWith('/sql')) {
    const j = JSON.parse(body) as { query?: string; queries?: unknown[] };
    if (String(j.query).includes('missing_table')) { res.statusCode = 400; return res.end(JSON.stringify({ message: 'relation "missing_table" does not exist', code: '42P01' })); }
    const one = { command: 'SELECT', rowCount: 2, fields: [{ name: 'id', dataTypeID: 23 }], rows: [['1'], ['2']] };
    return res.end(JSON.stringify(j.queries ? { results: j.queries.map(() => one) } : one));
  }
  if (req.url?.includes('psdb.v1alpha1.Database/Execute')) {
    const j = JSON.parse(body) as { query: string };
    if (j.query.includes('missing_table')) return res.end(JSON.stringify({ session: {}, error: { message: "target: shop.0.primary: vttablet: Table 'shop.missing_table' doesn't exist", code: 'NOT_FOUND' } }));
    return res.end(JSON.stringify({ session: {}, timing: 0.001, result: { fields: [{ name: 'id', type: 'INT64' }], rows: [{ lengths: ['1'], values: btoa('7') }, { lengths: ['1'], values: btoa('8') }], rowsAffected: '0' } }));
  }
  res.statusCode = 404; res.end('{}');
}

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      traces.push(...(body.traces || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', () => r()));
  collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  fake = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => fakeServer(req, res, b)); });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  obz = (require('../dist/index.js') as { default: Obzerver }).default;
  obz.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'orm-svc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
});
after(() => { collector.close(); fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function run(name: string, fn: () => Promise<unknown>): Promise<{ result: unknown; spans: WireSpan[] }> {
  const result = await obz.job(name, fn)();
  await obz.flush();
  const t = traces.find((x) => x.name === name);
  assert.ok(t, `trace ${name}`);
  return { result, spans: (t.spans || []).filter((s) => s.kind === 'db' || s.kind === 'orm') };
}
const attr = (s: WireSpan, k: string) => (s.attrs as Record<string, unknown> | undefined)?.[k];
const brief = (spans: WireSpan[]) => spans.map((s) => [s.kind, s.name, attr(s, 'via') ?? null]);

function sqliteFile(name: string, ddl: string): string {
  const file = path.join(tmp, name);
  const Database = require('better-sqlite3');
  const d = new Database(file); d.exec(ddl); d.close();
  return file;
}
const USERS_DDL = 'CREATE TABLE User (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE); CREATE TABLE Post (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, userId INTEGER NOT NULL REFERENCES User(id));';

test('Prisma 7: each call is one operation with its SQL under it, errors read like Prisma\'s', async () => {
  const file = sqliteFile('prisma.db', USERS_DDL);
  const { PrismaClient } = await import(path.join(here, 'fixtures/prisma/sqlite/client/client.ts'));
  const { PrismaBetterSqlite3 } = require('@prisma/adapter-better-sqlite3');
  const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  const { result, spans } = await run('prisma-sqlite', async () => {
    await prisma.user.create({ data: { email: 'ann@x.io', posts: { create: [{ title: 'one' }, { title: 'two' }] } } });
    const users = await prisma.user.findMany({ include: { posts: true } });
    for (const p of users[0].posts) await prisma.post.findUnique({ where: { id: p.id } }); // a loop: Post.findUnique ×2
    let code = '';
    try { await prisma.user.create({ data: { email: 'ann@x.io' } }); } catch (e) { code = (e as { code: string }).code; }
    return { users: users.length, posts: users[0].posts.length, code };
  });
  await prisma.$disconnect();
  assert.deepEqual(result, { users: 1, posts: 2, code: 'P2002' }, 'Prisma still works');

  const ops = spans.filter((s) => s.kind === 'orm');
  assert.deepEqual(ops.map((s) => s.name), ['User.create', 'User.findMany', 'Post.findUnique', 'Post.findUnique', 'User.create']);
  for (const op of ops) {
    assert.equal(attr(op, 'orm'), 'prisma');
    assert.equal(attr(op, 'statement'), op.name, 'grouped by operation');
    assert.equal(attr(op, 'system'), 'sqlite', 'the database it ran on');
    const sql = spans.filter((s) => s.parentId === op.id);
    assert.ok(sql.length >= 1, `${op.name} has its SQL under it`);
    for (const s of sql) { assert.equal(s.kind, 'db'); assert.equal(attr(s, 'via'), op.name); assert.equal(attr(s, 'orm'), 'prisma'); }
  }
  const findMany = spans.filter((s) => s.parentId === ops[1].id).map((s) => s.name);
  assert.deepEqual(findMany, ['SELECT User', 'SELECT Post'], 'include runs a second query, named by its table');
  assert.ok(spans.filter((s) => s.kind === 'db').every((s) => !/'ann@x\.io'|ann@x\.io/.test(String(attr(s, 'statement')))), 'no values in statements');
  assert.equal(spans.filter((s) => s.kind === 'db' && !attr(s, 'via')).length, 0, 'the SQLite driver underneath adds no second copy');
  assert.match(String(ops[4].error), /^P2002 Unique constraint failed on the fields: \(`email`\)$/);
});

test('Prisma ≤6 (Rust engine): the engine\'s db_query spans become the operation\'s SQL', async () => {
  const helper = (globalThis as Record<string, any>).V6_PRISMA_INSTRUMENTATION?.helper;
  assert.ok(helper, 'registered for Prisma 6 too');
  const hr = (ms: number): [number, number] => [Math.floor(ms / 1000), Math.round((ms % 1000) * 1e6)];
  const { spans } = await run('prisma-engine', async () => {
    await helper.runInChildSpan({ name: 'operation', attributes: { method: 'findMany', model: 'User', name: 'User.findMany' } }, async () => {
      assert.match(helper.getTraceParent(), /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/, 'the engine is told the current trace');
      const t = Date.now();
      helper.dispatchEngineSpans([
        { id: 'a', parentId: null, name: 'prisma:engine:query', startTime: hr(t), endTime: hr(t + 9), kind: 'internal', attributes: {} },
        { id: 'b', parentId: 'a', name: 'prisma:engine:connection', startTime: hr(t), endTime: hr(t + 1), kind: 'client', attributes: {} },
        { id: 'c', parentId: 'a', name: 'prisma:engine:db_query', startTime: hr(t + 2), endTime: hr(t + 7), kind: 'client',
          attributes: { 'db.statement': 'SELECT "public"."User"."id", "public"."User"."email" FROM "public"."User" WHERE "public"."User"."email" = $1 OFFSET $2', 'db.system': 'postgresql' } },
      ]);
    });
  });
  assert.deepEqual(brief(spans), [['orm', 'User.findMany', null], ['db', 'SELECT User', 'User.findMany']]);
  const sql = spans[1];
  assert.equal(attr(sql, 'system'), 'postgres');
  assert.equal(attr(spans[0], 'system'), 'postgres');
  assert.ok(Math.abs(sql.duration - 5) < 1, 'timed by the engine');
});

test('better-sqlite3: prepared statements and exec, with rows and errors', async () => {
  const file = sqliteFile('bsq.db', USERS_DDL);
  const Database = require('better-sqlite3');
  const db = new Database(file);
  const { spans } = await run('bsq', async () => {
    const ins = db.prepare('INSERT INTO User (email) VALUES (?)');
    ins.run('a@x.io'); ins.run('b@x.io');
    const all = db.prepare('SELECT * FROM User WHERE id > ?').all(0);
    const one = db.prepare('SELECT * FROM User WHERE email = ?').get('a@x.io');
    db.exec("UPDATE User SET email = lower(email) WHERE id = 1");
    try { ins.run('a@x.io'); } catch { /* unique */ }
    return [all.length, !!one];
  });
  db.close();
  assert.ok(spans.every((s) => attr(s, 'orm') === undefined), 'the app\'s own SQL has no ORM');
  assert.deepEqual(spans.map((s) => [s.name, attr(s, 'rows') ?? null, !!s.error]), [
    ['INSERT User', 1, false], ['INSERT User', 1, false], ['SELECT User', 2, false], ['SELECT User', 1, false], ['UPDATE User', null, false], ['INSERT User', null, true],
  ]);
  assert.equal(attr(spans[0], 'system'), 'sqlite');
  assert.equal(attr(spans[0], 'statement'), 'INSERT INTO User (email) VALUES (?)');
  assert.match(String(spans[5].error), /UNIQUE constraint failed: User\.email/);
});

test('@libsql/client (Turso): execute and batch', async () => {
  const file = sqliteFile('libsql.db', USERS_DDL);
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: `file:${file}` });
  const { spans } = await run('libsql', async () => {
    await client.execute({ sql: 'INSERT INTO User (email) VALUES (?)', args: ['c@x.io'] });
    await client.batch(["INSERT INTO User (email) VALUES ('d@x.io')", 'SELECT count(*) FROM User'], 'write');
    const r = await client.execute('SELECT * FROM User');
    try { await client.execute('SELECT * FROM missing_table'); } catch { /* no such table */ }
    return r.rows.length;
  });
  client.close();
  assert.deepEqual(spans.map((s) => [s.name, attr(s, 'rows') ?? null, !!s.error]), [
    ['INSERT User', 1, false], ['BATCH 2 · INSERT User', null, false], ['SELECT User', 2, false], ['SELECT missing_table', null, true],
  ]);
  assert.equal(attr(spans[1], 'statement'), 'INSERT INTO User (email) VALUES (?);\nSELECT count(*) FROM User');
  assert.match(String(spans[3].error), /no such table/);
});

test('Drizzle on better-sqlite3 and on libsql: its queries are the drivers\' queries', async () => {
  const { sqliteTable, integer, text } = require('drizzle-orm/sqlite-core');
  const { eq } = require('drizzle-orm');
  const users = sqliteTable('User', { id: integer('id').primaryKey(), email: text('email').notNull() });
  const a = require('drizzle-orm/better-sqlite3').drizzle(new (require('better-sqlite3'))(sqliteFile('dz1.db', USERS_DDL)));
  const b = require('drizzle-orm/libsql').drizzle(require('@libsql/client').createClient({ url: `file:${sqliteFile('dz2.db', USERS_DDL)}` }));
  const { spans } = await run('drizzle-sqlite', async () => {
    a.insert(users).values({ email: 'e@x.io' }).run();
    a.select().from(users).where(eq(users.email, 'e@x.io')).all();
    await b.insert(users).values({ email: 'f@x.io' });
    await b.select().from(users).where(eq(users.email, 'f@x.io'));
  });
  assert.deepEqual(spans.map((s) => s.name), ['INSERT User', 'SELECT User', 'INSERT User', 'SELECT User']);
  assert.deepEqual(spans.map((s) => attr(s, 'orm')), ['drizzle', 'drizzle', 'drizzle', 'drizzle'], 'told apart by where the call came from');
  assert.ok(spans.every((s) => !/e@x|f@x/.test(String(attr(s, 'statement')))), 'values are parameters');
});

test('Neon over HTTP (neon()): each fetch to /sql is the query it carries', async () => {
  const { neon, neonConfig } = require('@neondatabase/serverless');
  neonConfig.fetchEndpoint = `${fakeUrl}/sql`;
  const sql = neon('postgresql://u:p@ep-quiet-1.us-east-2.aws.neon.tech/shop');
  const { spans } = await run('neon-http', async () => {
    await sql`SELECT id FROM orders WHERE customer = ${'acme'}`;
    try { await sql`SELECT * FROM missing_table`; } catch { /* 42P01 */ }
  });
  assert.deepEqual(spans.map((s) => [s.kind, s.name, attr(s, 'rows') ?? null, attr(s, 'driver')]), [['db', 'SELECT orders', 2, 'neon'], ['db', 'SELECT missing_table', null, 'neon']]);
  assert.equal(attr(spans[0], 'statement'), 'SELECT id FROM orders WHERE customer = ?');
  assert.match(String(spans[1].error), /does not exist/);
  const all = traces.find((t) => t.name === 'neon-http')!.spans!;
  assert.equal(all.filter((s) => s.kind === 'http').length, 0, 'not also an outbound HTTP call');
});

test('PlanetScale (@planetscale/database): Connection.execute', async () => {
  const { connect } = require('@planetscale/database');
  const conn = connect({ url: `http://u:p@${fakeUrl.replace('http://', '')}` });
  const { spans } = await run('planetscale', async () => {
    const r = await conn.execute('SELECT id FROM products WHERE price > 10');
    try { await conn.execute('SELECT * FROM missing_table'); } catch { /* not found */ }
    return r.rows.length;
  });
  assert.deepEqual(spans.map((s) => [s.name, attr(s, 'system'), attr(s, 'rows') ?? null, !!s.error]), [['SELECT products', 'mysql', 2, false], ['SELECT missing_table', 'mysql', null, true]]);
});

/** Runs a small app in its own process (the test's collector keeps answering while it runs). */
async function app(name: string, files: Record<string, string>, links: Record<string, string>, args: string[]) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'node_modules', '@obzerver'), { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  for (const [n, target] of Object.entries(links)) fs.symlinkSync(target, path.join(dir, 'node_modules', n));
  await promisify(execFile)(process.execPath, args, { cwd: dir, env: { ...process.env, OBZERVER_KEY: 'k', OBZERVER_ENDPOINT: collectorUrl, OBZERVER_DEBUG: '' } });
}
const NM = path.resolve(here, '../../../node_modules');

test('ESM apps (Drizzle + libsql + better-sqlite3, imported) are covered through --import', { skip: typeof (require('node:module') as { registerHooks?: unknown }).registerHooks !== 'function' && 'needs Node.js 22.15+' }, async () => {
  const db = sqliteFile('esm.db', USERS_DDL);
  await app('esm-app', {
    'package.json': JSON.stringify({ name: 'esm-app', type: 'module' }),
    'main.js': `
import Database from 'better-sqlite3';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core';
import obz from '@obzerver/node';
const users = sqliteTable('User', { id: integer('id').primaryKey(), email: text('email').notNull() });
const raw = new Database(${JSON.stringify(db)});
const db = drizzle(createClient({ url: 'file:' + ${JSON.stringify(db)} }));
await obz.job('esm-orm', async () => { raw.prepare('SELECT * FROM User').all(); await db.select().from(users); })();
await obz.flush();
`,
  }, { 'better-sqlite3': path.join(NM, 'better-sqlite3'), '@libsql': path.join(NM, '@libsql'), 'drizzle-orm': path.join(NM, 'drizzle-orm'), '@obzerver/node': path.resolve(here, '..') }, ['--import', '@obzerver/node/register', 'main.js']);
  const t = traces.find((x) => x.name === 'esm-orm');
  assert.ok(t, 'the ESM app reported');
  assert.deepEqual(t.spans!.filter((s) => s.kind === 'db').map((s) => [s.name, attr(s, 'driver') ?? 'better-sqlite3']), [['SELECT User', 'better-sqlite3'], ['SELECT User', 'libsql']]);
});

test('postgres.js 3 (CommonJS, patched), required as postgres', { skip: !PG && 'set POSTGRES_URL to run' }, async () => {
  await app('pgjs3', {
    'main.cjs': `
const postgres = require('postgres');
const obz = require('@obzerver/node').default;
obz.init({ serviceId: 'pgjs3', flushInterval: 60000, runtimeMetricsInterval: 60000 });
const sql = postgres(${JSON.stringify(PG)}, { onnotice() {} });
(async () => {
  await obz.job('pgjs3', async () => {
    await sql\`SELECT \${41} + 1 AS answer\`;
    try { await sql\`SELECT * FROM missing_table\`; } catch {}
  })();
  await sql.end();
  await obz.flush();
})();
`,
  }, { postgres: path.join(NM, 'postgres3'), '@obzerver/node': path.resolve(here, '..') }, ['main.cjs']);
  const t = traces.find((x) => x.name === 'pgjs3');
  assert.ok(t, 'reported');
  const spans = t.spans!.filter((s) => s.kind === 'db');
  assert.deepEqual(spans.map((s) => [s.name, attr(s, 'statement'), attr(s, 'rows') ?? null, !!s.error]), [['SELECT', 'SELECT ? + ? AS answer', 1, false], ['SELECT missing_table', 'SELECT * FROM missing_table', null, true]], `recorded: ${JSON.stringify(spans.map((s) => [s.name, s.error]))}`);
  assert.match(String(spans[1].error), /does not exist/);
});

test('postgres.js 4 (diagnostics channel), and Drizzle on postgres.js', { skip: !PG && 'set POSTGRES_URL to run' }, async () => {
  const v4 = (await import('postgres')).default;
  const v3 = v4;
  const a = v4(PG!, { onnotice: () => {} }), b = v3(PG!, { onnotice: () => {} });
  await a`DROP TABLE IF EXISTS obz_orders`; await a`CREATE TABLE obz_orders (id serial primary key, customer text unique, total int)`;
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const { pgTable, serial, text, integer } = await import('drizzle-orm/pg-core');
  const { eq } = await import('drizzle-orm');
  const orders = pgTable('obz_orders', { id: serial('id').primaryKey(), customer: text('customer'), total: integer('total') });
  const dz = drizzle(a);
  const { spans } = await run('postgresjs', async () => {
    await a`INSERT INTO obz_orders (customer, total) VALUES (${'acme'}, ${30})`;
    await a`SELECT * FROM obz_orders WHERE total > ${10}`;
    await b`INSERT INTO obz_orders (customer, total) VALUES (${'globex'}, ${12})`;
    await b`SELECT * FROM obz_orders WHERE customer = ${'globex'}`;
    try { await b`INSERT INTO obz_orders (customer, total) VALUES (${'globex'}, ${1})`; } catch { /* unique */ }
    await dz.select().from(orders).where(eq(orders.customer, 'acme'));
  });
  await a`DROP TABLE obz_orders`;
  await a.end(); await b.end();
  assert.deepEqual(spans.map((s) => [s.name, attr(s, 'rows') ?? null, !!s.error]), [
    ['INSERT obz_orders', 1, false], ['SELECT obz_orders', 1, false], ['INSERT obz_orders', 1, false], ['SELECT obz_orders', 1, false], ['INSERT obz_orders', null, true], ['SELECT obz_orders', 1, false],
  ]);
  assert.equal(attr(spans[1], 'statement'), 'SELECT * FROM obz_orders WHERE total > ?');
  assert.match(String(spans[4].error), /duplicate key/);
});

test('Prisma 7 on the pg adapter: one copy of each query, under its operation', { skip: !PG && 'set POSTGRES_URL to run' }, async () => {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: PG }); await c.connect();
  await c.query('DROP TABLE IF EXISTS "Post"; DROP TABLE IF EXISTS "User"; CREATE TABLE "User" (id serial primary key, email text not null unique); CREATE TABLE "Post" (id serial primary key, title text not null, "userId" int not null references "User"(id))');
  const { PrismaClient } = await import(path.join(here, 'fixtures/prisma/postgresql/client/client.ts'));
  const { PrismaPg } = require('@prisma/adapter-pg');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
  const { spans } = await run('prisma-pg', async () => {
    await prisma.user.create({ data: { email: 'pg@x.io' } });
    await prisma.user.findMany({ where: { email: { contains: 'x.io' } } });
  });
  await prisma.$disconnect();
  await c.query('DROP TABLE "Post"; DROP TABLE "User"'); await c.end();
  const ops = spans.filter((s) => s.kind === 'orm');
  assert.deepEqual(ops.map((s) => [s.name, attr(s, 'system')]), [['User.create', 'postgres'], ['User.findMany', 'postgres']]);
  assert.equal(spans.filter((s) => s.kind === 'db' && !attr(s, 'via')).length, 0, 'pg underneath adds no second copy');
  assert.ok(spans.some((s) => s.name === 'SELECT User' && attr(s, 'via') === 'User.findMany'));
});
