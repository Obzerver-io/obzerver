// @obzerver/plugin-llm (0.23.0; its own package since 0.24.0, the only copy since 0.25.0). LLM calls through the real SDKs: OpenAI (chat completions and responses), Anthropic, Google GenAI and the
// Vercel AI SDK, streaming and not, against a local stand-in for the providers' APIs that answers the way they do
// (JSON, or server-sent events). Each call becomes an llm span with the conversation, tokens and timing, and a usage
// record, inside a trace or not.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan, WireLlmCall, WireSecret } from '../../sdk/dist/protocol.js';
import type { Obzerver } from '../../sdk/dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
const llm: WireLlmCall[] = [];
const secrets: WireSecret[] = [];
let collector: http.Server, provider: http.Server, base = '';
let obzerver: Obzerver;
let stderr = '';
const seen: Array<{ path: string; body: any }> = [];

const sse = (res: http.ServerResponse, events: Array<object | string>, named = false) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let i = 0;
  const next = () => {
    if (i >= events.length) return res.end();
    const e = events[i++];
    res.write(typeof e === 'string' ? `data: ${e}\n\n` : named ? `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n` : `data: ${JSON.stringify(e)}\n\n`);
    setTimeout(next, 5);
  };
  setTimeout(next, 30);
};
const json = (res: http.ServerResponse, status: number, body: object) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

/** The providers' APIs, answering like them. */
function answer(path: string, b: any, res: http.ServerResponse): void {
  if (path.endsWith('/chat/completions')) {
    if (b.model === 'rate-limited') return json(res, 429, { error: { message: 'Rate limit reached for requests', type: 'requests' } });
    if (b.stream) {
      const usage = b.stream_options?.include_usage;
      return sse(res, [
        { id: 'c1', model: `${b.model}-2026-01-01`, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
        { id: 'c1', model: `${b.model}-2026-01-01`, choices: [{ index: 0, delta: { content: 'Hello' } }] },
        { id: 'c1', model: `${b.model}-2026-01-01`, choices: [{ index: 0, delta: { content: ' world' } }] },
        { id: 'c1', model: `${b.model}-2026-01-01`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ...(usage ? [{ id: 'c1', model: `${b.model}-2026-01-01`, choices: [], usage: { prompt_tokens: 21, completion_tokens: 2, total_tokens: 23 } }] : []),
        '[DONE]',
      ]);
    }
    const tool = b.tools?.length && !b.messages.some((m: any) => m.role === 'tool');
    return json(res, 200, {
      id: 'c2', object: 'chat.completion', created: 1, model: `${b.model}-2026-01-01`, service_tier: 'flex',
      choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop', message: tool
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_order', arguments: '{"id":"A-100"}' } }] }
        : { role: 'assistant', content: 'Your order A-100 shipped yesterday.' } }],
      usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138, prompt_tokens_details: { cached_tokens: 64 }, completion_tokens_details: { reasoning_tokens: 0 } },
    });
  }
  if (path.endsWith('/responses')) {
    const resp = { id: 'r1', object: 'response', model: b.model, status: 'completed', output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Bonjour', annotations: [] }] }],
      usage: { input_tokens: 30, output_tokens: 3, total_tokens: 33, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
    if (b.stream) return sse(res, [
      { type: 'response.created', sequence_number: 0, response: { ...resp, status: 'in_progress', output: [], usage: null } },
      { type: 'response.output_text.delta', sequence_number: 1, item_id: 'm1', output_index: 0, content_index: 0, delta: 'Bon' },
      { type: 'response.output_text.delta', sequence_number: 2, item_id: 'm1', output_index: 0, content_index: 0, delta: 'jour' },
      { type: 'response.completed', sequence_number: 3, response: resp },
    ], true);
    return json(res, 200, resp);
  }
  if (path.endsWith('/v1/messages')) {
    if (b.stream) return sse(res, [
      { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, usage: { input_tokens: 40, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me check.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"Haifa"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ], true);
    return json(res, 200, { id: 'msg_2', type: 'message', role: 'assistant', model: b.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: 'Shalom!' }], usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 2048, cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 }, service_tier: 'priority' } });
  }
  const g = /models\/([^:]+):(generateContent|streamGenerateContent)/.exec(path);
  if (g) {
    const chunk = (text: string, last: boolean) => ({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(last ? { finishReason: 'STOP' } : {}), index: 0 }],
      ...(last ? { usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 5, thoughtsTokenCount: 7, totalTokenCount: 21 } } : {}), modelVersion: g[1] });
    if (g[2] === 'streamGenerateContent') return sse(res, [chunk('Hi ', false), chunk('there', true)]);
    return json(res, 200, chunk('Hi there', true));
  }
  json(res, 404, { error: { message: 'no such route' } });
}

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const p = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      traces.push(...(p.traces || [])); llm.push(...(p.llm || [])); secrets.push(...(p.secrets || []));
      res.end('{"ok":true}');
    });
  });
  provider = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; seen.push({ path: req.url!, body }); answer(req.url!.split('?')[0], body, res); });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  await new Promise<void>((r) => provider.listen(0, () => r()));
  base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  obzerver = (require('@obzerver/node') as { default: Obzerver }).default;
  // The plugin isn't passed in: @obzerver/node finds @obzerver/plugin-llm in node_modules on its own, as in an app.
  const err = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => { stderr += String(chunk); return (err as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
  obzerver.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'llm-svc', flushInterval: 60000, runtimeMetricsInterval: 60000, tracesSampleRate: 1 });
});
after(async () => { await obzerver.agent?.shutdown(); collector.close(); provider.close(); });

const spansOf = (job: string): WireSpan[] => traces.filter((t) => t.name === job).flatMap((t) => t.spans || []).filter((s) => s.kind === 'llm');
const settle = async () => { await new Promise((r) => setTimeout(r, 150)); await obzerver.flush(); };

test('OpenAI: chat with a tool call, then the tool result; tokens, cached tokens, the conversation', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  const tools = [{ type: 'function' as const, function: { name: 'get_order', description: 'Look up an order', parameters: { type: 'object', properties: { id: { type: 'string' } } } } }];
  let final = '';
  await obzerver.job('support-agent', async () => {
    const messages: any[] = [{ role: 'system', content: 'You are a support agent.' }, { role: 'user', content: 'Where is order A-100? My card is 4111 1111 1111 1111 and key sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefghij' }];
    const first = await client.chat.completions.create({ model: 'gpt-4.1-mini', messages, tools, temperature: 0.2, max_tokens: 300 });
    messages.push(first.choices[0].message, { role: 'tool', tool_call_id: 'call_1', content: '{"status":"shipped"}' });
    const second = await client.chat.completions.create({ model: 'gpt-4.1-mini', messages, tools });
    final = second.choices[0].message.content!;
  })();
  await settle();
  assert.equal(final, 'Your order A-100 shipped yesterday.', 'the app got the answer, untouched');
  const [a, b] = spansOf('support-agent');
  assert.equal(a.name, 'chat gpt-4.1-mini');
  assert.deepEqual([a.attrs!.provider, a.attrs!.api, a.attrs!.model, a.attrs!.responseModel], ['openai-compatible', 'chat', 'gpt-4.1-mini', 'gpt-4.1-mini-2026-01-01']);
  assert.deepEqual([a.attrs!.inputTokens, a.attrs!.outputTokens, a.attrs!.cacheReadTokens, a.attrs!.finishReason, a.attrs!.toolCalls], [120, 18, 64, 'tool_calls', 1]);
  assert.deepEqual(a.attrs!.settings, { temperature: 0.2, maxTokens: 300 });
  assert.deepEqual(a.attrs!.tools, ['get_order']);
  const msgs = a.attrs!.messages as Array<{ role: string; content: string }>;
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user']);
  assert.doesNotMatch(msgs[1].content, /sk-proj-|4111/, 'secrets masked before sending');
  assert.deepEqual((a.attrs!.output as any).toolCalls, [{ name: 'get_order', args: '{"id":"A-100"}' }]);
  assert.deepEqual((b.attrs!.messages as any[]).map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal((b.attrs!.output as any).content, 'Your order A-100 shipped yesterday.');
  const u = llm.filter((x) => x.traceId === traces.find((t) => t.name === 'support-agent')!.traceId);
  assert.equal(u.length, 2, 'a usage record per call');
  assert.deepEqual([u[0].operation, u[0].spanId, u[0].inputTokens, u[0].estimated], ['support-agent', a.id, 120, false]);
});

test('OpenAI streaming: the app reads the stream as usual; text, time to first token, tokens (estimated without usage)', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  const got: string[] = [];
  await obzerver.job('stream-chat', async () => {
    const s = await client.chat.completions.create({ model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'Say hello' }] });
    for await (const c of s) got.push(c.choices[0]?.delta?.content ?? '');
    const s2 = await client.chat.completions.create({ model: 'gpt-4o-mini', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Again' }] });
    for await (const c of s2) void c;
  })();
  await settle();
  assert.equal(got.join(''), 'Hello world');
  const [a, b] = spansOf('stream-chat');
  assert.equal((a.attrs!.output as any).content, 'Hello world');
  assert.deepEqual([a.attrs!.stream, a.attrs!.finishReason, a.attrs!.estimated], [true, 'stop', true]);
  assert.ok((a.attrs!.ttftMs as number) >= 25 && (a.attrs!.ttftMs as number) < a.duration, `time to first token ${a.attrs!.ttftMs}`);
  assert.ok(a.duration >= 45, 'the span lasts until the stream ends');
  assert.deepEqual([b.attrs!.inputTokens, b.attrs!.outputTokens, b.attrs!.estimated], [21, 2, undefined], 'with include_usage: the real counts');
});

test('OpenAI responses API, plain and streamed', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  let streamed = '';
  await obzerver.job('responses', async () => {
    await client.responses.create({ model: 'gpt-5-mini', instructions: 'Translate to French', input: 'Hello', max_output_tokens: 50 });
    const s = await client.responses.create({ model: 'gpt-5-mini', input: 'Hello', stream: true });
    for await (const e of s) if (e.type === 'response.output_text.delta') streamed += e.delta;
  })();
  await settle();
  assert.equal(streamed, 'Bonjour');
  const [a, b] = spansOf('responses');
  assert.deepEqual([a.attrs!.api, a.attrs!.inputTokens, a.attrs!.outputTokens, (a.attrs!.output as any).content], ['responses', 30, 3, 'Bonjour']);
  assert.deepEqual((a.attrs!.messages as any[]).map((m) => [m.role, m.content]), [['system', 'Translate to French'], ['user', 'Hello']]);
  assert.deepEqual(a.attrs!.settings, { maxTokens: 50 });
  assert.deepEqual([b.attrs!.stream, b.attrs!.outputTokens, b.attrs!.estimated, (b.attrs!.output as any).content], [true, 3, undefined, 'Bonjour']);
  assert.ok(b.attrs!.ttftMs != null);
});

test('Anthropic: cache reads and writes counted into input; streamed text and a tool call', async () => {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: 'sk-ant-test', baseURL: base });
  await obzerver.job('claude', async () => {
    await client.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, system: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }] });
    const s = await client.messages.create({ model: 'claude-haiku-4-5', max_tokens: 100, stream: true, tools: [{ name: 'get_weather', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'Weather in Haifa?' }] });
    for await (const e of s) void e;
  })();
  await settle();
  const [a, b] = spansOf('claude');
  assert.deepEqual([a.attrs!.provider, a.attrs!.api, a.attrs!.inputTokens, a.attrs!.cacheReadTokens, a.attrs!.cacheWriteTokens, a.attrs!.outputTokens, a.attrs!.finishReason], ['anthropic', 'messages', 12 + 2048 + 100, 2048, 100, 4, 'end_turn']);
  assert.deepEqual((a.attrs!.messages as any[]).map((m) => [m.role, m.content]), [['system', 'Be brief.'], ['user', 'Hi']]);
  // 0.24.1: the tier it was served on, and the one-hour cache writes (priced apart from the five-minute ones).
  assert.deepEqual([a.attrs!.serviceTier, a.attrs!.cacheWrite1hTokens], ['priority', 60]);
  const rec = llm.find((x) => x.model === 'claude-sonnet-4-5')!;
  assert.deepEqual([rec.serviceTier, rec.cacheWrite1hTokens, rec.cacheWriteTokens], ['priority', 60, 100]);
  assert.equal(llm.find((x) => x.model === 'gpt-4.1-mini')?.serviceTier, 'flex', "OpenAI's service_tier too");
  assert.deepEqual([b.attrs!.stream, b.attrs!.inputTokens, b.attrs!.cacheReadTokens, b.attrs!.outputTokens, b.attrs!.finishReason, b.attrs!.toolCalls], [true, 1040, 1000, 25, 'tool_use', 1]);
  assert.deepEqual((b.attrs!.output as any).toolCalls, [{ name: 'get_weather', args: '{"city":"Haifa"}' }]);
  assert.equal((b.attrs!.output as any).content, 'Let me check.');
});

test('Google GenAI: generateContent and its stream; thinking tokens counted as output', async () => {
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: 'AIza-test', httpOptions: { baseUrl: base } });
  let text = '';
  await obzerver.job('gemini', async () => {
    await ai.models.generateContent({ model: 'gemini-2.5-flash', contents: 'Hi', config: { temperature: 0.5, systemInstruction: 'Be nice' } });
    const s = await ai.models.generateContentStream({ model: 'gemini-2.5-flash', contents: 'Hi' });
    for await (const c of s) text += c.text ?? '';
  })();
  await settle();
  assert.equal(text, 'Hi there');
  const [a, b] = spansOf('gemini');
  assert.deepEqual([a.attrs!.provider, a.attrs!.model, a.attrs!.inputTokens, a.attrs!.outputTokens, a.attrs!.reasoningTokens, a.attrs!.finishReason], ['google', 'gemini-2.5-flash', 9, 12, 7, 'STOP']);
  assert.equal((a.attrs!.messages as any[])[0].role, 'system');
  assert.deepEqual([b.attrs!.stream, (b.attrs!.output as any).content, b.attrs!.outputTokens], [true, 'Hi there', 12]);
  assert.ok(!seen.some((s) => /key=/.test(JSON.stringify(a.attrs))), 'the API key in the URL is not recorded');
});

test('Vercel AI SDK: generateText and streamText over its OpenAI provider', async () => {
  const { generateText, streamText } = await import('ai');
  const { createOpenAI } = await import('@ai-sdk/openai');
  const openai = createOpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  let streamed = '';
  await obzerver.job('ai-sdk', async () => {
    await generateText({ model: openai.chat('gpt-4o-mini'), prompt: 'Hello?' });
    const s = streamText({ model: openai.chat('gpt-4o-mini'), prompt: 'Stream it' });
    for await (const t of s.textStream) streamed += t;
  })();
  await settle();
  assert.equal(streamed, 'Hello world');
  const spans = spansOf('ai-sdk');
  assert.equal(spans.length, 2);
  assert.deepEqual(spans.map((s) => s.attrs!.model), ['gpt-4o-mini', 'gpt-4o-mini']);
  assert.equal(spans[1].attrs!.inputTokens, 21, 'the AI SDK asks for usage in streams: real counts');
});

test('outside a trace: no span, but the usage is recorded; errors and 429s too', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1`, maxRetries: 0 });
  const before = llm.length;
  await client.chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'background' }] });
  await assert.rejects(client.chat.completions.create({ model: 'rate-limited', messages: [{ role: 'user', content: 'x' }] }));
  await settle();
  const mine = llm.slice(before);
  assert.deepEqual(mine.map((x) => [x.traceId, x.spanId, x.model, x.status]), [[null, null, 'gpt-4o-mini', 200], [null, null, 'rate-limited', 429]]);
  assert.match(mine[1].error!, /^HTTP 429: Rate limit reached/);
});

test('0.23.2: each call says whose it was (user, tenant); a secret in a prompt or a response is reported as a leak, masked', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  await obzerver.job('tenant-agent', async () => {
    obzerver.setUser('u-42');
    obzerver.setTenant('acme');
    await client.chat.completions.create({ model: 'gpt-4.1-mini', messages: [{ role: 'user', content: 'Deploy with password=hunter2-secret-pass and token ghp_' + 'A'.repeat(36) }] });
  })();
  await settle();
  const r = llm.find((x) => x.operation === 'tenant-agent')!;
  assert.deepEqual([r.userId, r.tenantId], ['u-42', 'acme']);
  const leaks = secrets.filter((x) => x.source === 'llm-prompt' && x.operation === 'tenant-agent');
  assert.deepEqual(leaks.map((x) => x.rule).sort(), ['github_token', 'password'].sort());
  assert.equal(leaks[0].logger, 'gpt-4.1-mini', 'the model it was sent to');
  for (const l of leaks) { assert.doesNotMatch(l.sample, /hunter2|ghp_A/); assert.match(l.sample, /\[REDACTED\]/); }
  assert.ok(secrets.some((x) => x.source === 'llm-prompt' && x.operation === 'support-agent' && x.rule === 'card'), 'the first test\'s card number was reported too');
});

test('0.25.1: personal data and secrets are scrubbed out of prompts, tool arguments and tool results before they leave the app', async () => {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  const raw = ['dana.levi@example.co.il', '+972 54-123-4567', 'IL62 0108 0000 0009 9999 999', '4111 1111 1111 1111', '123-45-6789', '10.20.30.40', 'hunter2-secret-pass'];
  await obzerver.job('pii-agent', async () => {
    await client.chat.completions.create({ model: 'gpt-4.1-mini', messages: [
      { role: 'user', content: `Refund ${raw[0]}, phone ${raw[1]}, IBAN ${raw[2]}, card ${raw[3]}. Logged in from ${raw[5]} with password=${raw[6]}` },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup_customer', arguments: JSON.stringify({ email: raw[0], ssn: raw[4] }) } }] },
      { role: 'tool', tool_call_id: 'c1', content: `Found: ${raw[0]}, ${raw[1]}` },
    ] });
  })();
  await settle();
  const s = spansOf('pii-agent')[0];
  const sent = JSON.stringify(traces.filter((t) => t.name === 'pii-agent'));
  for (const v of raw) assert.ok(!sent.includes(v) && !sent.includes(JSON.stringify(v).slice(1, -1)), `${v} never leaves the app`);
  const text = JSON.stringify(s.attrs!.messages);
  // 0.25.4: emails, phones and IPs are pseudonyms ([EMAIL:7f3a9c21]); the rest plain markers.
  for (const m of [/\[EMAIL:[0-9a-f]{8}\]/, /\[PHONE:[0-9a-f]{8}\]/, /\[IP:[0-9a-f]{8}\]/, /\[IBAN\]/, /\[CARD\]/, /\[SSN\]/, /\[REDACTED\]/]) assert.match(text, m);
  assert.match(text, /Refund \[EMAIL:[0-9a-f]{8}\], phone \[PHONE:[0-9a-f]{8}\]/, 'the rest of the text is kept');
  const tool = (s.attrs!.messages as Array<{ role: string; toolCalls?: Array<{ name: string; args: string }> }>).find((m) => m.toolCalls)!.toolCalls![0];
  assert.equal(tool.name, 'lookup_customer');
  const args = JSON.parse(tool.args);
  assert.match(args.email, /^\[EMAIL:[0-9a-f]{8}\]$/);
  assert.equal(args.ssn, '[SSN]', 'tool arguments too');
  assert.ok(text.split(args.email).length > 2, 'the same email is the same token in the prompt, the tool call and its result');
  const counts = Object.fromEntries((s.attrs!.scrubbed as Array<{ kind: string; count: number }>).map((x) => [x.kind, x.count]));
  assert.deepEqual(counts, { email: 3, phone: 2, iban: 1, card: 1, ssn: 1, ip: 1, secret: 1 }, 'how many of each kind, never the values');
});

test('0.25.0: recorded by @obzerver/plugin-llm, found on its own; no install hint', () => {
  const plugins = (obzerver.agent as unknown as { plugins: string[] }).plugins;
  assert.ok(plugins.some((p) => p.startsWith('llm@')), `the plugin was found and loaded: ${plugins}`);
  assert.doesNotMatch(stderr, /npm i @obzerver\/plugin-llm/, 'no hint with the plugin installed');
});
