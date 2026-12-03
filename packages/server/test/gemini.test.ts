// Ask Obzeri through Google Gemini, and the provider model lists: the generateContent request shape, tool calls round-tripped as
// functionCall / functionResponse parts, thought signatures sent back, and tokens from usageMetadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;
const events = (body: string): Json[] => body.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)) as Json);

test('Gemini: tools, thought signatures and usage', async () => {
  const seen: { url: string; key: string; body: Json }[] = [];
  const fake = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }).on('end', () => {
      seen.push({ url: req.url!, key: String(req.headers['x-goog-api-key']), body: JSON.parse(raw) });
      const n = seen.length;
      const part = n === 1
        ? { functionCall: { name: 'list_services', args: {} }, thoughtSignature: 'sig-1' }
        : { functionCall: { name: 'answer', args: { summary: 'Two apps', evidence: [], links: [], confidence: 'medium', confidenceReason: 'r' } } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'thinking', thought: true }, part] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, thoughtsTokenCount: 20 },
      }));
    });
  });
  const base = await new Promise<string>((r) => fake.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(fake.address() as AddressInfo).port}`)));
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });

  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'gemini', apiKey: '' } })).statusCode, 400, 'Gemini needs a key');
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'mistral', apiKey: 'x' } })).statusCode, 400);
  assert.equal((await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'gemini', apiKey: 'AIzaxxxxxxxxxxxxxxxxxxxx', baseUrl: base } })).statusCode, 200);
  const cfg = (await srv.app.inject({ url: '/api/settings/ai' })).json() as Json;
  assert.equal(cfg.provider, 'gemini');
  assert.equal(cfg.model, 'gemini-3.8-flash', 'default model');

  const r = await srv.app.inject({ method: 'POST', url: '/api/ai/ask', payload: { question: 'Which apps?' } });
  assert.equal(r.statusCode, 200);
  const ev = events(r.body);
  assert.equal(ev.find((e) => e.type === 'answer')?.answer?.summary ?? ev.find((e) => e.type === 'answer')?.summary, 'Two apps');
  assert.deepEqual(ev.find((e) => e.type === 'usage')!.tokens, { input: 2000, output: 140 });

  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, '/models/gemini-3.8-flash:generateContent');
  assert.equal(seen[0].key, 'AIzaxxxxxxxxxxxxxxxxxxxx');
  const b0 = seen[0].body;
  assert.ok(b0.systemInstruction.parts[0].text.length > 0);
  const decls = b0.tools[0].functionDeclarations as Json[];
  assert.ok(decls.some((d) => d.name === 'answer') && decls.every((d) => d.parametersJsonSchema));
  assert.equal(b0.contents[0].role, 'user');

  const c1 = seen[1].body.contents as Json[];
  const model = c1.find((c) => c.role === 'model')!;
  assert.deepEqual(model.parts, [{ functionCall: { name: 'list_services', args: {} }, thoughtSignature: 'sig-1' }], 'thought text dropped, signature kept');
  const reply = c1[c1.indexOf(model) + 1];
  assert.equal(reply.role, 'user');
  assert.equal(reply.parts[0].functionResponse.name, 'list_services');
  assert.ok('result' in reply.parts[0].functionResponse.response);

  fake.close(); await srv.app.close();
});

test('model lists: each provider asked for what the key can use, default first, non-chat models left out', async () => {
  const hits: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const fake = http.createServer((req, res) => {
    hits.push({ url: req.url!, headers: req.headers });
    res.writeHead(req.url!.includes('bad') ? 401 : 200, { 'content-type': 'application/json' });
    if (req.url!.includes('bad')) return res.end(JSON.stringify({ error: { message: 'API key not valid' } }));
    if (req.url!.startsWith('/g/models')) return res.end(JSON.stringify({ models: [
      { name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
    ] }));
    if (req.url!.startsWith('/a/v1/models')) return res.end(JSON.stringify({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }, { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }] }));
    if (req.url!.startsWith('/o/models')) return res.end(JSON.stringify({ data: [{ id: 'llama3.1' }, { id: 'nomic-embed-text' }, { id: 'qwen3' }] }));
    res.end('{}');
  });
  const base = await new Promise<string>((r) => fake.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(fake.address() as AddressInfo).port}`)));
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  const list = async (payload: Json) => { const r = await srv.app.inject({ method: 'POST', url: '/api/settings/ai/models', payload }); return { status: r.statusCode, json: r.json() as Json }; };

  let r = await list({ provider: 'gemini', apiKey: 'AIzaKEY', baseUrl: `${base}/g` });
  assert.deepEqual(r.json.models.map((m: Json) => m.id), ['gemini-3.8-flash', 'gemini-4-argon']);
  assert.equal(r.json.models[1].name, 'Gemini 4 Argon');
  assert.equal(hits.at(-1)!.headers['x-goog-api-key'], 'AIzaKEY');

  r = await list({ provider: 'anthropic', apiKey: 'sk-ant-KEY', baseUrl: `${base}/a` });
  assert.deepEqual(r.json.models.map((m: Json) => m.id), ['claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.equal(hits.at(-1)!.headers['x-api-key'], 'sk-ant-KEY');

  r = await list({ provider: 'openai', baseUrl: `${base}/o` });
  assert.deepEqual(r.json.models.map((m: Json) => m.id), ['llama3.1', 'qwen3'], 'a local server: no key, no model needed');
  assert.equal(hits.at(-1)!.headers.authorization, undefined);

  // A saved key comes back masked; listing with the mask uses the stored key.
  await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: { provider: 'gemini', apiKey: 'AIzaSTOREDxxxxxxxxxxxxxx', baseUrl: `${base}/g` } });
  const masked = ((await srv.app.inject({ url: '/api/settings/ai' })).json() as Json).apiKey;
  r = await list({ provider: 'gemini', apiKey: masked, baseUrl: `${base}/g` });
  assert.equal(r.status, 200);
  assert.equal(hits.at(-1)!.headers['x-goog-api-key'], 'AIzaSTOREDxxxxxxxxxxxxxx');

  r = await list({ provider: 'gemini', apiKey: 'nope', baseUrl: `${base}/bad` });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /API key not valid/);
  assert.equal((await list({ provider: 'gemini', apiKey: '' })).status, 400, 'no key, no list');

  fake.close(); await srv.app.close();
});
