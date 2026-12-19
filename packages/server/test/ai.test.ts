// Ask Obzeri: the agent loop over the MCP tools, against fake Anthropic and OpenAI APIs that script the
// model's moves. The point is the server's guarantees, not the model: answers come from tools, invented ids
// are removed, sources and time range are the real ones, confidence is lowered when checks fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IngestPayload } from '@obzerver/node/protocol';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;

let seq = 0;
function traffic(service: string, route: string, n: number, opts: { fail?: boolean; duration?: number } = {}): IngestPayload {
  const ts = Date.now() - 5 * 60000;
  return {
    sdk: { name: '@obzerver/node', version: '0.22.2' }, service: { id: service, version: '1.2.0', instance: 'h:1' },
    traces: Array.from({ length: n }, (_, i) => ({
      traceId: (++seq).toString(16).padStart(32, 'c'), spanId: 'b'.repeat(16), parentSpanId: null, kind: 'http' as const, name: `GET ${route}`, method: 'GET', route, path: route,
      status: opts.fail ? 500 : 200, ts: ts + i * 100, duration: opts.duration ?? 20, userId: null, failed: !!opts.fail, errorClass: null, fingerprint: null, errorMessage: null,
      queue: null, queueWait: null, attempt: null, sampled: false,
    })),
  } as unknown as IngestPayload;
}

/** A fake model API: `script` decides each reply from the request it receives. */
function fakeModel(script: (body: Json, n: number) => Json) {
  const seen: Json[] = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }).on('end', () => {
      const body = JSON.parse(raw) as Json;
      seen.push({ body, headers: req.headers, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(script(body, seen.length)));
    });
  });
  return { srv, seen, listen: () => new Promise<string>((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`))) };
}

const events = (body: string): Json[] => body.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)) as Json);

async function harness() {
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const req = async (method: string, url: string, body?: unknown, project?: string) => {
    const r = await srv.app.inject({ method: method as 'GET', url, payload: body as never, headers: project ? { 'x-obzerver-project': project } : {} });
    return { status: r.statusCode, json: () => r.json() as Json, body: r.body };
  };
  return { srv, req };
}

test('Anthropic: tools run against the project, the answer is verified before it is shown', async (t) => {
  const { srv, req } = await harness();
  srv.ingest(traffic('api', '/orders', 40, { duration: 30 }));
  srv.ingest(traffic('api', '/search', 10, { duration: 900 }));
  const model = fakeModel((body, n) => {
    if (n === 1) return { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Checking where time goes.' }, { type: 'tool_use', id: 'tu1', name: 'list_operations', input: { minutes: 1440, sort: 'totalTime' } }] };
    if (n === 2) return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'get_overview', input: { minutes: 10080 } }] };
    return {
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu3', name: 'answer', input: {
        summary: '**GET /search** spends the most time: 10 calls at ~900 ms.',
        evidence: [
          { claim: 'GET /search total time is the highest', value: '9,000 ms over 10 calls', tool: 'list_operations' },
          { claim: 'CPU was fine', value: '12%', tool: 'get_runtime' },
        ],
        links: [
          { kind: 'operation', ref: 'GET /search', service: 'api', opKind: 'http', label: 'GET /search' },
          { kind: 'execution', ref: '999999', label: 'made-up execution' },
          { kind: 'trace', ref: 'f'.repeat(32), label: 'made-up trace' },
        ],
        confidence: 'high', confidenceReason: 'Direct measurement over 24h.', followUps: ['Which query is slow in GET /search?'],
      } }],
    };
  });
  const base = await model.listen();

  await t.test('settings: not configured, then saved with a masked key', async () => {
    assert.deepEqual((await req('GET', '/api/settings/ai')).json(), { configured: false, keepLookingAuto: false });
    // 0.31.5: Let AI keep looking needs the connection; running it on its own is off until turned on.
    const look = await req('POST', '/api/anomalies/groups/1/investigation/keep-looking');
    assert.equal(look.status, 400);
    assert.match(look.json().error, /^Connect AI first/);
    // Running it on its own is part of Obzerver Plus; turning it off is always allowed.
    const auto = await req('PUT', '/api/settings/ai/keep-looking', { auto: true });
    assert.equal(auto.status, 402);
    assert.equal(auto.json().plus, 'keep-looking');
    assert.equal((await req('GET', '/api/settings/ai')).json().keepLookingAuto, false);
    assert.deepEqual((await req('PUT', '/api/settings/ai/keep-looking', { auto: false })).json(), { auto: false });
    const ask = await req('POST', '/api/ai/ask', { question: 'hi' });
    assert.equal(ask.status, 400);
    assert.match(ask.json().error, /not set up/);
    assert.equal((await req('PUT', '/api/settings/ai', { provider: 'anthropic' })).status, 400, 'key required');
    const saved = (await req('PUT', '/api/settings/ai', { provider: 'anthropic', apiKey: 'sk-ant-api03-abcdefghijklmnop', baseUrl: base })).json();
    assert.deepEqual([saved.configured, saved.provider, saved.model, saved.apiKey], [true, 'anthropic', 'claude-sonnet-5-5', '••••mnop']);
  });

  let evs: Json[] = [];
  await t.test('the loop: real tool calls stream as steps, then one answer', async () => {
    const r = await req('POST', '/api/ai/ask', { question: 'Which endpoint wastes the most time?' });
    assert.equal(r.status, 200);
    evs = events(r.body);
    assert.deepEqual(evs.map((e) => e.type), ['note', 'step', 'step_done', 'step', 'step_done', 'answer', 'usage', 'done']);
    assert.deepEqual(evs.filter((e) => e.type === 'step').map((e) => e.tool), ['list_operations', 'get_overview']);
    // What the model was given.
    const first = model.seen[0];
    assert.equal(first.headers['x-api-key'], 'sk-ant-api03-abcdefghijklmnop');
    assert.equal(first.body.model, 'claude-sonnet-5-5');
    assert.ok(first.body.tools.some((x: Json) => x.name === 'answer') && first.body.tools.some((x: Json) => x.name === 'get_error_details'), 'MCP tools + answer');
    assert.match(first.body.system, /Answer only from the tools/);
    assert.match(first.body.system, /Applications: api/);
    const toolResult = model.seen[1].body.messages.at(-1).content[0];
    assert.equal(toolResult.type, 'tool_result');
    assert.ok(String(toolResult.content).includes('GET /search'), 'the model got real data back');
  });

  await t.test('verification: invented ids and evidence dropped, sources and window are the real ones', () => {
    const a = evs.find((e) => e.type === 'answer')!.answer as Json;
    assert.deepEqual(a.links.map((l: Json) => [l.kind, l.ref]), [['operation', 'GET /search']], 'made-up execution and trace removed');
    assert.deepEqual(a.evidence.map((e: Json) => e.tool), ['list_operations'], 'evidence citing a tool that never ran is removed');
    assert.deepEqual(a.sources, [{ tool: 'list_operations', calls: 1 }, { tool: 'get_overview', calls: 1 }]);
    assert.equal(a.timeRange.minutes, 10080, 'widest window actually read');
    assert.equal(a.confidence, 'medium', 'lowered from high because parts failed verification');
    assert.ok(a.checks.some((c: string) => /Removed 2 link/.test(c)));
    assert.deepEqual(a.followUps, ['Which query is slow in GET /search?']);
  });

  await t.test('history is passed as alternating turns', async () => {
    model.seen.length = 0;
    await req('POST', '/api/ai/ask', { question: 'And yesterday?', history: [{ role: 'user', text: 'Which endpoint wastes the most time?' }, { role: 'assistant', text: 'GET /search' }] });
    assert.deepEqual(model.seen[0].body.messages.map((m: Json) => m.role), ['user', 'assistant', 'user']);
  });

  model.srv.close();
  await srv.app.close();
});

test('an answer that read no data is low confidence; tools run in the asking project only', async () => {
  const { srv, req } = await harness();
  srv.ingest(traffic('api', '/default-only', 5));
  const acme = (await req('POST', '/api/projects', { name: 'Acme' })).json();
  await srv.app.inject({ method: 'POST', url: '/v1/ingest', headers: { 'x-obzerver-key': acme.ingestKey }, payload: traffic('shop', '/acme-only', 5) as never });
  let mode: 'nodata' | 'scoped' = 'nodata';
  const model = fakeModel((_b, n) => {
    if (mode === 'nodata') return { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'answer', input: { summary: 'Everything is fine.', evidence: [], links: [], confidence: 'high', confidenceReason: 'Trust me.' } }] };
    return n % 2 === 1
      ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x', name: 'list_operations', input: {} }] }
      : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'y', name: 'answer', input: { summary: 'ok', evidence: [], links: [], confidence: 'medium', confidenceReason: 'r' } }] };
  });
  const base = await model.listen();
  await req('PUT', '/api/settings/ai', { provider: 'anthropic', apiKey: 'sk-ant-xxxxxxxxxxxxxxxxxxxx', baseUrl: base });
  const a = events((await req('POST', '/api/ai/ask', { question: 'Any problems?' })).body).find((e) => e.type === 'answer')!.answer as Json;
  assert.deepEqual([a.confidence, a.confidenceReason, a.sources.length], ['low', 'No telemetry was read for this answer.', 0]);
  mode = 'scoped'; model.seen.length = 0;
  await req('POST', '/api/ai/ask', { question: 'Routes?' }, acme.slug);
  const result = String(model.seen[1].body.messages.at(-1).content[0].content);
  assert.ok(result.includes('/acme-only') && !result.includes('/default-only'), 'tools read the Acme project only');
  assert.match(model.seen[0].body.system, /Project: Acme/);
  model.srv.close();
  await srv.app.close();
});

test('OpenAI-compatible: function calls, tool messages, and a prose reply nudged into a structured answer', async () => {
  const { srv, req } = await harness();
  srv.ingest(traffic('api', '/pay', 20, { fail: true }));
  const model = fakeModel((body, n) => {
    if (n === 1) return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_operations', arguments: '{"sort":"failureRate","minutes":60}' } }] } }] };
    if (n === 2) return { choices: [{ message: { role: 'assistant', content: 'GET /pay fails every time.' } }] };
    // After the nudge: a structured answer.
    const tool = body.messages.find((m: Json) => m.role === 'tool');
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'answer', arguments: JSON.stringify({
      summary: tool && String(tool.content).includes('GET /pay') ? 'GET /pay fails 100% of the time.' : 'no data',
      evidence: [{ claim: 'failure rate', value: '100%', tool: 'list_operations' }], links: [{ kind: 'operation', ref: 'GET /pay', service: 'api', label: 'GET /pay' }],
      confidence: 'high', confidenceReason: '20 of 20 requests failed.',
    }) } }] } }] };
  });
  const base = await model.listen();
  assert.equal((await req('PUT', '/api/settings/ai', { provider: 'openai', model: '' , baseUrl: base })).status, 400, 'OpenAI-compatible needs a model name');
  assert.equal((await req('PUT', '/api/settings/ai', { provider: 'openai', model: 'llama3.1', baseUrl: base })).status, 200, 'a local server needs no key');
  const evs = events((await req('POST', '/api/ai/ask', { question: 'What is failing?' })).body);
  const a = evs.find((e) => e.type === 'answer')!.answer as Json;
  assert.deepEqual([a.summary, a.confidence, a.links.length], ['GET /pay fails 100% of the time.', 'high', 1]);
  assert.equal(model.seen[0].url, '/chat/completions');
  assert.equal(model.seen[0].body.tools[0].type, 'function');
  assert.ok(model.seen[1].body.messages.some((m: Json) => m.role === 'tool' && m.tool_call_id === 'c1'), 'tool result sent as a tool message');
  assert.ok(model.seen[2].body.messages.some((m: Json) => m.role === 'user' && /call the `answer` tool/.test(m.content)), 'nudged once');
  model.srv.close();
  await srv.app.close();
});

test('streams over a real HTTP connection (not just in-process inject)', async () => {
  const model = fakeModel((_b, n) => n === 1
    ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r1', name: 'list_services', input: {} }] }
    : { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r2', name: 'answer', input: { summary: 'Two apps.', evidence: [], links: [], confidence: 'medium', confidenceReason: 'listed' } }] });
  const base = await model.listen();
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0, host: '127.0.0.1' });
  await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'anthropic', apiKey: 'sk-ant-xxxxxxxxxxxxxxxxxxxx', baseUrl: base } });
  await srv.listen();
  try {
    const port = (srv.app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/ai/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'Which apps?' }) });
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const evs = events(await res.text());
    assert.deepEqual(evs.map((e) => e.type), ['step', 'step_done', 'answer', 'usage', 'done'], 'a POST body being read must not cancel the question');
  } finally { await srv.app.close(); model.srv.close(); }
});

test('environment configuration is read-only and errors from the provider surface', async () => {
  const model = fakeModel(() => ({ type: 'error', error: { message: 'invalid x-api-key' } }));
  const base = await model.listen();
  const bad = http.createServer((_q, s) => { s.writeHead(401, { 'content-type': 'application/json' }); s.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })); });
  await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { OBZERVER_AI_PROVIDER: 'anthropic', OBZERVER_AI_API_KEY: 'sk-env-key-0000000000', OBZERVER_AI_BASE_URL: `http://127.0.0.1:${(bad.address() as AddressInfo).port}` });
  try {
    const { srv, req } = await harness();
    const s = (await req('GET', '/api/settings/ai')).json();
    assert.deepEqual([s.source, s.model], ['env', 'claude-sonnet-5-5']);
    assert.equal((await req('PUT', '/api/settings/ai', { provider: 'openai', model: 'x', baseUrl: base })).status, 409);
    const t = await req('POST', '/api/settings/ai/test', {});
    assert.equal(t.status, 400);
    assert.match(t.json().error, /401.*invalid x-api-key/);
    const evs = events((await req('POST', '/api/ai/ask', { question: 'hi' })).body);
    assert.equal(evs[0].type, 'error');
    assert.equal(evs.at(-1)!.type, 'done');
    await srv.app.close();
  } finally {
    for (const k of ['OBZERVER_AI_PROVIDER', 'OBZERVER_AI_API_KEY', 'OBZERVER_AI_BASE_URL']) delete process.env[k];
    bad.close(); model.srv.close();
  }
});
