// 0.33.2: known vulnerabilities in what the apps load. OSV.dev is a stand-in that answers with real advisories (as
// published) and really matches versions; Node.js's list and release schedule are the real files, shortened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from '../dist/server.js';
import { compareVersions, inRange, satisfies } from '../dist/semver.js';
import { ecosystem, kindOfOsv } from '../dist/ecosystems.js';
import { parsePurl, readSbom } from '../dist/sbom.js';
import { cvss3, exploitOf } from '../dist/cvss.js';
import { newMcpToken } from '../dist/db.js';
import { prunePackages } from '../dist/vulnerabilities.js';

type Json = Record<string, any>;
const read = (f: string): Json => JSON.parse(fs.readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8')) as Json;
const ADVISORIES = fs.readdirSync(new URL('./fixtures/osv', import.meta.url)).map((f) => read(`osv/${f}`));

const order = (osvName: string) => { const e = ecosystem(kindOfOsv(osvName)!); return [e.compare, e.valid] as const; };
function osv() {
  const s = { list: structuredClone(ADVISORIES), asked: [] as string[], read: [] as string[], down: false as false | 'network' | number, nodeDown: false, page: 0 };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const get: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('node-')) { if (s.nodeDown) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); return reply(read(url.includes('schedule') ? 'node-schedule.json' : 'node-core.json')); }
    if (s.down === 'network') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (s.down) return reply({}, s.down);
    if (url.endsWith('/v1/querybatch')) {
      const { queries } = JSON.parse(String(init!.body)) as { queries: Json[] };
      return reply({ results: queries.map((q) => {
        s.asked.push(`${q.package.ecosystem === 'npm' ? '' : `${q.package.ecosystem} `}${q.package.name}@${q.version}`);
        const hits = s.list.filter((a) => a.affected.some((x: Json) => x.package.ecosystem === q.package.ecosystem && x.package.name === q.package.name && (x.versions?.includes(q.version) || (x.ranges ?? []).some((r: Json) => inRange(q.version, r.events, ...order(q.package.ecosystem))))));
        const from = Number(q.page_token ?? 0), size = s.page || hits.length || 1;
        return { ...(hits.length ? { vulns: hits.slice(from, from + size).map((a) => ({ id: a.id, modified: a.modified })) } : {}), ...(from + size < hits.length ? { next_page_token: String(from + size) } : {}) };
      }) });
    }
    const id = decodeURIComponent(url.split('/').at(-1)!);
    s.read.push(id);
    return reply(s.list.find((a) => a.id === id) ?? {}, 200);
  };
  return { s, get };
}
const boot = async (o: Json = {}) => {
  const { s, get } = osv();
  const srv = await createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, defaultKey: 'obz_live_test', plus: null,
    vulnerabilities: { fetch: get, osvUrl: 'https://osv.test', nodeAdvisoriesUrl: 'https://node-list.test/', nodeScheduleUrl: 'https://node-schedule.test/', ...o } });
  return { srv, s };
};
type Srv = Awaited<ReturnType<typeof boot>>['srv'];
let seq = 0;
const report = async (srv: Srv, service: string, list: Array<[string, string, string?]>, o: Json = {}) => {
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'obz_live_test' }, payload: {
    sdk: { name: '@obzerver/node', version: '0.33.2' }, service: { id: service, instance: o.instance ?? `${service}:1`, environment: 'production', node: 'v24.22.1' },
    ...(o.silent ? { logs: [{ ts: Date.now(), level: 'info', message: 'x' }] } : { packages: [{ ts: Date.now(), hash: o.hash ?? `h${++seq}`, node: '24.22.1', platform: 'linux', ...o.report, list: list.map(([n, v, by]) => [n, v, by ?? '']) }] }) } });
  assert.ok(r.statusCode < 300, r.body);
};
const call = async (srv: Srv, method: 'GET' | 'POST' | 'PUT', url: string, payload?: Json) => { const r = await srv.app.inject({ method, url: `/api/vulnerabilities${url}`, ...(payload ? { payload } : {}) }); return { status: r.statusCode, body: r.json() as Json }; };
const turnOn = (srv: Srv) => call(srv, 'PUT', '/settings', { on: true });
const check = async (srv: Srv) => (await call(srv, 'POST', '/check')).body;
const pkg = (b: Json, name: string) => (b.packages as Json[]).find((p) => p.name === name)!;
const alertsOf = (srv: Srv) => srv.db.all<Json>("SELECT e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'vulnerability' ORDER BY e.id").map((e) => e.message as string);
const issues = (srv: Srv) => srv.db.all<Json>("SELECT * FROM issues WHERE source_type = 'vulnerability' ORDER BY id");

test('versions: order, pre-releases, OSV events and the ranges Node.js writes', () => {
  for (const [a, b] of [['1.2.3', '1.2.10'], ['1.0.0-beta.2', '1.0.0-beta.11'], ['1.0.0-rc.1', '1.0.0'], ['1.0.0-alpha', '1.0.0-alpha.1'], ['1.0.0-1', '1.0.0-a'], ['v9.0.0', '10.0.0']]) assert.ok(compareVersions(a, b) < 0 && compareVersions(b, a) > 0, `${a} < ${b}`);
  assert.equal(compareVersions('1.0.0+build5', '1.0.0'), 0);
  const two = [{ introduced: '2.0.0' }, { fixed: '2.1.3' }, { introduced: '0' }, { fixed: '1.4.2' }];
  assert.deepEqual(inRange('1.4.1', two), { fixed: '1.4.2' });
  assert.equal(inRange('1.4.2', two), null);
  assert.deepEqual(inRange('2.1.0', two), { fixed: '2.1.3' });
  assert.deepEqual(inRange('2.1.3-rc.1', two), { fixed: '2.1.3' }, 'before the fix');
  assert.equal(inRange('3.0.0', two), null);
  assert.deepEqual(inRange('4.5.0', [{ introduced: '0' }, { last_affected: '4.5.0' }]), { fixed: null });
  assert.equal(inRange('4.5.1', [{ introduced: '0' }, { last_affected: '4.5.0' }]), null);
  assert.deepEqual(inRange('9.9.9', [{ introduced: '0' }]), { fixed: null });
  for (const [v, r, yes] of [['22.23.3', '22.x || 24.x', true], ['20.1.0', '22.x || 24.x', false], ['22.23.4', '^22.23.4 || ^24.22.1', true], ['22.23.3', '^22.23.4 || ^24.22.1', false], ['6.1.0', '>=6.0.0 <6.2.0 || 5.x', true], ['6.2.0', '>=6.0.0 <6.2.0 || 5.x', false],
    ['10.9.1', '^6.14.4 || >= 10.9.0', true], ['0.12.3', '0.12.x', true], ['0.10.3', '0.12.x', false], ['1.2.9', '~1.2.3', true], ['1.3.0', '~1.2.3', false], ['1.0.0', '', false]] as Array<[string, string, boolean]>) assert.equal(satisfies(v, r), yes, `${v} in ${r}`);
});

test('CVSS: scores as published by FIRST and NVD, and exploit maturity', () => {
  // The specification's examples, and scores NVD publishes for these CVEs.
  for (const [v, score] of [['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10], ['CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H', 7.2], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L', 5.3],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 7.5], ['CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:L/I:L/A:N', 6.4], ['CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H', 7.8], ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0]] as Array<[string, number]>) assert.equal(cvss3(v), score, v);
  for (const v of ['', 'CVSS:4.0/AV:N', 'CVSS:3.1/AV:N', 'CVSS:3.1/AV:Z/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H']) assert.equal(cvss3(v), null, v);
  assert.deepEqual(['CVSS:4.0/AV:N/E:P', 'CVSS:4.0/AV:N/E:A', 'CVSS:4.0/AV:N/E:U', 'CVSS:3.1/AV:N/E:P'].map(exploitOf), ['poc', 'attacked', null, null]);
});

test('off until someone turns it on: nothing is asked, and the environment can decide for good', async () => {
  const { srv, s } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20']]);
  const b = (await call(srv, 'GET', '')).body;
  assert.deepEqual([b.check.on, b.check.mode, b.packages.length, b.loaded, b.apps], [false, 'ask', 0, 1, 1]);
  await check(srv);
  assert.equal(s.asked.length, 0);
  assert.equal(srv.db.get("SELECT 1 FROM alert_rules WHERE type = 'vulnerability'"), undefined, 'no rule for a check that is off');
  await srv.app.close();

  const off = await boot({ mode: 'off' });
  await report(off.srv, 'shop', [['lodash', '4.17.20']]);
  assert.equal((await turnOn(off.srv)).status, 400);
  await check(off.srv);
  assert.equal(off.s.asked.length, 0);
  await off.srv.app.close();

  const on = await boot({ mode: 'on' });
  await report(on.srv, 'shop', [['lodash', '4.17.20']]);
  assert.equal((await check(on.srv)).packages.length, 1);
  await on.srv.app.close();
});

test('one row per package: what runs it, who loads it, and the version that fixes all of it', async () => {
  const { srv, s } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20'], ['path-to-regexp', '0.1.7', 'express'], ['express', '4.17.1'], ['body-parser', '1.20.3', 'express']]);
  await report(srv, 'billing', [['lodash', '4.17.20', 'legacy-lib'], ['path-to-regexp', '6.2.0', 'router'], ['jsonwebtoken', '8.5.1']]);
  await report(srv, 'billing', [['lodash', '4.17.20', 'legacy-lib'], ['path-to-regexp', '6.2.0', 'router'], ['jsonwebtoken', '8.5.1']], { instance: 'billing:2' });
  const b = (await turnOn(srv)).body;
  assert.deepEqual(b.packages.map((p: Json) => p.name).sort(), ['jsonwebtoken', 'lodash', 'path-to-regexp'], 'body-parser is on the fixed version');
  assert.equal(b.open, 3);

  const lodash = pkg(b, 'lodash');
  assert.deepEqual([lodash.severity, lodash.upgrade, lodash.major, lodash.versions], ['high', '4.17.21', false, ['4.17.20']]);
  assert.deepEqual(lodash.findings.map((f: Json) => [f.cve, f.severity, f.fixed]), [['CVE-2021-23337', 'high', '4.17.21'], ['CVE-2020-28500', 'moderate', '4.17.21']]);
  assert.deepEqual(lodash.apps.map((a: Json) => [a.service, a.env, a.instances, a.via]), [['billing', 'production', 2, ['legacy-lib']], ['shop', 'production', 1, ['']]]);
  assert.equal(lodash.command, 'npm install lodash@^4.17.21');
  assert.match(lodash.fixPrompt, /lodash.*4\.17\.20[\s\S]*Loaded by: the app itself, legacy-lib/);

  const p2r = pkg(b, 'path-to-regexp');
  assert.deepEqual(p2r.targets, [{ version: '0.1.7', upgrade: '0.1.12' }, { version: '6.2.0', upgrade: '6.3.0' }], 'each line has its own fix, past every advisory');
  assert.match(p2r.advice, /Your code doesn't load it itself: express and router do/);
  assert.deepEqual(p2r.findings.find((f: Json) => f.cve === 'CVE-2024-45296').fixedIn, ['0.1.10', '6.3.0']);

  assert.deepEqual(p2r.apps.map((a: Json) => a.path), [['router', 'path-to-regexp@6.2.0'], ['express@4.17.1', 'path-to-regexp@0.1.7']], 'how it got in, as far as it is known');
  assert.deepEqual(lodash.findings.map((f: Json) => [f.cvss, f.cwe]), [[7.2, ['CWE-77', 'CWE-94']], [5.3, ['CWE-1333', 'CWE-400']]]);
  assert.equal(p2r.findings[0].exploit, 'poc');

  const jwt = pkg(b, 'jsonwebtoken');
  assert.deepEqual([jwt.upgrade, jwt.major], ['9.0.0', true]);
  assert.match(jwt.advice, /new major version/);
  assert.equal(jwt.command, 'npm install jsonwebtoken@9.0.0');

  // Only names and versions were sent, once each.
  assert.equal(new Set(s.asked).size, s.asked.length);
  const one = (await srv.app.inject({ url: '/api/vulnerabilities?service=shop' })).json() as Json;
  assert.deepEqual(one.packages.map((p: Json) => p.name).sort(), ['lodash', 'path-to-regexp']);
  assert.deepEqual(pkg(one, 'path-to-regexp').versions, ['0.1.7']);
  await srv.app.close();
});

test('the first check is one alert and no issues; after it each new serious one gets both', async () => {
  const { srv, s } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20'], ['jsonwebtoken', '8.5.1'], ['body-parser', '1.20.2']]);
  s.list = s.list.filter((a) => a.id !== 'GHSA-qwcr-r2fm-qrc7');
  await turnOn(srv);
  assert.equal(alertsOf(srv).length, 1);
  assert.match(alertsOf(srv)[0], /2 packages have a critical or high/);
  assert.equal(issues(srv).length, 0);
  await check(srv);
  assert.equal(alertsOf(srv).length, 1, 'the same findings are not told twice');

  // An advisory is published about a package that didn't change.
  s.list.push(structuredClone(ADVISORIES.find((a) => a.id === 'GHSA-qwcr-r2fm-qrc7')!));
  await check(srv);
  assert.match(alertsOf(srv)[1], /^body-parser 1\.20\.2 in shop: body-parser vulnerable to denial of service.*\(CVE-2024-45590, high\)\. Upgrade to 1\.20\.3/);
  const [i] = issues(srv);
  assert.equal(i.title, 'Upgrade body-parser 1.20.2 to 1.20.3');
  assert.deepEqual([i.severity, i.service, i.source_ref], ['high', 'shop', 'body-parser']);

  // Another one on the same package reopens its issue instead of opening a second.
  srv.db.run("UPDATE issues SET status = 'closed' WHERE id = ?", i.id);
  s.list.push({ ...structuredClone(ADVISORIES.find((a) => a.id === 'GHSA-qwcr-r2fm-qrc7')!), id: 'GHSA-aaaa-bbbb-cccc', aliases: ['CVE-2026-1'], summary: 'Another one' });
  await check(srv);
  assert.equal(issues(srv).length, 1);
  assert.equal(issues(srv)[0].status, 'open');
  assert.match(issues(srv)[0].timeline, /Another one/);

  // A moderate one waits on the page.
  s.list.push({ ...structuredClone(ADVISORIES.find((a) => a.id === 'GHSA-29mw-wpgm-hmr9')!), id: 'GHSA-dddd-eeee-ffff', aliases: ['CVE-2026-2'] });
  const n = alertsOf(srv).length;
  assert.equal(pkg(await check(srv), 'lodash').findings.length, 3);
  assert.equal(alertsOf(srv).length, n);

  // Someone else asks for an issue by hand; asking twice gives the same one.
  const made = await call(srv, 'POST', '/issue', { name: 'jsonwebtoken' });
  assert.equal((await call(srv, 'POST', '/issue', { name: 'jsonwebtoken' })).body.id, made.body.id);
  assert.equal(pkg((await call(srv, 'GET', '')).body, 'jsonwebtoken').issueId, made.body.id);
  await srv.app.close();
});

test('a row goes when no running instance loads the version, not before', async () => {
  const { srv } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20']], { instance: 'old:1' });
  await turnOn(srv);
  await report(srv, 'shop', [['lodash', '4.17.21']], { instance: 'new:1' });
  let b = await check(srv);
  assert.equal(pkg(b, 'lodash').apps[0].instances, 1, 'the old instance still runs beside the new one');
  // The old instance stops; the new one goes on.
  srv.db.run('UPDATE services SET instances = ? WHERE id = ?', JSON.stringify({ 'old:1': Date.now() - 11 * 60000, 'new:1': Date.now() }), 'shop');
  b = await check(srv);
  assert.equal(b.packages.length, 0);
  assert.equal((await srv.app.inject({ url: '/api/meta' })).json().openVulnerabilities, 0);
  // The whole app stops for the night: what it runs is still what it runs.
  await report(srv, 'cron', [['lodash', '4.17.20']]);
  srv.db.run("UPDATE services SET last_seen = ?, instances = ? WHERE id = 'cron'", Date.now() - 20 * 3600e3, JSON.stringify({ 'cron:1': Date.now() - 20 * 3600e3 }));
  assert.equal((await check(srv)).packages.length, 1);
  srv.db.run("UPDATE services SET last_seen = last_seen - 31 * 86400000 WHERE id = 'cron'");
  assert.equal((await check(srv)).packages.length, 0);
  // Retention forgets instances that are gone, and their lists.
  srv.db.run("UPDATE package_reports SET last_seen = last_seen - 3 * 86400000 WHERE instance = 'old:1'");
  srv.db.run('UPDATE services SET instances = ? WHERE id = ?', JSON.stringify({ 'new:1': Date.now() }), 'shop');
  prunePackages(srv.db);
  assert.deepEqual(srv.db.all<Json>('SELECT instance FROM package_reports ORDER BY instance').map((r) => r.instance), ['cron:1', 'new:1']);
  assert.equal(srv.db.get<Json>('SELECT COUNT(*) n FROM package_lists')!.n, 2);
  await srv.app.close();
});

test('ignoring covers the advisories known today, not the next one', async () => {
  const { srv, s } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20']]);
  await turnOn(srv);
  await call(srv, 'POST', '/status', { name: 'lodash', advisories: ['GHSA-35jh-r3h4-6jhm'], status: 'ignored' });
  let p = pkg((await call(srv, 'GET', '')).body, 'lodash');
  assert.deepEqual([p.status, p.severity, p.findings[0].cve], ['open', 'moderate', 'CVE-2020-28500'], 'the row is as bad as what is left');
  assert.equal((await srv.app.inject({ url: '/api/meta' })).json().openVulnerabilities, 0);
  await call(srv, 'POST', '/status', { name: 'lodash', status: 'ignored' });
  assert.equal(pkg((await call(srv, 'GET', '?status=ignored')).body, 'lodash').status, 'ignored');
  s.list.push({ ...structuredClone(ADVISORIES.find((a) => a.id === 'GHSA-35jh-r3h4-6jhm')!), id: 'GHSA-aaaa-bbbb-cccc', aliases: ['CVE-2026-1'] });
  p = pkg(await check(srv), 'lodash');
  assert.deepEqual([p.status, p.findings.filter((f: Json) => f.status === 'open').length], ['open', 1]);
  await call(srv, 'POST', '/status', { name: 'lodash', status: 'open' });
  assert.equal(pkg((await call(srv, 'GET', '')).body, 'lodash').findings.filter((f: Json) => f.status === 'open').length, 3);
  assert.equal((await call(srv, 'POST', '/status', { name: 'nope', status: 'ignored' })).status, 404);
  await srv.app.close();
});

test('when OSV.dev can\'t be reached the page says so, keeps what it knew, and nothing is told twice', async () => {
  const { srv, s } = await boot();
  s.down = 'network';
  await report(srv, 'shop', [['lodash', '4.17.20']], { report: { node: '22.23.3' } });
  let b = (await turnOn(srv)).body;
  assert.equal(b.check.error, "The server couldn't reach osv.test (ENOTFOUND)");
  assert.equal(b.check.ok, null);
  assert.deepEqual(b.packages.map((p: Json) => p.name), ['node'], 'the Node.js list did answer');
  assert.equal(alertsOf(srv).length, 0, 'the first summary waits for a whole check');
  s.down = 503;
  assert.equal((await check(srv)).check.error, 'osv.test answered 503');
  s.down = false;
  b = await check(srv);
  assert.equal(b.check.error, null);
  assert.equal(b.packages.length, 2);
  assert.equal(alertsOf(srv).length, 1);
  s.down = 429; s.nodeDown = true;
  b = await check(srv);
  assert.equal(b.packages.length, 2, 'what was known stays');
  assert.match(b.check.error, /osv\.test answered 429 \(too many requests\)\. The server couldn't reach node-list\.test \(ECONNREFUSED\), for the Node\.js version/);
  await srv.app.close();
});

test('Node.js: its own advisories, this platform only, end of life, and never on Bun', async () => {
  const { srv } = await boot();
  await report(srv, 'api', [['express', '4.21.2']], { report: { node: '22.23.3' } });
  await report(srv, 'old', [['express', '4.21.2']], { report: { node: '18.4.0' } });
  await report(srv, 'win', [['express', '4.21.2']], { report: { node: '18.4.0', platform: 'win32' } });
  await report(srv, 'bun', [['express', '4.21.2']], { report: { node: '16.0.0', bun: '1.3.0' } });
  await turnOn(srv);
  const of = async (service: string) => ((await srv.app.inject({ url: `/api/vulnerabilities?service=${service}` })).json() as Json).packages[0] as Json;
  const api = await of('api');
  assert.deepEqual([api.kind, api.versions, api.upgrade, api.severity], ['node', ['22.23.3'], '22.23.4', 'high']);
  assert.ok(api.findings.some((f: Json) => f.cve === 'CVE-2026-111497'));
  assert.ok(!api.findings.some((f: Json) => /eol/.test(f.id)));
  const old = await of('old');
  assert.ok(old.findings.some((f: Json) => f.id === 'node-eol-18' && /end of life on 2025-04-30/.test(f.summary)));
  assert.match(old.advice, /Move to Node\.js \d+ \(LTS\)/);
  const both = pkg((await call(srv, 'GET', '')).body, 'node');
  assert.match(both.advice, /^18\.4\.0: move to Node\.js \d+ \(LTS\), this line gets no more fixes\. 22\.23\.3: run Node\.js 22\.23\.4 or later\. Change/, 'each line its own advice');
  assert.equal(both.command, null);
  assert.equal(await of('bun'), undefined);
  await srv.app.close();

  const w = await boot();
  await report(w.srv, 'win', [], { report: { node: '18.4.0', platform: 'win32' } });
  await report(w.srv, 'lin', [['a', '1.0.0']], { report: { node: '18.4.0', platform: 'linux' } });
  await turnOn(w.srv);
  const node = pkg((await call(w.srv, 'GET', '')).body, 'node');
  assert.ok(node.findings.some((f: Json) => f.cve === 'CVE-2024-27980'), 'a Windows one, with a Windows instance');
  await w.srv.app.close();
  const l = await boot();
  await report(l.srv, 'lin', [['a', '1.0.0']], { report: { node: '18.4.0' } });
  await turnOn(l.srv);
  assert.ok(!pkg((await call(l.srv, 'GET', '')).body, 'node').findings.some((f: Json) => f.cve === 'CVE-2024-27980'));
  await l.srv.app.close();
});

test('names a project keeps to itself are never sent, and odd reports do no harm', async () => {
  const { srv, s } = await boot();
  assert.equal((await call(srv, 'PUT', '/settings', { exclude: ['@acme/*', 'secret-lib', ' '] })).status, 200);
  assert.equal((await call(srv, 'PUT', '/settings', { exclude: ['not a name'] })).status, 400);
  await report(srv, 'shop', [['@acme/ui', '1.0.0'], ['secret-lib', '1.0.0'], ['secret-lib2', '1.0.0'], ['lodash', '4.17.20'], ['bad name', '1'], ['x', '1 || rm'], ['<img>', '1.0.0']]);
  await turnOn(srv);
  assert.deepEqual([...s.asked].sort(), ['lodash@4.17.20', 'secret-lib2@1.0.0']);
  for (const packages of [[null], [{}], [{ hash: 5, list: [] }], [{ hash: 'z', list: [null, 1, ['a']] }], 'x', { a: 1 }]) {
    const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'obz_live_test' }, payload: { service: { id: 'odd', instance: 'o' }, packages } });
    assert.ok(r.statusCode < 300, `${JSON.stringify(packages)} ${r.body}`);
  }
  // Two apps that claim the same list id keep their own lists.
  await report(srv, 'a', [['lodash', '4.17.21']], { hash: 'same' });
  await report(srv, 'b', [['jsonwebtoken', '8.5.1']], { hash: 'same' });
  assert.deepEqual(pkg(await check(srv), 'jsonwebtoken').apps.map((x: Json) => x.service), ['b']);
  await srv.app.close();
});

test('pages, changed and withdrawn advisories, malicious versions, and apps that aren\'t covered', async () => {
  const { srv, s } = await boot();
  s.page = 1;
  s.list.push({ id: 'MAL-2026-1', modified: 'x', summary: 'Malicious code in evil-lib', affected: [{ package: { ecosystem: 'npm', name: 'evil-lib' }, versions: ['1.0.1'] }] });
  await report(srv, 'shop', [['lodash', '4.17.20'], ['evil-lib', '1.0.1']]);
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'obz_live_test' }, payload: { sdk: { name: '@obzerver/node', version: '0.33.1' }, service: { id: 'older', instance: 'o:1' }, logs: [{ ts: Date.now(), level: 'info', message: 'x' }] } });
  await report(srv, 'node20', [['a', '1.0.0']], { report: { imports: false } });
  const b = (await turnOn(srv)).body;
  assert.equal(pkg(b, 'lodash').findings.length, 2, 'both pages');
  assert.equal(b.packages[0].name, 'evil-lib', 'first, above anything else');
  assert.equal(b.packages[0].severity, 'critical');
  assert.match(b.packages[0].advice, /Remove it now/);
  assert.deepEqual(b.blind.sort((x: Json, y: Json) => (x.service < y.service ? -1 : 1)), [{ service: 'node20', why: 'imports' }, { service: 'older', why: 'old-sdk' }]);

  const reads = s.read.length;
  await check(srv);
  assert.equal(s.read.length, reads, 'an advisory that did not change is not read again');
  const a = s.list.find((x) => x.id === 'GHSA-35jh-r3h4-6jhm')!;
  a.modified = 'later'; a.withdrawn = '2026-12-01T00:00:00Z';
  assert.deepEqual(pkg(await check(srv), 'lodash').findings.map((f: Json) => f.cve), ['CVE-2020-28500']);
  await srv.app.close();
});

test('the assistant\'s tool lists them', async () => {
  const { srv } = await boot();
  await report(srv, 'shop', [['lodash', '4.17.20']]);
  await turnOn(srv);
  const ask = async () => {
    const r = await srv.app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${newMcpToken(srv.db)}`, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_vulnerabilities', arguments: {} } } });
    return r.json().result.content[0].text as string;
  };
  assert.match(await ask(), /"upgrade": ?"4\.17\.21"/);
  await call(srv, 'PUT', '/settings', { on: false });
  assert.match(await ask(), /Not checked/);
  await srv.app.close();
});

// ---------------------------------------------------------------- 0.33.4: other languages, from an SBOM

test('versions in each language are ordered as that language orders them', () => {
  const up = (kind: 'pypi' | 'maven' | 'nuget' | 'go', list: string[]) => { const { compare } = ecosystem(kind); for (let i = 1; i < list.length; i++) assert.ok(compare(list[i - 1], list[i]) < 0 && compare(list[i], list[i - 1]) > 0, `${kind}: ${list[i - 1]} < ${list[i]}`); };
  // PEP 440's own list, and epochs and local versions.
  up('pypi', ['1.0.dev456', '1.0a1', '1.0a2.dev456', '1.0a12.dev456', '1.0a12', '1.0b1.dev456', '1.0b2', '1.0b2.post345.dev456', '1.0b2.post345', '1.0rc1.dev456', '1.0rc1', '1.0', '1.0+abc.5', '1.0+abc.7', '1.0+5', '1.0.post456.dev34', '1.0.post456', '1.1.dev1', '1.10', '2024.7.4', '1!0.1']);
  for (const [a, b] of [['1.0', '1.0.0'], ['1.0-alpha.1', '1.0a1'], ['1.0-1', '1.0.post1'], ['v1.0RC1', '1.0rc1']]) assert.equal(ecosystem('pypi').compare(a, b), 0, `${a} = ${b}`);
  up('maven', ['1.0-alpha-1', '1.0-beta1', '1.0-milestone-1', '1.0-rc1', '1.0-SNAPSHOT', '1.0', '1.0-sp1', '1.0-jre', '1.0-1', '1.0.1', '1.9', '1.10', '2.0-beta9', '2.3.1', '2.12.2', '2.13.0']);
  for (const [a, b] of [['1.0', '1'], ['1.0.0.Final', '1.0'], ['1.0-cr1', '1.0-rc1'], ['1.0-GA', '1.0.0'], ['5.3.0.RELEASE', '5.3.0']]) assert.equal(ecosystem('maven').compare(a, b), 0, `${a} = ${b}`);
  up('nuget', ['1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-RC.1', '1.0.0', '1.0.0.1', '1.0.1', '12.0.3', '13.0.1']);
  assert.equal(ecosystem('nuget').compare('1.0', '1.0.0.0'), 0);
  up('go', ['0.0.0-20210226172049-e18ecbb05110', '0.0.0-20220722155237-a158d28d115b', '0.16.0', '0.17.0', '1.20.10']);
});

test('reading an SBOM: CycloneDX and SPDX, what is skipped, and plain errors', () => {
  const py = readSbom(fs.readFileSync(new URL('./fixtures/sbom-python.cdx.json', import.meta.url), 'utf8'));
  assert.match(py.format, /^CycloneDX 1\./);
  const get = (k: string) => py.items.find((i) => i[0] === k);
  assert.equal(get('pypi:requests')?.[1], '2.30.0');
  assert.equal(get('pypi:urllib3')?.[2], 'pypi:requests', 'who brings it in, from the file\'s own graph');
  assert.ok(get('pypi:typing-extensions'), 'typing_extensions, as PyPI writes it');
  const java = readSbom(read('sbom-java.spdx.json'));
  assert.deepEqual(java.items, [['maven:org.apache.logging.log4j:log4j-core', '2.14.1', 'maven:org.springframework.boot:spring-boot'], ['maven:org.springframework.boot:spring-boot', '3.3.1', null]]);
  assert.deepEqual([java.skipped.system, java.skipped.private, java.found], [1, 1, { maven: 2 }], 'the system\'s packages, and one from a private registry');
  assert.equal(readSbom({ predicateType: 'https://spdx.dev/Document', predicate: read('sbom-java.spdx.json') }).items.length, 2, 'inside docker buildx\'s attestation');
  assert.equal(readSbom({ SPDX: read('sbom-java.spdx.json') }).items.length, 2);

  assert.deepEqual(parsePurl('pkg:npm/%40babel/core@7.24.0'), { type: 'npm', name: '@babel/core', version: '7.24.0', private: false });
  assert.equal(parsePurl('pkg:npm/@babel/core')?.name, '@babel/core');
  assert.deepEqual(parsePurl('pkg:golang/golang.org/x/net@v0.16.0?type=module#http2'), { type: 'golang', name: 'golang.org/x/net', version: 'v0.16.0', private: false });
  assert.equal(parsePurl('pkg:maven/a.b/c@1?repository_url=https://repo.maven.apache.org/maven2')?.private, false);
  for (const x of [null, '', 'pkg:', 'pkg:npm', 'http://x', 'pkg:npm/']) assert.equal(parsePurl(x), null);
  assert.throws(() => readSbom('<bom xmlns="x"/>'), /XML/);
  assert.throws(() => readSbom('nope'), /isn't JSON/);
  assert.throws(() => readSbom('{"artifacts":[]}'), /Syft's own format/);
  assert.throws(() => readSbom({}), /neither a CycloneDX nor an SPDX/);
  for (const junk of [{ bomFormat: 'CycloneDX', components: [null, 5, { purl: 5 }, { purl: 'pkg:pypi/x@' }, { purl: 'pkg:golang/me/app@(devel)' }, { purl: 'pkg:pypi/%E0%A4@1' }], dependencies: [null, { ref: 1, dependsOn: [1, null] }] }, { spdxVersion: 'SPDX-2.3', packages: [null, {}, { externalRefs: [null] }], relationships: [null, {}] }]) assert.equal(readSbom(junk).items.length, 0);
});

const cdx = (purls: string[], more: Json = {}) => ({ bomFormat: 'CycloneDX', specVersion: '1.6', components: purls.map((purl) => ({ type: 'library', 'bom-ref': purl, purl })), ...more });
const upload = async (srv: Srv, q: string, body: unknown, headers: Json = {}) => { const r = await srv.app.inject({ method: 'POST', url: `/v1/sbom${q}`, headers: { 'x-obzerver-key': 'obz_live_test', 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.statusCode, body: r.json() as Json }; };
const python = async (srv: Srv, service: string, version: string | null, instance = `${service}:1`) => {
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': 'obz_live_test' }, payload: { sdk: { name: 'opentelemetry-python', version: '1.45.0' }, service: { id: service, instance, environment: 'production', ...(version ? { version } : {}) }, logs: [{ ts: Date.now(), level: 'info', message: 'up' }] } });
  assert.ok(r.statusCode < 300, r.body);
};

test('a Python app: its SBOM is checked for the version that runs, and only while it runs', async () => {
  const { srv, s } = await boot();
  await python(srv, 'ml', '1.4.0');
  const real = fs.readFileSync(new URL('./fixtures/sbom-python.cdx.json', import.meta.url), 'utf8');
  assert.deepEqual((await call(srv, 'GET', '')).body.blind, [{ service: 'ml', why: 'otel' }]);
  const up = await upload(srv, '?service=ml&version=1.4.0', real);
  assert.deepEqual([up.status, up.body.service, up.body.version, up.body.note], [200, 'ml', '1.4.0', undefined]);
  assert.equal(up.body.found.pypi, up.body.packages);

  let b = (await turnOn(srv)).body;
  assert.deepEqual([b.blind, b.apps, b.installed], [[], 1, b.loaded]);
  const r = pkg(b, 'requests');
  assert.deepEqual([r.id, r.kind, r.upgrade, r.severity], ['pypi:requests', 'pypi', '2.31.0', 'moderate']);
  assert.deepEqual(r.findings.map((f: Json) => f.id), ['GHSA-j8r2-6x86-q33q'], 'PyPI\'s record of the same thing isn\'t a second one');
  assert.deepEqual([r.apps[0].from, r.command], ['installed', 'pip install "requests>=2.31.0"']);
  assert.match(r.fixPrompt, /Python package[\s\S]*pyproject\.toml/);
  assert.match(pkg(b, 'jinja2').advice, /^Upgrade to 3\.1\.6 or later and redeploy\. fastapi brings it in; your code may ask for it too\.$/, 'this file doesn\'t say what the app asks for itself');
  assert.deepEqual([pkg(b, 'jinja2').upgrade, pkg(b, 'jinja2').findings.length], ['3.1.6', 2]);
  assert.ok(s.asked.includes('PyPI requests@2.30.0'));

  // 1.5.0 goes live without an SBOM: not "no vulnerabilities".
  await python(srv, 'ml', '1.5.0');
  b = (await call(srv, 'GET', '')).body;
  assert.deepEqual([b.packages.length, b.blind], [0, [{ service: 'ml', why: 'no-sbom', version: '1.5.0' }]]);
  const simple = async () => ((await srv.app.inject('/api/simple/security')).json() as Json).answers[2] as Json;
  assert.equal((await simple()).answer, 'We can\'t tell');
  assert.match((await simple()).note, /1\.5\.0/);
  assert.match((await simple()).fixPrompt, /\/v1\/sbom\?service=/);
  // Its SBOM arrives, with the fix in it.
  await upload(srv, '?service=ml&version=1.5.0', cdx(['pkg:pypi/requests@2.32.3', 'pkg:pypi/Jinja2@3.1.6']));
  b = await check(srv);
  assert.deepEqual([b.packages.length, b.blind.length, b.loaded], [0, 0, 2]);
  assert.equal((await simple()).answer, 'No');
  await srv.app.close();
});

test('Java, .NET and Go: names, fixes and commands', async () => {
  const { srv, s } = await boot();
  for (const a of ['orders', 'reports', 'gateway']) await python(srv, a, '1');
  await upload(srv, '?service=orders&version=1', read('sbom-java.spdx.json'));
  await upload(srv, '?service=reports&version=1', cdx(['pkg:nuget/Newtonsoft.Json@12.0.3', 'pkg:nuget/Serilog@4.0.0']));
  await upload(srv, '?service=gateway&version=1', cdx(['pkg:golang/golang.org/x/net@v0.16.0', 'pkg:golang/stdlib@1.20.9']));
  const b = (await turnOn(srv)).body;
  const log4j = pkg(b, 'org.apache.logging.log4j:log4j-core');
  assert.deepEqual([log4j.severity, log4j.upgrade, log4j.command, log4j.apps[0].path], ['critical', '2.15.0', null, ['org.springframework.boot:spring-boot@3.3.1', 'org.apache.logging.log4j:log4j-core@2.14.1']]);
  assert.match(log4j.advice, /^Upgrade to 2\.15\.0 .*spring-boot brings it in/);
  // A file with the app at its root does say.
  await upload(srv, '?service=orders&version=1', cdx(['pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1', 'pkg:maven/a.b/web@1'], { metadata: { component: { 'bom-ref': 'app' } }, dependencies: [{ ref: 'app', dependsOn: ['pkg:maven/a.b/web@1'] }, { ref: 'pkg:maven/a.b/web@1', dependsOn: ['pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1'] }] }));
  assert.match(pkg((await call(srv, 'GET', '')).body, log4j.name).advice, /^Your code doesn't ask for it itself: a\.b:web does\./);
  assert.equal(pkg(b, 'Newtonsoft.Json').command, 'dotnet add package Newtonsoft.Json --version 13.0.1');
  const net = pkg(b, 'golang.org/x/net');
  assert.deepEqual([net.command, net.findings.map((f: Json) => f.id)], ['go get golang.org/x/net@v0.17.0', ['GHSA-4374-p667-p6c8']]);
  assert.match(pkg(b, 'stdlib').advice, /build the app with Go 1\.20\.10/);
  assert.ok(s.asked.includes('Maven org.apache.logging.log4j:log4j-core@2.14.1') && s.asked.includes('Go golang.org/x/net@0.16.0'));
  assert.ok(!s.asked.some((x) => /acme|openssl/.test(x)), 'private and system packages aren\'t asked about');
  // Ignored and opened as an issue by its id.
  assert.equal((await call(srv, 'POST', '/status', { name: 'nuget:Newtonsoft.Json', status: 'ignored' })).status, 200);
  assert.equal((await call(srv, 'GET', '')).body.packages.find((p: Json) => p.id === 'nuget:Newtonsoft.Json').status, 'ignored');
  const i = await call(srv, 'POST', '/issue', { name: log4j.id });
  assert.equal(pkg((await call(srv, 'GET', '')).body, log4j.name).issueId, i.body.id);
  await srv.app.close();
});

test('uploading: who may, what is said back, and when an SBOM isn\'t used', async () => {
  const { srv } = await boot({ mode: 'on' });
  const ok = cdx(['pkg:pypi/requests@2.30.0']);
  assert.equal((await upload(srv, '?service=ml', ok, { 'x-obzerver-key': 'nope' })).status, 401);
  assert.match((await upload(srv, '', ok)).body.error, /which app/);
  assert.match((await upload(srv, '?service=ml', '')).body.error, /empty/);
  assert.match((await upload(srv, '?service=ml', cdx(['pkg:deb/debian/openssl@3.0']))).body.error, /only 1 of the system's/);
  assert.match((await upload(srv, '?service=ml&version=2', ok)).body.note, /No app called ml has reported yet/);
  await python(srv, 'ml', '1');
  assert.match((await upload(srv, '?service=ml&version=2', ok, { 'content-type': 'application/json' })).body.note, /ml runs 1 now/);
  await python(srv, 'bare', null);
  assert.match((await upload(srv, '?service=bare&version=2', ok)).body.note, /doesn't report its version/);
  assert.equal((await check(srv)).packages[0].apps.map((a: Json) => a.service).join(), 'bare', 'the newest one, when the app doesn\'t say');
  // An app on our SDK says what it loads: that counts.
  await report(srv, 'shop', [['express', '5.1.0']]);
  assert.match((await upload(srv, '?service=shop&version=1', ok)).body.note, /@obzerver\/node/);
  assert.equal((await check(srv)).packages[0].apps.length, 1);
  await srv.app.close();
});

test('names kept from OSV.dev, however each language writes them', async () => {
  const { srv, s } = await boot();
  await python(srv, 'app', '1');
  assert.equal((await call(srv, 'PUT', '/settings', { exclude: ['My_Lib', 'com.acme:*', 'github.com/acme/*', 'acme.core', 'Acme.*'] })).status, 200);
  await upload(srv, '?service=app&version=1', cdx(['pkg:pypi/my-lib@1.0', 'pkg:maven/com.acme/web@1.0', 'pkg:golang/github.com/acme/tool@v1.0.0', 'pkg:nuget/Acme.Core@1.0.0', 'pkg:nuget/acme.web@1.0.0', 'pkg:pypi/requests@2.32.3']));
  await turnOn(srv);
  assert.deepEqual(s.asked, ['PyPI requests@2.32.3']);
  await srv.app.close();
});

test('the first SBOM of an app is one alert, not one for each package', async () => {
  const { srv } = await boot();
  await report(srv, 'shop', [['express', '5.1.0']]);
  await turnOn(srv);
  await python(srv, 'orders', '1');
  await upload(srv, '?service=orders&version=1', cdx(['pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1', 'pkg:pypi/pillow@9.0.0']));
  await check(srv);
  assert.deepEqual([alertsOf(srv).length, issues(srv).length], [1, 0]);
  assert.match(alertsOf(srv)[0], /First check of what orders runs with: 2 packages have/);
  // Something new in the same app is told by itself.
  await upload(srv, '?service=orders&version=1', cdx(['pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1', 'pkg:pypi/pillow@9.0.0', 'pkg:nuget/Newtonsoft.Json@12.0.3']));
  await check(srv);
  assert.deepEqual([alertsOf(srv).length, issues(srv).length], [2, 1]);
  assert.match(alertsOf(srv)[1], /Newtonsoft\.Json 12\.0\.3 in orders/);
  await srv.app.close();
});
