// gRPC with no setup: a real @grpc/grpc-js server and client in one process, all four call styles.
// Runs the compiled SDK (dist/), as published.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
let collector: http.Server;
let collectorUrl = '';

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
});
after(() => { collector.close(); });

test('gRPC servers and clients are traced without any setup', async (t) => {
  const { default: obzerver } = require('../dist/index.js') as { default: Obzerver };
  obzerver.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'grpc-svc', flushInterval: 60000, runtimeMetricsInterval: 60000, http: { requestDetails: true } } as never);
  const grpc = require('@grpc/grpc-js') as typeof import('@grpc/grpc-js');

  // A service defined without .proto files: JSON on the wire.
  const ser = (v: unknown) => Buffer.from(JSON.stringify(v));
  const des = (b: Buffer) => JSON.parse(b.toString());
  const m = (name: string, requestStream: boolean, responseStream: boolean) => ({
    path: `/shop.OrderService/${name}`, requestStream, responseStream, requestSerialize: ser, requestDeserialize: des, responseSerialize: ser, responseDeserialize: des, originalName: name,
  });
  const def = { GetOrder: m('GetOrder', false, false), ListOrders: m('ListOrders', false, true), Upload: m('Upload', true, false), Chat: m('Chat', true, true) };

  const server = new grpc.Server();
  server.addService(def as never, {
    GetOrder(call: any, cb: any) {
      if (call.request.id === 9) return cb({ code: grpc.status.NOT_FOUND, message: 'no order 9' });
      if (call.request.id === 13) return cb(new Error('database is down'));
      obzerver.span('load order', () => new Promise((r) => setTimeout(r, 5))).then(() => cb(null, { id: call.request.id, total: 42 }));
    },
    ListOrders(call: any) {
      if (call.request.fail) { call.emit('error', { code: grpc.status.UNAVAILABLE, message: 'replica lagging' }); return; }
      for (let i = 0; i < 3; i++) call.write({ id: i });
      call.end();
    },
    Upload(call: any, cb: any) {
      let n = 0;
      call.on('data', () => { n++; });
      call.on('end', () => cb(null, { received: n }));
    },
    Chat(call: any) {
      call.on('data', (msg: any) => call.write({ echo: msg.text }));
      call.on('end', () => call.end());
    },
  } as never);
  const port = await new Promise<number>((r, j) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? j(e) : r(p))));
  const Client = grpc.makeGenericClientConstructor(def as never, 'OrderService') as any;
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  // A client with interceptors of its own: they must keep running alongside the SDK's.
  let ownSeen = 0;
  const own = (options: any, nextCall: any) => new grpc.InterceptingCall(nextCall(options), { start(md: any, l: any, next: any) { ownSeen++; md.set('x-team', 'checkout'); next(md, l); } });
  const client2 = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure(), { interceptors: [own] });

  const unary = (req: unknown) => new Promise<{ err: any; res: any }>((r) => client.GetOrder(req, (err: any, res: any) => r({ err, res })));
  const stream = (req: unknown) => new Promise<{ items: any[]; err: any }>((r) => {
    const items: any[] = [];
    const s = client.ListOrders(req);
    s.on('data', (x: any) => items.push(x));
    s.on('error', (err: any) => r({ items, err }));
    s.on('end', () => r({ items, err: null }));
  });

  // The client calls run inside a job, so their outbound spans and the server's traces can be followed across.
  const job = obzerver.job('call-orders', async () => {
    const ok = await unary({ id: 7 });
    const missing = await unary({ id: 9 });
    const broken = await unary({ id: 13 });
    const listed = await stream({});
    const failedList = await stream({ fail: true });
    const uploaded = await new Promise<any>((r) => { const w = client.Upload((e: any, res: any) => r(res)); for (let i = 0; i < 4; i++) w.write({ chunk: i }); w.end(); });
    const echoed = await new Promise<any[]>((r) => { const d = client.Chat(); const out: any[] = []; d.on('data', (x: any) => out.push(x)); d.on('end', () => r(out)); d.write({ text: 'a' }); d.write({ text: 'b' }); d.end(); });
    const viaOwn = await new Promise<any>((res) => client2.GetOrder({ id: 8 }, (e: any, x: any) => res(x)));
    return { ok, missing, broken, listed, failedList, uploaded, echoed, viaOwn };
  });
  const r = await job();
  await new Promise((res) => setTimeout(res, 50));
  await obzerver.flush();
  client.close();
  client2.close();
  server.forceShutdown();

  const named = (n: string) => traces.filter((x) => x.name === `GRPC shop.OrderService/${n}`);
  const caller = traces.find((x) => x.name === 'call-orders')!;

  await t.test('the calls themselves still work', () => {
    assert.deepEqual(r.ok.res, { id: 7, total: 42 });
    assert.equal(r.missing.err.code, grpc.status.NOT_FOUND);
    assert.equal(r.broken.err.code, grpc.status.UNKNOWN);
    assert.equal(r.listed.items.length, 3);
    assert.equal(r.failedList.err.code, grpc.status.UNAVAILABLE);
    assert.deepEqual(r.uploaded, { received: 4 });
    assert.deepEqual(r.echoed, [{ echo: 'a' }, { echo: 'b' }]);
    assert.deepEqual(r.viaOwn, { id: 8, total: 42 });
    assert.equal(ownSeen, 1, 'the client\'s own interceptor still ran');
  });

  await t.test('unary: named by service and method, status code, request shape, spans inside', () => {
    const [ok, missing, broken] = named('GetOrder').sort((a, b) => a.ts - b.ts);
    assert.equal(named('GetOrder').length, 4);
    assert.deepEqual([ok.kind, ok.method, ok.route, ok.status, ok.failed], ['http', 'GRPC', '/shop.OrderService/GetOrder', 200, false]);
    assert.deepEqual(ok.rpc, { system: 'grpc', service: 'shop.OrderService', method: 'GetOrder', type: 'unary', code: 0, messagesIn: 1, messagesOut: 1 });
    assert.ok(ok.spans!.some((s) => s.name === 'load order'), 'spans in the handler belong to its trace');
    assert.deepEqual(ok.request, { bodyShape: '{\n  id: number\n}' });
    assert.deepEqual([missing.status, missing.failed, missing.rpc!.code], [404, false, 5], 'NOT_FOUND is a rejection, not a failure');
    assert.deepEqual([broken.status, broken.failed, broken.rpc!.code], [500, true, 2], 'an error without a code is UNKNOWN, a failure');
    assert.match(String(broken.errorMessage), /database is down/);
  });

  await t.test('streams: messages each way, and an error emitted on the stream is the status', () => {
    const [listed, failedList] = named('ListOrders').sort((a, b) => a.ts - b.ts);
    assert.deepEqual([listed.rpc!.type, listed.rpc!.code, listed.rpc!.messagesOut, listed.status], ['serverStream', 0, 3, 200]);
    assert.deepEqual([failedList.rpc!.code, failedList.status, failedList.failed], [14, 503, true]);
    const [up] = named('Upload');
    assert.deepEqual([up.rpc!.type, up.rpc!.messagesIn, up.rpc!.messagesOut, up.rpc!.code], ['clientStream', 4, 1, 0]);
    const [chat] = named('Chat');
    assert.deepEqual([chat.rpc!.type, chat.rpc!.messagesIn, chat.rpc!.messagesOut, chat.rpc!.code], ['bidi', 2, 2, 0]);
  });

  await t.test('client: one outbound span per call, with the target, method path and status', () => {
    const out = caller.spans!.filter((s) => s.kind === 'http');
    assert.equal(out.length, 8, 'the client with its own interceptors is traced too');
    assert.ok(out.every((s) => s.name === `GRPC 127.0.0.1:${port}`));
    const byPath = (p: string) => out.filter((s) => (s.attrs as any).url === `/shop.OrderService/${p}`);
    assert.deepEqual(byPath('GetOrder').map((s) => [(s.attrs as any).rpcCode, (s.attrs as any).status, !!s.error]), [[0, 200, false], [5, 404, false], [2, 500, true], [0, 200, false]]);
    assert.deepEqual(byPath('ListOrders').map((s) => (s.attrs as any).rpcCode), [0, 14]);
  });

  await t.test('the server continues the caller\'s trace', () => {
    const out = caller.spans!.filter((s) => s.kind === 'http' && (s.attrs as any).url === '/shop.OrderService/GetOrder')[0];
    const [ok] = named('GetOrder').sort((a, b) => a.ts - b.ts);
    assert.equal(ok.traceId, caller.traceId);
    assert.equal(ok.parentSpanId, out.id);
  });
});
