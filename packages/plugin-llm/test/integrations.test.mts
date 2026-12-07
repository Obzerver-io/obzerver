// 0.25.1: the integrations @obzerver/plugin-llm sets up on its own, each run for real against a stand-in for the
// provider: AWS Bedrock (Converse, ConverseStream, InvokeModel and InvokeModelWithResponseStream, over the AWS SDK's
// binary event stream), the OpenAI Agents SDK, LangChain.js (imported as ESM, served from the CommonJS copy that is
// patched) and Mastra (with obzerverExporter()).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace, WireSpan, WireLlmCall } from '../../sdk/dist/protocol.js';
import type { Obzerver } from '../../sdk/dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
const llm: WireLlmCall[] = [];
let collector: http.Server, provider: http.Server, base = '';
let obzerver: Obzerver;
type Any = Record<string, any>;

// ------------------------------------------------------------------ the stand-in provider

const { EventStreamCodec } = require('@smithy/core/event-streams') as { EventStreamCodec: new (to: (b: Uint8Array) => string, from: (s: string) => Uint8Array) => { encode(m: Any): Uint8Array } };
const codec = new EventStreamCodec((b) => Buffer.from(b).toString('utf8'), (s) => new Uint8Array(Buffer.from(s, 'utf8')));
const awsEvent = (type: string, body: object) => codec.encode({ headers: { ':event-type': { type: 'string', value: type }, ':message-type': { type: 'string', value: 'event' }, ':content-type': { type: 'string', value: 'application/json' } }, body: new Uint8Array(Buffer.from(JSON.stringify(body))) });
const json = (res: http.ServerResponse, body: object) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const sendEvents = (res: http.ServerResponse, events: Uint8Array[]) => {
  res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
  let i = 0;
  const next = () => { if (i >= events.length) return res.end(); res.write(events[i++]); setTimeout(next, 5); };
  setTimeout(next, 20);
};

/** Chat completions: call the first tool once, then answer. */
function chat(b: Any, res: http.ServerResponse) {
  const hasToolResult = (b.messages ?? []).some((m: Any) => m.role === 'tool');
  const tool = !hasToolResult && b.tools?.[0]?.function?.name;
  const message = tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: tool, arguments: JSON.stringify({ orderId: 'A-1042' }) } }] }
    : { role: 'assistant', content: 'Your order A-1042 ships Tuesday.' };
  json(res, { id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: b.model, choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 } });
}

/** The Responses API (the AI SDK's default for OpenAI models): the same, in its shape. */
function responses(b: Any, res: http.ServerResponse) {
  const input: Any[] = Array.isArray(b.input) ? b.input : [];
  const hasToolResult = input.some((m) => m.type === 'function_call_output');
  const tool = !hasToolResult && b.tools?.[0]?.name;
  const output = tool ? [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool, arguments: JSON.stringify({ orderId: 'A-1042' }), status: 'completed' }]
    : [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Your order A-1042 ships Tuesday.', annotations: [] }] }];
  json(res, { id: 'resp_1', object: 'response', created_at: 1, status: 'completed', model: b.model, output, usage: { input_tokens: 150, output_tokens: 20, total_tokens: 170, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
}

function bedrock(path: string, b: Any, res: http.ServerResponse) {
  const model = decodeURIComponent(path.split('/')[2]);
  if (path.endsWith('/converse')) {
    return json(res, { output: { message: { role: 'assistant', content: [{ text: 'Converse says hi.' }] } }, stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 6, totalTokens: 46, cacheReadInputTokens: 10 }, metrics: { latencyMs: 80 } });
  }
  if (path.endsWith('/converse-stream')) {
    return sendEvents(res, [
      awsEvent('messageStart', { role: 'assistant' }),
      awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Streamed ' } }),
      awsEvent('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'reply.' } }),
      awsEvent('contentBlockStop', { contentBlockIndex: 0 }),
      awsEvent('messageStop', { stopReason: 'end_turn' }),
      awsEvent('metadata', { usage: { inputTokens: 33, outputTokens: 4, totalTokens: 37 }, metrics: { latencyMs: 60 } }),
    ]);
  }
  if (path.endsWith('/invoke')) {
    if (/anthropic/.test(model)) return json(res, { id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'Claude on Bedrock.' }], stop_reason: 'end_turn', usage: { input_tokens: 25, output_tokens: 5 } });
    return json(res, { generation: 'Llama on Bedrock.', prompt_token_count: 21, generation_token_count: 4, stop_reason: 'stop' });
  }
  if (path.endsWith('/invoke-with-response-stream')) {
    const chunk = (o: object) => awsEvent('chunk', { bytes: Buffer.from(JSON.stringify(o)).toString('base64') });
    return sendEvents(res, [
      chunk({ type: 'message_start', message: { id: 'msg_2', model, usage: { input_tokens: 27, output_tokens: 1 } } }),
      chunk({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      chunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Streamed Claude.' } }),
      chunk({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
      chunk({ type: 'message_stop', 'amazon-bedrock-invocationMetrics': { inputTokenCount: 27, outputTokenCount: 7, invocationLatency: 90, firstByteLatency: 30 } }),
    ]);
  }
  res.writeHead(404); res.end('{}');
}

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { const p = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload; traces.push(...(p.traces || [])); llm.push(...(p.llm || [])); res.end('{"ok":true}'); });
  });
  provider = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const b = raw ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : {};
      const path = req.url!.split('?')[0];
      if (path.startsWith('/model/')) return bedrock(path, b, res);
      if (path.endsWith('/chat/completions')) return chat(b, res);
      if (path.endsWith('/responses')) return responses(b, res);
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  await new Promise<void>((r) => provider.listen(0, () => r()));
  base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  obzerver = (require('@obzerver/node') as { default: Obzerver }).default;
  obzerver.init({ appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'ai-svc', flushInterval: 60000, runtimeMetricsInterval: 60000, tracesSampleRate: 1 });
});
after(async () => { await obzerver.agent?.shutdown(); collector.close(); provider.close(); });

const settle = async () => { await new Promise((r) => setTimeout(r, 200)); await obzerver.flush(); };
const spansOf = (job: string): WireSpan[] => traces.filter((t) => t.name === job).flatMap((t) => t.spans || []);
const tree = (job: string) => {
  const spans = spansOf(job);
  const byId = new Map(spans.map((s) => [s.id, s]));
  return spans.filter((s) => s.kind !== 'job' && s.kind !== 'request').map((s) => `${byId.get(s.parentId!)?.kind === 'job' ? '' : `${byId.get(s.parentId!)?.name} > `}${s.name}`);
};

test('AWS Bedrock: Converse, ConverseStream, InvokeModel (Claude and Llama) and its stream, each a call with tokens and its reply', async () => {
  const { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand, InvokeModelCommand, InvokeModelWithResponseStreamCommand } = await import('@aws-sdk/client-bedrock-runtime');
  const { NodeHttpHandler } = await import('@smithy/node-http-handler');
  // HTTP/1.1 to the stand-in (the real endpoint speaks HTTP/2 over TLS).
  const client = new BedrockRuntimeClient({ region: 'us-east-1', endpoint: base, credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' }, requestHandler: new NodeHttpHandler() });
  const claude = 'us.anthropic.claude-sonnet-5-5-20261001-v1:0';
  await obzerver.job('bedrock-job', async () => {
    const a = await client.send(new ConverseCommand({ modelId: claude, system: [{ text: 'Be brief.' }], messages: [{ role: 'user', content: [{ text: 'Hi, I am dana@example.com' }] }], inferenceConfig: { maxTokens: 200, temperature: 0.2 } }));
    assert.equal(a.output?.message?.content?.[0]?.text, 'Converse says hi.', 'the app gets the reply as usual');
    const s = await client.send(new ConverseStreamCommand({ modelId: claude, messages: [{ role: 'user', content: [{ text: 'Stream it' }] }] }));
    let text = '';
    for await (const ev of s.stream!) text += ev.contentBlockDelta?.delta?.text ?? '';
    assert.equal(text, 'Streamed reply.', 'the app reads the whole stream');
    const inv = await client.send(new InvokeModelCommand({ modelId: claude, contentType: 'application/json', body: JSON.stringify({ anthropic_version: 'bedrock-2023-05-31', max_tokens: 100, messages: [{ role: 'user', content: 'Invoke' }] }) }));
    assert.equal(JSON.parse(new TextDecoder().decode(inv.body)).content[0].text, 'Claude on Bedrock.');
    await client.send(new InvokeModelCommand({ modelId: 'meta.llama4-maverick-17b-instruct-v1:0', body: JSON.stringify({ prompt: 'Hello llama', max_gen_len: 50 }) }));
    const st = await client.send(new InvokeModelWithResponseStreamCommand({ modelId: claude, body: JSON.stringify({ anthropic_version: 'bedrock-2023-05-31', max_tokens: 100, messages: [{ role: 'user', content: 'Stream invoke' }] }) }));
    for await (const _ of st.body!) { /* read it all */ }
  })();
  await settle();
  const calls = llm.filter((x) => x.operation === 'bedrock-job');
  assert.deepEqual(calls.map((x) => [x.provider, x.model, x.stream, x.inputTokens, x.outputTokens]), [
    ['bedrock', claude, false, 50, 6],
    ['bedrock', claude, true, 33, 4],
    ['bedrock', claude, false, 25, 5],
    ['bedrock', 'meta.llama4-maverick-17b-instruct-v1:0', false, 21, 4],
    ['bedrock', claude, true, 27, 7],
  ], 'input counts cache reads in, as for the other providers');
  assert.equal(calls[0].cacheReadTokens, 10);
  const spans = spansOf('bedrock-job').filter((s) => s.kind === 'llm');
  assert.equal(spans.length, 5);
  assert.equal(spans[0].attrs!.output && (spans[0].attrs!.output as Any).content, 'Converse says hi.');
  assert.match(JSON.stringify(spans[0].attrs!.messages), /\[EMAIL:[0-9a-f]{8}\]/, 'scrubbed like any other prompt (0.25.4: as a pseudonym)');
  assert.deepEqual(spans[0].attrs!.settings, { maxTokens: 200, temperature: 0.2 });
  assert.equal((spans[1].attrs!.output as Any).content, 'Streamed reply.');
  assert.ok((spans[1].attrs!.ttftMs as number) >= 0, 'time to first token on streams');
  assert.equal((spans[4].attrs!.output as Any).content, 'Streamed Claude.');
});

test('OpenAI Agents SDK: the agent run and its tool as spans, the model calls under the agent', async () => {
  const OpenAI = (await import('openai')).default;
  const { Agent, run, tool, setDefaultOpenAIClient, setOpenAIAPI, setTracingExportApiKey } = await import('@openai/agents');
  const { z } = await import('zod');
  setDefaultOpenAIClient(new OpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` }) as never);
  setOpenAIAPI('chat_completions');
  setTracingExportApiKey('sk-test');
  const lookup = tool({ name: 'lookup_order', description: 'Find an order', parameters: z.object({ orderId: z.string() }), execute: async ({ orderId }) => `Order ${orderId}: in transit` });
  const agent = new Agent({ name: 'Support', instructions: 'Help with orders.', model: 'gpt-5-mini', tools: [lookup] });
  await obzerver.job('agents-job', async () => {
    const r = await run(agent, 'Where is order A-1042?');
    assert.equal(r.finalOutput, 'Your order A-1042 ships Tuesday.');
  })();
  await settle();
  assert.deepEqual(tree('agents-job'), ['agent Support', 'agent Support > chat gpt-5-mini', 'agent Support > tool lookup_order', 'agent Support > chat gpt-5-mini']);
  const t = spansOf('agents-job').find((s) => s.name === 'tool lookup_order')!;
  assert.equal(t.kind, 'tool');
  assert.match(String(t.attrs!.output), /in transit/);
  assert.equal(spansOf('agents-job').find((s) => s.name === 'agent Support')!.kind, 'agent');
});

test('LangChain.js, imported as ESM: a chain and a tool as spans, the model call under the chain', async () => {
  const { ChatOpenAI } = await import('@langchain/openai');
  const { tool } = await import('@langchain/core/tools');
  const { RunnableLambda } = await import('@langchain/core/runnables');
  const { z } = await import('zod');
  // The ESM import was served from the CommonJS copy, the one that was patched.
  const esm = (await import('@langchain/core/callbacks/manager')).CallbackManager as Any;
  assert.equal(esm, require('@langchain/core/callbacks/manager').CallbackManager, 'one copy for import and require');
  assert.ok(esm._configureSync.__obzerver);
  const model = new ChatOpenAI({ model: 'gpt-5-mini', apiKey: 'sk-test', configuration: { baseURL: `${base}/v1` } });
  const lookup = tool(async ({ orderId }: { orderId: string }) => `Order ${orderId}: in transit`, { name: 'lookup_order', description: 'Find an order', schema: z.object({ orderId: z.string() }) });
  const chain = RunnableLambda.from(async (q: string) => (await model.invoke(q)).content).withConfig({ runName: 'support-chain' });
  await obzerver.job('langchain-job', async () => {
    assert.equal(await chain.invoke('Where is order A-1042?'), 'Your order A-1042 ships Tuesday.');
    await lookup.invoke({ orderId: 'A-1042' });
  })();
  await settle();
  assert.deepEqual(tree('langchain-job'), ['support-chain', 'support-chain > chat gpt-5-mini', 'tool lookup_order']);
  assert.match(String(spansOf('langchain-job').find((s) => s.name === 'tool lookup_order')!.attrs!.output), /in transit/);
});

test('Mastra with obzerverExporter(): the agent run and its tool as spans, the model calls under the agent', async () => {
  const { Mastra } = await import('@mastra/core');
  const { Agent } = await import('@mastra/core/agent');
  const { createTool } = await import('@mastra/core/tools');
  const { Observability } = await import('@mastra/observability');
  const { createOpenAI } = await import('@ai-sdk/openai');
  const { obzerverExporter } = require('../dist/index.js') as { obzerverExporter: () => unknown };
  const { z } = await import('zod');
  const openai = createOpenAI({ apiKey: 'sk-test', baseURL: `${base}/v1` });
  const lookup = createTool({ id: 'lookup_order', description: 'Find an order', inputSchema: z.object({ orderId: z.string() }), execute: async (input: Any) => `Order ${(input.context ?? input).orderId}: in transit` });
  const support = new Agent({ id: 'support', name: 'Support', instructions: 'Help with orders.', model: openai('gpt-5-mini'), tools: { lookup_order: lookup } });
  const mastra = new Mastra({ agents: { support }, observability: new Observability({ configs: { obzerver: { serviceName: 'ai-svc', exporters: [obzerverExporter() as never] } } }) as never, logger: false });
  await obzerver.job('mastra-job', async () => {
    const r = await mastra.getAgent('support').generate('Where is order A-1042?');
    assert.equal(r.text, 'Your order A-1042 ships Tuesday.');
  })();
  await settle();
  const names = tree('mastra-job');
  assert.equal(names[0], 'agent Support');
  assert.ok(names.includes('agent Support > tool lookup_order'), names.join(' | '));
  assert.equal(names.filter((n) => n === 'agent Support > chat gpt-5-mini').length, 2, names.join(' | '));
});
