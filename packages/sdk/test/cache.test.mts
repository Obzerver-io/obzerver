// 0.25.3: ioredis commands as spans, and single-key reads marked as hits or misses, against a stand-in Redis that
// speaks RESP (so the test needs no Redis server).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
let collector: http.Server, redis: net.Server;
let obzerver: Obzerver;
const store = new Map<string, string>([['product:1', '{"name":"Lamp"}']]);
const hashes = new Map<string, Map<string, string>>([['cart:7', new Map([['qty', '2']])]]);

/** Reads RESP arrays of bulk strings and answers like Redis does for the commands used here. */
function respServer(): net.Server {
  return net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const s = buf.toString('latin1');
        if (!s.startsWith('*')) return;
        let i = s.indexOf('\r\n');
        if (i < 0) return;
        const n = Number(s.slice(1, i));
        let at = i + 2;
        const args: string[] = [];
        for (let k = 0; k < n; k++) {
          const j = s.indexOf('\r\n', at);
          if (j < 0) return;
          const len = Number(s.slice(at + 1, j));
          if (s.length < j + 2 + len + 2) return;
          args.push(s.slice(j + 2, j + 2 + len));
          at = j + 2 + len + 2;
        }
        buf = buf.subarray(at);
        const [cmd, ...rest] = args;
        const bulk = (v: string | undefined) => (v == null ? '$-1\r\n' : `$${Buffer.byteLength(v)}\r\n${v}\r\n`);
        switch (cmd.toUpperCase()) {
          case 'GET': sock.write(bulk(store.get(rest[0]))); break;
          case 'SET': store.set(rest[0], rest[1]); sock.write('+OK\r\n'); break;
          case 'HGET': sock.write(bulk(hashes.get(rest[0])?.get(rest[1]))); break;
          case 'DEL': sock.write(`:${store.delete(rest[0]) ? 1 : 0}\r\n`); break;
          default: sock.write('+OK\r\n');
        }
      }
    });
  });
}

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { traces.push(...((JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload).traces || [])); res.end('{"ok":true}'); });
  });
  redis = respServer();
  await new Promise<void>((r) => collector.listen(0, () => r()));
  await new Promise<void>((r) => redis.listen(0, () => r()));
  obzerver = (require('../dist/index.js') as { default: Obzerver }).default;
  obzerver.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'cache-svc', flushInterval: 60000, runtimeMetricsInterval: 60000, tracesSampleRate: 1 });
});
after(async () => { await obzerver.agent?.shutdown(); collector.close(); redis.close(); });

test('0.25.3: ioredis reads say whether they found the key; writes and other commands say nothing', async () => {
  const Redis = require('ioredis') as new (o: object) => { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<string>; hget(k: string, f: string): Promise<string | null>; del(k: string): Promise<number>; quit(): Promise<unknown>; disconnect(): void };
  const client = new Redis({ host: '127.0.0.1', port: (redis.address() as AddressInfo).port, enableReadyCheck: false, maxRetriesPerRequest: 0, lazyConnect: false });
  await obzerver.job('cache-job', async () => {
    assert.equal(await client.get('product:1'), '{"name":"Lamp"}', 'the app gets the value as usual');
    assert.equal(await client.get('product:2'), null);
    await client.set('product:2', '{"name":"Desk"}');
    assert.equal(await client.get('product:2'), '{"name":"Desk"}');
    assert.equal(await client.hget('cart:7', 'qty'), '2');
    assert.equal(await client.hget('cart:7', 'coupon'), null);
    await client.del('product:2');
  })();
  client.disconnect();
  await new Promise((r) => setTimeout(r, 100));
  await obzerver.flush();
  const spans = traces.find((t) => t.name === 'cache-job')!.spans!.filter((s) => s.kind === 'db');
  assert.deepEqual(spans.map((s) => [s.name, s.attrs?.hit ?? null]), [
    ['redis GET', true], ['redis GET', false], ['redis SET', null], ['redis GET', true], ['redis HGET', true], ['redis HGET', false], ['redis DEL', null],
  ]);
  assert.ok(spans.every((s) => s.attrs?.system === 'redis'));
  assert.ok(!JSON.stringify(spans).includes('product:1') && !JSON.stringify(spans).includes('Lamp'), 'keys and values are never recorded');
});
