// MongoDB with no setup: the real driver and Mongoose (with its own copy of the driver) against a small server that
// speaks MongoDB's wire protocol (OP_MSG, and OP_QUERY for the first handshake). Runs the compiled SDK (dist/).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
let collector: http.Server;
let collectorUrl = '';
let mongo: net.Server;
let mongoUrl = '';

// ---------------------------------------------------------------- a small MongoDB
const { BSON } = require('mongodb') as typeof import('mongodb');
const data = new Map<string, Record<string, unknown>[]>();
const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>) =>
  Object.entries(filter || {}).every(([k, v]) => (v && typeof v === 'object' && !(v as any)._bsontype ? true : String(doc[k]) === String(v)));

function run(db: string, cmd: Record<string, any>): Record<string, unknown> {
  const name = Object.keys(cmd)[0];
  const coll = String(cmd[name]);
  const rows = () => { if (!data.has(coll)) data.set(coll, []); return data.get(coll)!; };
  const ns = `${db}.${coll}`;
  switch (name) {
    case 'hello': case 'ismaster': case 'isMaster':
      return { helloOk: true, ismaster: true, isWritablePrimary: true, maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000,
        localTime: new Date(), logicalSessionTimeoutMinutes: 30, connectionId: 1, minWireVersion: 0, maxWireVersion: 21, readOnly: false, ok: 1 };
    case 'find': return { cursor: { firstBatch: rows().filter((d) => matches(d, cmd.filter)).slice(0, cmd.limit || 1000), id: BSON.Long.fromNumber(0), ns }, ok: 1 };
    case 'aggregate': return { cursor: { firstBatch: [{ _id: 'c1', total: 30 }, { _id: 'c2', total: 12 }], id: BSON.Long.fromNumber(0), ns }, ok: 1 };
    case 'insert': {
      const writeErrors: unknown[] = [];
      let n = 0;
      (cmd.documents as Record<string, unknown>[]).forEach((d, index) => {
        if (coll === 'users' && rows().some((u) => u.email === d.email)) {
          writeErrors.push({ index, code: 11000, errmsg: `E11000 duplicate key error collection: ${db}.users index: email_1 dup key: { email: "${d.email}" }` });
        } else { rows().push(d); n++; }
      });
      return writeErrors.length ? { n, writeErrors, ok: 1 } : { n, ok: 1 };
    }
    case 'update': { const n = rows().filter((d) => matches(d, cmd.updates[0].q)).length; return { n, nModified: n, ok: 1 }; }
    case 'delete': { const before = rows().length; data.set(coll, rows().filter((d) => !matches(d, cmd.deletes[0].q))); return { n: before - rows().length, ok: 1 }; }
    case 'ping': case 'endSessions': case 'buildInfo': return { ok: 1 };
    default: return { ok: 0, errmsg: `no such command: '${name}'`, code: 59, codeName: 'CommandNotFound' };
  }
}

function reply(sock: net.Socket, requestId: number, opCode: number, body: Buffer): void {
  const header = Buffer.alloc(16);
  header.writeInt32LE(16 + body.length, 0);
  header.writeInt32LE(Math.floor(Math.random() * 1e9), 4);
  header.writeInt32LE(requestId, 8);
  header.writeInt32LE(opCode, 12);
  sock.write(Buffer.concat([header, body]));
}

function handle(sock: net.Socket, msg: Buffer): void {
  const requestId = msg.readInt32LE(4);
  const opCode = msg.readInt32LE(12);
  if (opCode === 2004) { // OP_QUERY: the legacy handshake
    let at = 20;
    const nameEnd = msg.indexOf(0, at);
    const ns = msg.subarray(at, nameEnd).toString();
    at = nameEnd + 1 + 8;
    const query = BSON.deserialize(msg.subarray(at, at + msg.readInt32LE(at)));
    const doc = BSON.serialize(run(ns.split('.')[0], query.$query ?? query));
    const head = Buffer.alloc(20);
    head.writeInt32LE(1, 16); // numberReturned
    reply(sock, requestId, 1, Buffer.concat([head, doc]));
    return;
  }
  if (opCode !== 2013) return;
  const flags = msg.readUInt32LE(16);
  let at = 20;
  let cmd: Record<string, any> = {};
  const end = msg.length - (flags & 1 ? 4 : 0);
  while (at < end) {
    const kind = msg[at++];
    if (kind === 0) { const len = msg.readInt32LE(at); cmd = { ...BSON.deserialize(msg.subarray(at, at + len)), ...cmd }; at += len; }
    else { // a document sequence (insert's documents, update's updates)
      const len = msg.readInt32LE(at);
      const stop = at + len;
      let p = at + 4;
      const idEnd = msg.indexOf(0, p);
      const id = msg.subarray(p, idEnd).toString();
      p = idEnd + 1;
      const docs: unknown[] = [];
      while (p < stop) { const l = msg.readInt32LE(p); docs.push(BSON.deserialize(msg.subarray(p, p + l))); p += l; }
      cmd[id] = docs;
      at = stop;
    }
  }
  const { $db, lsid: _l, $clusterTime: _c, txnNumber: _t, ...rest } = cmd;
  const first = Object.keys(cmd).find((k) => !k.startsWith('$') && k !== 'lsid') ?? '';
  const ordered = { [first]: rest[first], ...rest };
  if (flags & 2) return; // moreToCome: no answer expected
  const body = BSON.serialize(run(String($db ?? 'test'), ordered));
  // The "slow" collection answers after 40 ms, so calls sharing a one-connection pool queue behind each other.
  const send = () => reply(sock, requestId, 2013, Buffer.concat([Buffer.from([0, 0, 0, 0, 0]), body]));
  if (ordered[first] === 'slow') setTimeout(send, 40); else send();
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
  await new Promise<void>((r) => collector.listen(0, () => r()));
  collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  mongo = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= buf.readInt32LE(0)) {
        const len = buf.readInt32LE(0);
        handle(sock, buf.subarray(0, len));
        buf = buf.subarray(len);
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => mongo.listen(0, '127.0.0.1', () => r()));
  mongoUrl = `mongodb://127.0.0.1:${(mongo.address() as AddressInfo).port}/shop?directConnection=true&serverSelectionTimeoutMS=3000`;
});
after(() => { collector.close(); mongo.close(); });

test('MongoDB commands are recorded without any setup, from the driver and from Mongoose', async (t) => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  obzerver.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'mongo-svc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
  const { MongoClient } = require('mongodb') as typeof import('mongodb');
  const mongoose = require('mongoose') as typeof import('mongoose');

  const client = new MongoClient(mongoUrl);
  const viaDriver = obzerver.job('orders-report', async () => {
    const orders = client.db('shop').collection('orders');
    await orders.insertMany([{ status: 'paid', total: 30, customerId: 'c1' }, { status: 'paid', total: 12, customerId: 'c2' }, { status: 'open', total: 5, customerId: 'c1' }]);
    const paid = await orders.find({ status: 'paid', total: { $gt: 10 } }).sort({ createdAt: -1 }).limit(5).toArray();
    await orders.updateOne({ _id: paid[0]._id }, { $set: { status: 'shipped' }, $inc: { version: 1 } });
    await orders.deleteMany({ status: 'open' });
    const sums = await orders.aggregate([{ $match: { status: 'paid' } }, { $group: { _id: '$customerId', total: { $sum: '$total' } } }, { $sort: { total: -1 } }]).toArray();
    const users = client.db('shop').collection('users');
    await users.insertOne({ email: 'ann@x.io', name: 'Ann' });
    let dup: unknown = null;
    try { await users.insertOne({ email: 'ann@x.io', name: 'Ann again' }); } catch (e) { dup = e; }
    return { paid: paid.length, sums: sums.length, dup };
  });
  const r = await viaDriver();

  await mongoose.connect(mongoUrl);
  const Review = mongoose.model('Review', new mongoose.Schema({ productId: Number, stars: Number }));
  const viaMongoose = obzerver.job('reviews', async () => Review.find({ productId: 42 }).lean());
  await viaMongoose();
  await mongoose.disconnect();
  await client.close();
  await obzerver.flush();

  const spansOf = (name: string): WireSpan[] => traces.find((x) => x.name === name)!.spans!.filter((s) => s.kind === 'db');
  const one = (spans: WireSpan[], name: string) => { const s = spans.filter((x) => x.name === name); assert.equal(s.length, 1, `one ${name}`); return s[0]; };

  await t.test('the driver still works', () => {
    assert.deepEqual([r.paid, r.sums], [2, 2]);
    assert.match(String((r.dup as Error)?.message), /E11000/);
  });

  await t.test('each command is a span named by command and collection, with its shape and no values', () => {
    const spans = spansOf('orders-report');
    assert.deepEqual(spans.map((s) => s.name), ['insert orders', 'find orders', 'update orders', 'delete orders', 'aggregate orders', 'insert users', 'insert users'],
      'the handshake and session housekeeping are left out');
    assert.ok(spans.every((s) => (s.attrs as any).system === 'mongodb'));
    const st = (n: string) => (one(spans, n).attrs as any).statement;
    assert.equal(st('find orders'), 'orders.find({ status: ?, total: { $gt: ? } }).sort({ createdAt: -1 }).limit(?)');
    assert.equal(st('update orders'), 'orders.update({ _id: ? }, { $set: { status: ? }, $inc: { version: ? } })');
    assert.equal(st('delete orders'), 'orders.delete({ status: ? })');
    assert.equal(st('aggregate orders'), 'orders.aggregate([{ $match: { status: ? } }, { $group: { _id: $customerId, total: { $sum: $total } } }, { $sort: { total: -1 } }])');
    assert.equal(st('insert orders'), 'orders.insert({ status: ?, total: ?, customerId: ?, _id: ? })');
    assert.ok(spans.every((s) => !/ann@x\.io|paid|shipped|c1/.test(String((s.attrs as any).statement))), 'no values in any statement');
  });

  await t.test('documents returned or written; a duplicate key fails the span', () => {
    const spans = spansOf('orders-report');
    const rows = (n: string) => (one(spans, n).attrs as any).rows;
    assert.deepEqual([rows('insert orders'), rows('find orders'), rows('update orders'), rows('delete orders'), rows('aggregate orders')], [3, 2, 1, 1, 2]);
    const [ok, dup] = spans.filter((s) => s.name === 'insert users');
    assert.equal(ok.error, undefined);
    assert.match(String(dup.error), /^E11000 duplicate key error/);
  });

  await t.test('Mongoose, on its own copy of the driver, is recorded too', () => {
    const spans = spansOf('reviews');
    assert.deepEqual(spans.map((s) => [s.name, (s.attrs as any).statement]), [['find reviews', 'reviews.find({ productId: ? })']]);
  });
});

test('MongoDB: waiting for a free connection is recorded as a pool span', async () => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  const { MongoClient } = require('mongodb') as typeof import('mongodb');
  const client = new MongoClient(mongoUrl, { maxPoolSize: 1 });
  await client.connect();
  const before = traces.length;
  await obzerver.job('pool-pressure', async () => {
    const slow = client.db('shop').collection('slow');
    await Promise.all(Array.from({ length: 4 }, () => slow.findOne({ id: 1 })));
  })();
  await client.close();
  await obzerver.flush();
  const t = traces.slice(before).find((x) => x.name === 'pool-pressure')!;
  const waits = (t.spans ?? []).filter((s: WireSpan) => s.kind === 'pool');
  assert.ok(waits.length >= 2, `waits: ${waits.length}`);
  assert.ok(waits.every((s: WireSpan) => s.name === 'connection wait (mongodb)' && s.attrs?.system === 'mongodb' && s.attrs?.size === 1));
  assert.ok(Math.max(...waits.map((s: WireSpan) => s.duration)) >= 60, 'the last caller waited for the ones before it');
});
