// Simple mode's Security page: the three questions, what counts as a yes, and that Done holds until it happens again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from '../dist/server.js';
import { generate } from '../dist/seed.js';

type Json = Record<string, any>;
const advisory = JSON.parse(fs.readFileSync(new URL('./fixtures/osv/GHSA-35jh-r3h4-6jhm.json', import.meta.url), 'utf8')) as Json;
const boot = async (o: Json = {}) => {
  const osv = { down: false, list: [advisory] as Json[] };
  const get: typeof fetch = async (u, init) => {
    const url = String(u);
    if (osv.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (url.includes('node-')) return new Response('{}');
    if (url.endsWith('querybatch')) return new Response(JSON.stringify({ results: (JSON.parse(String(init!.body)).queries as Json[]).map((q) => ({ vulns: osv.list.filter((a) => a.affected[0].package.name === q.package.name).map((a) => ({ id: a.id, modified: 'm' })) })) }));
    return new Response(JSON.stringify(osv.list.find((a) => url.endsWith(a.id))));
  };
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, defaultKey: 'k', plus: null, vulnerabilities: { fetch: get, osvUrl: 'https://osv.test', nodeAdvisoriesUrl: 'https://node-list.test/', nodeScheduleUrl: 'https://node-schedule.test/', ...o } });
  const page = async (q = '') => { const r = await srv.app.inject({ url: `/api/simple/security${q}` }); assert.equal(r.statusCode, 200, r.body); return r.json() as Json; };
  const post = async (url: string, payload: Json, method: 'POST' | 'PUT' = 'POST') => { const r = await srv.app.inject({ method, url, payload }); assert.ok(r.statusCode < 300, `${url} ${r.body}`); return r; };
  let n = 0;
  const send = async (extra: Json) => {
    const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'k' }, payload: { sdk: { name: '@obzerver/node', version: '0.33.2' }, service: { id: 'shop', instance: 'h:1' }, ...extra } });
    assert.ok(r.statusCode < 300, r.body);
  };
  const signIn = (status: number, client = '203.0.113.9') => { n++; return { traceId: n.toString(16).padStart(32, '0'), spanId: n.toString(16).padStart(16, '0'), parentSpanId: null, kind: 'http', name: 'POST /login', method: 'POST', route: '/login', path: '/login', status, ts: Date.now(), duration: 20, spans: [], sampled: false, failed: false, security: { client, account: 'acc1', signIn: status === 200 ? 'ok' : 'failed' } }; };
  return { srv, osv, page, post, send, signIn };
};
const of = (p: Json, id: string) => (p.answers as Json[]).find((a) => a.id === id)!;
const packages = (list: Array<[string, string, string]>) => ({ packages: [{ ts: Date.now(), hash: `h${JSON.stringify(list).length}`, node: '24.22.1', platform: 'linux', list }] });

test('quiet: it never says safe while a check hasn\'t run', async () => {
  const { srv, osv, page, post, send } = await boot();
  await send(packages([['express', '5.0.0', '']]));
  let p = await page();
  assert.deepEqual([p.headline, p.tone, p.turnOn], ['Nothing wrong so far', 'neutral', { packages: 1 }]);
  assert.deepEqual(p.answers.map((a: Json) => a.answer), ['No', 'No', 'Not checked']);
  osv.down = true;
  await post('/api/vulnerabilities/settings', { on: true }, 'PUT');
  p = await page();
  assert.deepEqual([p.headline, p.turnOn, of(p, 'packages').answer], ['Nothing wrong so far', null, 'Not checked yet']);
  assert.match(of(p, 'packages').note, /didn't go through.*osv\.test/);
  osv.down = false;
  await post('/api/vulnerabilities/check', {});
  p = await page();
  assert.deepEqual([p.headline, p.tone, of(p, 'packages').answer, of(p, 'packages').note], ['Looks safe', 'good', 'No', undefined]);
  await srv.app.close();

  const off = await boot({ mode: 'off' });
  p = await off.page();
  assert.equal(p.turnOn, null);
  assert.match(of(p, 'packages').note, /turned off on this server/);
  await off.srv.app.close();
});

test('an app that can\'t say what it uses never gets a "safe"', async () => {
  const { srv, page, post, send } = await boot();
  const python = { sdk: { name: 'opentelemetry-python', version: '1.45.0' }, service: { id: 'ml', instance: 'p:1' }, logs: [{ ts: Date.now(), level: 'info', message: 'up' }] };
  await send(python);
  let p = await page();
  assert.deepEqual([p.headline, p.tone, p.turnOn, of(p, 'packages').answer], ['Nothing wrong so far', 'neutral', null, 'We can\'t tell']);
  assert.match(of(p, 'packages').note, /packages ml uses, because it reports over OpenTelemetry/);
  await send(packages([['express', '5.0.0', '']]));
  await post('/api/vulnerabilities/settings', { on: true }, 'PUT');
  p = await page();
  assert.deepEqual([p.headline, p.tone, of(p, 'packages').answer], ['Nothing wrong so far', 'neutral', 'Not in the apps we can check']);
  assert.match(of(p, 'packages').note, /ml uses/);
  assert.equal((await page('?service=shop')).headline, 'Looks safe');
  assert.equal(of(await page('?service=ml'), 'packages').answer, 'We can\'t tell');
  await srv.app.close();
});

test('packages: one prompt for all of them; moderate ones wait in Advanced; malicious ones first', async () => {
  const { srv, osv, page, post, send } = await boot();
  osv.list.push({ ...structuredClone(advisory), id: 'GHSA-mmmm-mmmm-mmmm', database_specific: { severity: 'MODERATE' }, affected: [{ package: { ecosystem: 'npm', name: 'minor-lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }] });
  await send(packages([['lodash', '4.17.20', ''], ['minor-lib', '1.0.0', '']]));
  await post('/api/vulnerabilities/settings', { on: true }, 'PUT');
  let a = of(await page(), 'packages');
  assert.deepEqual([a.answer, a.tone, a.items.length], ['Yes, 1 package needs an update', 'warn', 1]);
  assert.deepEqual([a.items[0].title, a.items[0].detail, a.items[0].done], ['Update 1 package', 'lodash', undefined]);
  assert.match(a.items[0].fixPrompt, /- lodash: 4\.17\.20 to 4\.17\.21 or later\. Used by shop\./);
  assert.doesNotMatch(a.items[0].fixPrompt, /minor-lib/);
  osv.list.push({ id: 'MAL-1', summary: 'x', affected: [{ package: { ecosystem: 'npm', name: 'evil-lib' }, versions: ['1.0.0'] }] }, { ...structuredClone(advisory), id: 'GHSA-nnnn-nnnn-nnnn', affected: [{ package: { ecosystem: 'npm', name: 'stuck-lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }] }] });
  await send(packages([['lodash', '4.17.20', ''], ['evil-lib', '1.0.0', ''], ['stuck-lib', '1.0.0', '']]));
  await post('/api/vulnerabilities/check', {});
  a = of(await page(), 'packages');
  assert.deepEqual(a.items.map((i: Json) => i.title), ['Remove evil-lib now', 'Update 1 package', '1 package can\'t be fixed yet']);
  assert.deepEqual([a.answer, a.tone], ['Yes, 3 packages need attention', 'bad']);
  await srv.app.close();
});

test('attacks: guessing, then getting in; Done holds until it happens again', async () => {
  const { srv, page, post, send, signIn } = await boot();
  await send({ traces: Array.from({ length: 25 }, () => signIn(401)) });
  let a = of(await page(), 'attacks');
  assert.deepEqual([a.answer, a.tone, a.items[0].title], ['Yes, but it looks like nobody got in', 'warn', 'Someone is guessing passwords']);
  await send({ traces: [signIn(200)] });
  let p = await page();
  a = of(p, 'attacks');
  assert.deepEqual([a.answer, a.tone, p.headline, p.summary], ['Yes, and someone got in', 'bad', '1 thing to fix', 'Start with the account someone got into.']);
  assert.match(a.items[0].detail, /After 25 wrong tries on shop/);
  await post(`/api/attacks/${a.items[0].done.attacks[0]}`, { status: 'resolved' });
  assert.equal(of(await page(), 'attacks').answer, 'No');
  await send({ traces: Array.from({ length: 12 }, () => signIn(401)) });
  p = await page();
  assert.notEqual(of(p, 'attacks').answer, 'No', 'the next round is shown again');
  await srv.app.close();
});

test('the demo: short, in plain words, and every line has something to press', async () => {
  const { srv, page, post } = await boot();
  await generate(srv.ingest, { hours: 6, rpm: 20, flat: true });
  const p = await page();
  const items = p.answers.flatMap((a: Json) => a.items) as Json[];
  assert.equal(p.headline, `${items.length} things to fix`);
  for (const i of items) assert.ok(i.fixPrompt || i.ask || i.link, i.title);
  assert.doesNotMatch(JSON.stringify(p.answers.map((a: Json) => [a.question, a.answer, a.note, a.items.map((i: Json) => [i.title, i.detail])])), /CVE-|GHSA|CVSS|CWE|ReDoS|injection|critical|severity/i);
  const leak = of(p, 'leaks').items[0];
  assert.deepEqual(of(p, 'leaks').items.map((i: Json) => i.title), ['Passwords are written to your logs', 'Passwords are sent to an AI model']);
  assert.match(leak.detail, /^By shop-api\. We hide them here/);
  for (const fp of leak.done.secrets) await post(`/api/secrets/${fp}`, { status: 'resolved' });
  assert.equal(of(await page(), 'leaks').items.some((i: Json) => i.id === leak.id), false);
  await srv.app.close();
});
