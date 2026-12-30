// 0.33.1: what the SDK sends for the Security page, through a real Express app behind a proxy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace } from '../dist/protocol.js';
import { cleanAddress, clientAddressReader } from '../dist/client-address.js';

async function run(mode: string) {
  const traces: WireTrace[] = [];
  let raw = '';
  const collector = http.createServer((req, res) => {
    const c: Buffer[] = [];
    req.on('data', (d: Buffer) => c.push(d));
    req.on('end', () => { const s = zlib.gunzipSync(Buffer.concat(c)).toString(); raw += s; traces.push(...((JSON.parse(s) as IngestPayload).traces ?? [])); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', () => r()));
  const app = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/attacks-app.cjs', import.meta.url)), `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, mode]);
  let out = '';
  app.stderr.on('data', (d) => (out += d));
  const code = await new Promise((r) => app.on('close', r));
  collector.close();
  assert.equal(code, 0, out);
  return { raw, of: (path: string, n = 0) => traces.filter((t) => t.path === path)[n] };
}

test('sign-ins, probes and input carry the caller\'s address; nothing else does', async () => {
  const { of, raw } = await run('default');
  const failed = of('/auth/login').security!, ok = of('/auth/login', 1).security!;
  assert.equal(failed.signIn, 'failed');
  assert.equal(failed.client, '203.0.113.9', 'the address the proxy saw, not the one the caller made up');
  assert.match(failed.account!, /^\[EMAIL:[0-9a-f]{8}\]$/);
  assert.equal(ok.signIn, 'ok');
  assert.equal(ok.account, failed.account, 'the same account, however it is written');
  const inj = of('/orders/1').security!;
  assert.equal(inj.injection!.rule, 'SQL injection');
  assert.equal(inj.injection!.where, 'query q');
  assert.equal(inj.injection!.sample, "1' OR '1'='1");
  assert.equal(of('/orders/2').security, undefined);
  assert.equal(of('/enter').security, undefined, 'a name of its own is not known to be a sign-in');
  assert.equal(of('/.env').security!.served, true);
  assert.equal(of('/spa/.env').security!.served, undefined, 'a page for every path gives no file away');
  assert.ok(!/dana@acme/i.test(raw) && !raw.includes('6.6.6.6'));
});

test('the app\'s own sign-in route, no addresses, and no query values when they are turned off', async () => {
  const { of, raw } = await run('custom');
  assert.equal(of('/enter').security!.signIn, 'failed');
  assert.match(of('/enter').security!.account!, /^\[USER:[0-9a-f]{8}\]$/);
  assert.ok(!raw.includes('203.0.113.9'));
  assert.equal(of('/orders/1').security!.injection!.sample, '');
  assert.ok(!raw.includes("OR '1'"));
});

test('which address: proxies that are trusted are passed, from the right', () => {
  const at = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} }) as never;
  const auto = clientAddressReader(undefined);
  assert.equal(auto(at('203.0.113.1', '1.1.1.1')), '203.0.113.1', 'a direct caller can\'t claim to be someone else');
  assert.equal(auto(at('::ffff:10.0.0.1', '1.1.1.1, 203.0.113.2')), '203.0.113.2');
  assert.equal(auto(at('10.0.0.1', '203.0.113.2, 10.0.0.9')), '203.0.113.2');
  assert.equal(auto(at('10.0.0.1')), '10.0.0.1');
  assert.equal(clientAddressReader(['198.51.100.0/24'])(at('198.51.100.7', '203.0.113.2')), '203.0.113.2', 'a CDN\'s range');
  assert.equal(clientAddressReader(false)(at('10.0.0.1', '203.0.113.2')), '10.0.0.1');
  assert.equal(clientAddressReader(true)(at('203.0.113.1', '1.1.1.1, 2.2.2.2')), '1.1.1.1');
  assert.equal(cleanAddress('[2001:db8::1]:443'), '2001:db8::1');
  assert.equal(cleanAddress('203.0.113.2:51000'), '203.0.113.2');
  assert.equal(cleanAddress('unknown'), null);
});
