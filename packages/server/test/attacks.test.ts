// 0.33.1: attacks seen in traffic: the rules, grouping and severity, who is told, and what is kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../dist/server.js';
import { injectionOf, isSignIn, probeOf } from '../../sdk/dist/attacks.js';
import { retention } from '../dist/db.js';

type Json = Record<string, any>;
const boot = () => createServer({ dbFile: ':memory:', alertIntervalMs: 1e9, port: 0, defaultKey: 'obz_live_test', plus: null });
type Srv = Awaited<ReturnType<typeof boot>>;
let seq = 0;
const trace = (o: Json): Json => ({ traceId: (++seq).toString(16).padStart(32, '0'), spanId: 'a'.repeat(16), parentSpanId: null, kind: 'http', method: 'GET', route: o.path, status: 200, ts: Date.now(), duration: 5, userId: null,
  failed: false, errorClass: null, fingerprint: null, errorMessage: null, queue: null, queueWait: null, attempt: null, sampled: false, name: `${o.method ?? 'GET'} ${o.path}`, ...o });
const send = async (srv: Srv, traces: Json[], service = 'api') => {
  const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { authorization: 'Bearer obz_live_test', 'x-obzerver-key': 'obz_live_test' }, payload: { service: { id: service }, traces } });
  assert.ok(r.statusCode < 300, `${r.statusCode} ${r.body}`);
};
const list = async (srv: Srv, q = '') => (await srv.app.inject({ url: `/api/attacks?range=86400000${q}` })).json() as Json;
const login = (client: string, account: string | null, status = 401, o: Json = {}) => trace({ method: 'POST', path: '/auth/login', status, security: { client, account, signIn: status === 401 ? 'failed' : 'ok' }, ...o });
const events = async (srv: Srv) => srv.db.all<Json>("SELECT e.message FROM alert_events e JOIN alert_rules r ON r.id = e.rule_id WHERE r.type = 'attack'");

test('input written to be run is found, encoded or not; ordinary text is not', () => {
  const bad: Array<[string, string]> = [
    ['id=1%27%20OR%20%271%27=%271', 'SQL injection'], ['id=1+or+1=1--', 'SQL injection'], ['q=x%2527%2520UNION%2520SELECT%2520password%2520FROM%2520users', 'SQL injection'],
    ['user=admin%27--', 'SQL injection'], ['id=1;DROP TABLE users', 'SQL injection'], ['id=1%20AND%20SLEEP(5)', 'SQL injection'],
    ['q=%3Cscript%3Ealert(1)%3C/script%3E', 'Script injection (XSS)'], ['q=<img src=x onerror=alert(1)>', 'Script injection (XSS)'],
    ['file=../../../../etc/passwd', 'Path traversal'], ['host=a;cat /etc/hosts', 'Command injection'], ['x=${jndi:ldap://e.com/a}', 'Log4Shell'],
    ['name={{7*7}}', 'Template injection'], ['url=http://169.254.169.254/latest/meta-data', 'Cloud metadata request (SSRF)'], ['password[$ne]=x', 'NoSQL injection'],
  ];
  for (const [query, rule] of bad) assert.equal(injectionOf({ query })?.rule, rule, query);
  const fine = ["name=Miles O'Brien", "q=Ben & Jerry's", 'q=salt and pepper = tasty', 'q=select a union rep', 'q=black or white', 'price[$gt]=5&sort=-created', 'q=rock %26%26 roll', 'q=5 < 6 and 7 > 6',
    'redirect=/orders?id=1&tab=2', 'q=C:\\Users\\dana', 'filter={"a":{"b":[1,2]}}', 'q=how to drop a table in half', 'range=86400000', 'q=100%25 cotton', 'tpl=${name}', 'q=order by phone', "q=it's 5 or 6 = many", 'path=../images/a.png', 'q=union station; select seats'];
  for (const query of fine) assert.equal(injectionOf({ query }), null, query);
  assert.equal(injectionOf({ body: '{"email":{"$ne":null}}' })?.rule, 'NoSQL injection');
  assert.equal(injectionOf({ body: '{"note":"it\'s \\"fine\\"","n":1}' }), null);
  assert.equal(injectionOf({ path: '/files/..%2f..%2f..%2fetc%2fpasswd' })?.rule, 'Path traversal');
});

test('a hostile value takes no time to check', () => {
  for (const v of ['<a '.repeat(3000), "' or ".repeat(2000), '%25'.repeat(3000), '../'.repeat(3000), '('.repeat(8000), '<a' + ' onx'.repeat(2000), "'" + ' '.repeat(8000), '${' + ' '.repeat(8000)]) {
    const t = performance.now();
    for (let i = 0; i < 20; i++) injectionOf({ query: `q=${v}`, path: `/${v}` });
    assert.ok((performance.now() - t) / 20 < 25, `${v.slice(0, 12)}… took ${((performance.now() - t) / 20).toFixed(1)} ms`);
  }
});

test('probes and sign-in routes', () => {
  assert.deepEqual(probeOf('/.env', 404), { what: 'Environment file', file: true });
  assert.ok(probeOf('/app/.env.production', 200)?.file);
  assert.equal(probeOf('/.git/config', 404)?.what, 'Git repository');
  assert.equal(probeOf('/wp-login.php', 404)?.what, 'WordPress');
  assert.equal(probeOf('/wp-login.php', 200), null, 'a real WordPress site answers it');
  for (const p of ['/', '/environment', '/api/env', '/docs/.well-known/security.txt', '/products/backup-camera', '/git/config', '/database/tables', '/user.environment']) assert.equal(probeOf(p, 404), null, p);
  for (const p of ['/auth/login', '/api/auth/sign-in/email', '/login', '/sessions', '/oauth/token', '/api/trpc/auth.login', '/api/auth/callback/credentials']) assert.ok(isSignIn('POST', p), p);
  for (const p of ['/orders', '/blog/how-to-login-faster', '/auth/refresh', '/tokens/list', '/email', '/users/local']) assert.ok(!isSignIn('POST', p), p);
  assert.ok(!isSignIn('GET', '/login'), 'showing the page is not a try');
  assert.ok(isSignIn('POST', '/enter', ['POST /enter']) && !isSignIn('GET', '/enter', ['POST /enter']));
});

test('failed sign-ins from one address: an attack at ten, one alert, and critical when an account gets in', async () => {
  const srv = await boot();
  for (let i = 0; i < 9; i++) await send(srv, [login('203.0.113.9', `[EMAIL:0000000${i % 5}]`)]);
  assert.equal((await list(srv)).attacks.length, 0, 'nine is not an attack yet');
  await send(srv, [login('203.0.113.9', '[EMAIL:00000004]'), login('198.51.100.7', '[EMAIL:aaaaaaaa]')]);
  let l = await list(srv);
  assert.equal(l.attacks.length, 1);
  assert.equal(l.attacks[0].title, '10 failed sign-ins from 203.0.113.9 on 5 accounts');
  assert.equal(l.attacks[0].severity, 'warning');
  assert.equal(l.summary.attention, 1);
  assert.equal((await srv.app.inject({ url: '/api/meta' })).json().openAttacks, 1);
  await send(srv, Array.from({ length: 30 }, () => login('203.0.113.9', '[EMAIL:00000001]')));
  assert.equal((await events(srv)).length, 1, 'told once while it goes on');
  // Someone else behind the same address signs in to an account nobody tried: not a break-in.
  await send(srv, [login('203.0.113.9', '[EMAIL:bbbbbbbb]', 200)]);
  assert.equal((await list(srv)).attacks[0].severity, 'warning');
  await send(srv, [login('203.0.113.9', '[EMAIL:00000002]', 200)]);
  l = await list(srv);
  assert.equal(l.attacks[0].severity, 'critical');
  assert.match(l.attacks[0].title, /then a successful one$/);
  assert.equal((await events(srv)).length, 2, 'told again because it got worse');
  await srv.app.close();
});

test('someone who forgot their password is not a break-in', async () => {
  const srv = await boot();
  await send(srv, Array.from({ length: 12 }, () => login('203.0.113.9', '[EMAIL:00000001]')));
  await send(srv, [login('203.0.113.9', '[EMAIL:00000001]', 200)]);
  assert.equal((await list(srv)).attacks[0].severity, 'warning');
  assert.equal(srv.db.get<Json>("SELECT COUNT(*) n FROM security_events WHERE status = 200")!.n, 0, 'nothing kept of the sign-in that worked');
  await srv.app.close();
});

test('one account tried from many addresses is one attack on the account', async () => {
  const srv = await boot();
  for (let i = 0; i < 12; i++) await send(srv, [login(`203.0.113.${i}`, '[EMAIL:00000001]')]);
  const l = await list(srv);
  assert.equal(l.attacks.length, 1);
  assert.equal(l.attacks[0].title, '12 failed sign-ins on one account from 12 addresses');
  // Its owner, from an address of their own, signs in: fine.
  await send(srv, [login('192.0.2.1', '[EMAIL:00000001]', 200)]);
  assert.equal((await list(srv)).attacks[0].severity, 'warning');
  await srv.app.close();
});

test('a scanner is one quiet row; a file it really got is critical', async () => {
  const srv = await boot();
  const probe = (path: string, status: number, o: Json = {}) => trace({ path, status, security: { client: '203.0.113.5', probe: 'Environment file', ...o } });
  await send(srv, [probe('/.env', 404), probe('/api/.env', 404), probe('/.env', 200)]);
  let l = await list(srv);
  assert.equal(l.attacks.length, 1);
  assert.equal(l.attacks[0].severity, 'info');
  assert.equal(l.attacks[0].count, 3);
  assert.equal(l.summary.attention, 0);
  assert.equal((await events(srv)).length, 0, 'nobody is woken up for a scanner');
  await send(srv, [probe('/.env', 200, { served: true })]);
  l = await list(srv);
  assert.equal(l.attacks[0].severity, 'critical');
  assert.equal(l.attacks[0].title, '203.0.113.5 fetched /.env');
  assert.equal((await events(srv)).length, 1);
  await srv.app.close();
});

test('suspicious input is quiet until it breaks a query in the database', async () => {
  const srv = await boot();
  const inj = { client: '203.0.113.6', injection: { rule: 'SQL injection', where: 'query id', sample: "1' OR '1'='1" } };
  await send(srv, [trace({ path: '/orders', status: 200, security: inj })]);
  assert.equal((await list(srv)).attacks[0].severity, 'info');
  const spans = (error: string) => [{ id: 'r', parentId: null, name: 'x', kind: 'request', start: 0, duration: 5, self: 5 }, { id: 'q', parentId: 'r', name: 'SELECT orders', kind: 'db', start: 1, duration: 2, self: 2, error, attrs: { system: 'postgres', statement: 'SELECT * FROM orders WHERE id = ?' } }];
  await send(srv, [trace({ path: '/orders', status: 500, security: inj, spans: spans('connection terminated') })]);
  assert.equal((await list(srv)).attacks[0].severity, 'info', 'a query that failed for another reason is not a hole');
  await send(srv, [trace({ path: '/orders', status: 500, security: inj, spans: spans('unterminated quoted string at or near "\'"') })]);
  const a = (await list(srv)).attacks[0];
  assert.equal(a.severity, 'critical');
  assert.equal(a.detail.reached.statement, 'SELECT * FROM orders WHERE id = ?');
  // An honest O'Brien that breaks a query shows the same hole.
  await send(srv, [trace({ path: '/search', status: 500, request: { query: "q=O'Brien" }, spans: spans('syntax error at or near "Brien"') })], 'shop');
  const b = (await list(srv, '&service=shop')).attacks[0];
  assert.equal(b.severity, 'critical');
  await srv.app.close();
});

test('one that needs a look stays listed after its window; a scanner doesn\'t', async () => {
  const srv = await boot();
  const old = Date.now() - 5 * 3600e3;
  await send(srv, [...Array.from({ length: 10 }, (_, i) => login('203.0.113.9', '[EMAIL:00000001]', 401, { ts: old + i * 1000 })), trace({ path: '/.env', status: 404, ts: old, security: { client: '203.0.113.5', probe: 'Environment file' } })]);
  const l = (await srv.app.inject({ url: '/api/attacks?range=3600000' })).json();
  assert.deepEqual(l.attacks.map((x: Json) => x.kind), ['signin']);
  assert.equal(l.summary.attention, 1);
  await srv.app.close();
});

test('addresses stay on security events, and go with them', async () => {
  const srv = await boot();
  await send(srv, [trace({ path: '/.env', status: 404, security: { client: '203.0.113.77', probe: 'Environment file' } }), login('203.0.113.78', null)]);
  const dump = JSON.stringify(['traces', 'spans', 'errors', 'logs'].map((t) => srv.db.all(`SELECT * FROM ${t}`)));
  assert.ok(!dump.includes('203.0.113'), 'never with the request');
  assert.ok(!dump.includes('security'));
  const now = Date.now();
  retention(srv.db, 7, now + 2 * 86400000);
  assert.deepEqual(srv.db.all<Json>('SELECT client FROM security_events').map((r) => r.client), ['203.0.113.77'], 'a failed sign-in that was no attack goes after a day');
  retention(srv.db, 7, now + 8 * 86400000);
  assert.equal(srv.db.get<Json>('SELECT COUNT(*) n FROM security_events')!.n, 0);
  await srv.app.close();
});

test('handled and ignored: a handled one comes back as new, an ignored address stays quiet', async () => {
  const srv = await boot();
  const flood = (n = 10) => send(srv, Array.from({ length: n }, () => login('203.0.113.9', '[EMAIL:00000001]')));
  await flood();
  const id = (await list(srv)).attacks[0].id;
  const set = (i: number, status: string) => srv.app.inject({ method: 'POST', url: `/api/attacks/${i}`, payload: { status } });
  assert.equal((await set(id, 'nope')).statusCode, 400);
  assert.equal((await set(id, 'resolved')).statusCode, 200);
  await flood();
  const l = (await list(srv)).attacks;
  assert.equal(l.length, 2);
  await set(l.find((a: Json) => a.status === 'open').id, 'ignored');
  await flood(20);
  assert.equal((await list(srv)).attacks.length, 2);
  assert.equal((await list(srv)).summary.attention, 0);
  assert.equal((await events(srv)).length, 2);
  const d = (await srv.app.inject({ url: `/api/attacks/${id}` })).json();
  assert.equal(d.events.length, 10);
  assert.ok(d.events[0].traceId);
  await srv.app.close();
});

test('OpenTelemetry apps: the same rules, on client.address and url.query', async () => {
  const srv = await boot();
  const kv = (o: Json) => Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: v } : { stringValue: v } }));
  const at = `${Date.now()}000000`;
  const span = (i: number, attrs: Json) => ({ traceId: (0xf000 + i).toString(16).padStart(32, '0'), spanId: (0xa000 + i).toString(16).padStart(16, '0'), name: 'GET', kind: 2, startTimeUnixNano: at, endTimeUnixNano: at, attributes: kv({ 'http.request.method': 'GET', 'client.address': '203.0.113.20', ...attrs }) });
  const r = await srv.app.inject({ method: 'POST', url: '/v1/traces', headers: { 'content-type': 'application/json', authorization: 'Bearer obz_live_test' }, payload: { resourceSpans: [{ resource: { attributes: kv({ 'service.name': 'py-api' }) }, scopeSpans: [{ spans: [
    span(1, { 'url.path': '/.git/config', 'http.response.status_code': 404 }),
    span(2, { 'url.path': '/items', 'url.query': 'id=1%20UNION%20SELECT%20*%20FROM%20users', 'http.response.status_code': 200 }),
    ...Array.from({ length: 10 }, (_, i) => span(10 + i, { 'http.request.method': 'POST', 'url.path': '/login', 'http.response.status_code': 401 })),
  ] }] }] } });
  assert.ok(r.statusCode < 300, r.body);
  const deadline = Date.now() + 15000;
  let l: Json = { attacks: [] };
  while (l.attacks.length < 3 && Date.now() < deadline) { l = await list(srv); if (l.attacks.length < 3) await new Promise((ok) => setTimeout(ok, 100)); }
  assert.deepEqual(l.attacks.map((a: Json) => `${a.kind} ${a.actor}`).sort(), ['injection 203.0.113.20', 'scan 203.0.113.20', 'signin 203.0.113.20']);
  await srv.app.close();
});

test('sign-ins without a caller: the app is named, and nobody is said to be safe', async () => {
  const srv = await boot();
  let i = 0;
  const send = async (service: string, client: string | null, n: number, status = 401) => {
    const traces = Array.from({ length: n }, () => { i++; return { traceId: (0xe000 + i).toString(16).padStart(32, '0'), spanId: (0xe000 + i).toString(16).padStart(16, '0'), parentSpanId: null, kind: 'http', name: 'POST /login', method: 'POST', route: '/login', path: '/login', status, ts: Date.now(), duration: 5, spans: [], sampled: false, failed: false, security: { client, query: null } }; });
    const r = await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { authorization: 'Bearer obz_live_test' }, payload: { sdk: { name: 'opentelemetry-python', version: '1.45.0' }, service: { id: service, instance: 'p:1' }, traces } });
    assert.ok(r.statusCode < 300, r.body);
  };
  await send('dark', null, 12);
  await send('proxied', '10.0.0.5', 12);
  await send('clear', '203.0.113.30', 12);
  const l = await list(srv);
  assert.deepEqual(l.unseen, ['dark', 'proxied'], 'a private address is the proxy, not one attacker');
  assert.deepEqual(l.attacks.map((a: Json) => [a.service, a.unsure]), [['clear', true]]);
  assert.match(l.attacks[0].advice, /whether anyone got in isn't known/);
  assert.deepEqual((await srv.app.inject('/api/attacks?service=clear')).json().unseen, []);
  const simple = async (service: string) => (await srv.app.inject(`/api/simple/security?service=${service}`)).json() as Json;
  const dark = (await simple('dark')).answers[0];
  assert.deepEqual([dark.answer, dark.tone], ['Not that we can see', 'neutral']);
  assert.match(dark.note, /password guessing on dark/);
  assert.match(dark.fixPrompt, /OTEL_SEMCONV_STABILITY_OPT_IN=http/);
  const clear = (await simple('clear')).answers[0];
  assert.deepEqual([clear.answer, clear.fixPrompt], ['Yes, and we can\'t tell if anyone got in', undefined]);
  await srv.app.close();
});

test('the alert: serious ones by default, every one when asked', async () => {
  const srv = await boot();
  const rules = (await srv.app.inject({ url: '/api/alerts' })).json().rules as Json[];
  const rule = rules.find((r) => r.type === 'attack')!;
  assert.ok(rule && rule.builtin, 'every project has it');
  const put = await srv.app.inject({ method: 'PUT', url: `/api/alerts/${rule.id}`, payload: { ...rule, params: { attacks: 'every' } } });
  assert.ok(put.statusCode < 300, put.body);
  await send(srv, [trace({ path: '/wp-login.php', status: 404, security: { client: '203.0.113.5', probe: 'WordPress' } })]);
  assert.equal((await events(srv)).length, 1);
  await srv.app.close();
});
