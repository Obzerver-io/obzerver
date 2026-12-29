// Supabase calls as queries, calls through a `fetch` copied before Obzerver started, and 5xx answers whose error was
// only logged. Each order runs in its own process: fetch is patched once per process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireError } from '../dist/protocol.js';
import { postgrestCall, postgrestCode, postgrestRows } from '../dist/instrument/supabase.js';

async function run(order: 'before' | 'after') {
  const traces: WireTrace[] = [], errors: WireError[] = [];
  const collector = http.createServer((req, res) => {
    const c: Buffer[] = [];
    req.on('data', (d: Buffer) => c.push(d));
    req.on('end', () => { const b = JSON.parse(zlib.gunzipSync(Buffer.concat(c)).toString()) as IngestPayload; traces.push(...(b.traces ?? [])); errors.push(...(b.errors ?? [])); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', () => r()));
  const app = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/supabase-app.cjs', import.meta.url)), order, `http://127.0.0.1:${(collector.address() as AddressInfo).port}`]);
  let out = '';
  app.stderr.on('data', (d) => (out += d));
  const code = await new Promise((r) => app.on('close', r));
  collector.close();
  assert.equal(code, 0, out);
  const of = (path: string) => traces.find((t) => t.path === path)!;
  return { of, errors, headers: JSON.parse(/HEADERS (.*)/.exec(out)![1]) as Array<string | null> };
}

for (const order of ['before', 'after'] as const) {
  test(`a client created ${order} Obzerver: calls recorded once, with the PostgREST error`, async () => {
    const { of, errors, headers } = await run(order);
    const calls = (p: string) => of(p).spans!.filter((s) => s.kind === 'db' || s.kind === 'http');

    const [failed, ...more] = calls('/events/42');
    assert.equal(more.length, 0);
    assert.equal(failed.name, 'events.select');
    assert.equal(failed.kind, 'db');
    assert.equal(failed.attrs!.statement, 'events.select?select=*&id=eq.?');
    assert.equal(failed.attrs!.status, 406);
    assert.equal(failed.attrs!.code, 'PGRST116');
    assert.match(failed.error!, /^PGRST116/);

    const cities = calls('/cities');
    assert.equal(cities.length, 1);
    assert.equal(cities[0].attrs!.rows, 3);
    assert.equal(cities[0].error, undefined);
    assert.ok(!JSON.stringify(cities).includes('secret-country'));

    const other = calls('/other');
    assert.equal(other.length, 1);
    assert.match(other[0].name, /^GET 127\.0\.0\.1/);
    assert.equal(other[0].attrs!.status, 200);
    assert.equal(headers.at(-1)!.split('-')[1], of('/other').traceId);

    // The 500 answered without throwing is an error, named by what was logged and where.
    const e = errors.find((x) => x.traceId === of('/events/42').traceId)!;
    assert.equal(e.message, 'load event failed: Cannot coerce the result to a single JSON object');
    assert.equal(e.class, 'LoggedError');
    assert.equal(e.handled, false);
    assert.match(e.frames.find((f) => f.inApp)!.file, /supabase-app\.cjs$/);
    assert.equal(of('/events/42').fingerprint, e.fingerprint);
    // A logged Error object is reported as itself.
    assert.equal(errors.find((x) => x.traceId === of('/caught').traceId)!.class, 'RangeError');
    // Nothing for an error log in a request that worked, or a 5xx that logged nothing.
    assert.equal(errors.length, 2);
  });
}

test('PostgREST calls: names, shapes without values, error codes', () => {
  const c = (m: string, p: string, q = '', prefer?: string) => postgrestCall(m, p, q, prefer);
  assert.equal(c('POST', '/rest/v1/events')!.name, 'events.insert');
  assert.equal(c('POST', '/rest/v1/events', '', 'resolution=merge-duplicates')!.name, 'events.upsert');
  assert.equal(c('PATCH', '/rest/v1/events', '?id=eq.5')!.statement, 'events.update?id=eq.?');
  assert.equal(c('DELETE', '/rest/v1/events', '?id=in.(1,2)')!.statement, 'events.delete?id=in.?');
  assert.equal(c('POST', '/rest/v1/rpc/nearby')!.name, 'nearby.rpc');
  assert.equal(c('GET', '/rest/v1/rpc/nearby', '?select=dana')!.statement, 'nearby.rpc?select=?');
  assert.equal(c('GET', '/rest/v1/e', '?or=(name.eq.dana,age.gt.3)&name=not.ilike.*x*&limit=5')!.statement, 'e.select?or=?&name=not.ilike.?&limit=?');
  assert.equal(c('GET', '/auth/v1/user'), null);
  assert.equal(postgrestCode('PostgREST; error=PGRST116'), 'PGRST116');
  assert.equal(postgrestCode(null), null);
  assert.equal(postgrestRows('0-24/*'), 25);
  assert.equal(postgrestRows('*/0'), undefined);
});
