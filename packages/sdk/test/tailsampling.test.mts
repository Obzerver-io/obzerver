// 0.25.1: tail sampling. With tracesSampleRate 0 nothing is sampled up front, so every waterfall that arrives was
// kept by the decision made when the run ended: failed, had an error, slow, expensive (LLM tokens), or the app's rule.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireTrace } from '../dist/protocol.js';
import type { Obzerver, PluginApi } from '../dist/index.js';

const require = createRequire(import.meta.url);
const traces: WireTrace[] = [];
let collector: http.Server, app: http.Server, appUrl = '';
let obzerver: Obzerver;
let api: PluginApi;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { traces.push(...((JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload).traces || [])); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  obzerver = (require('../dist/index.js') as { default: Obzerver }).default;
  obzerver.init({
    appKey: 'k', endpoint: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, serviceId: 'tail-svc', flushInterval: 60000, runtimeMetricsInterval: 60000,
    tracesSampleRate: 0,
    tailSampling: { slowMs: 60, slowJobMs: 60, expensiveTokens: 10000, keep: (run) => { if (run.name === 'boom-rule') throw new Error('bad rule'); return run.name === 'vip-job'; } },
    // A plugin, to make LLM spans the way @obzerver/plugin-llm does.
    plugins: [{ name: 'probe', version: '0.25.1', setup: (a) => { api = a; } }],
  });
  app = http.createServer(async (req, res) => {
    if (req.url === '/slow') await sleep(90);
    res.end('ok');
  });
  await new Promise<void>((r) => app.listen(0, () => r()));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
after(async () => { await obzerver.agent?.shutdown(); collector.close(); app.close(); });

const llmCall = (tokens: number) => { const s = api.startSpan('chat gpt-5-mini', 'llm', { inputTokens: tokens - 100, outputTokens: 100 }); s?.finish(); };

test('0.25.1 tail sampling: failed, errored, slow, expensive and rule-kept runs keep their spans; the rest are counted without them', async () => {
  await obzerver.job('fast-job', async () => { obzerver.span('step', () => 1); })();
  await obzerver.job('failed-job', async () => { obzerver.span('step', () => 1); throw new Error('nope'); })().catch(() => {});
  await obzerver.job('error-job', async () => { obzerver.span('step', () => 1); obzerver.captureError(new Error('handled')); })();
  await obzerver.job('slow-job', async () => { await obzerver.span('wait', () => sleep(80)); })();
  await obzerver.job('cheap-llm-job', async () => { llmCall(2000); llmCall(3000); })();
  await obzerver.job('expensive-llm-job', async () => { llmCall(6000); llmCall(5000); })();
  await obzerver.job('vip-job', async () => { obzerver.span('step', () => 1); })();
  await obzerver.job('boom-rule', async () => { obzerver.span('step', () => 1); })();
  await fetch(`${appUrl}/fast`); await fetch(`${appUrl}/slow`);
  await sleep(50);
  await obzerver.flush();

  const by = (name: string) => traces.find((t) => t.name === name || t.route === name || t.path === name)!;
  const kept = (name: string) => { const t = by(name); return [t.sampled, t.keptBy ?? null, (t.spans?.length ?? 0) > 0]; };
  assert.deepEqual(kept('fast-job'), [false, null, false], 'nothing to see: counted, no spans');
  assert.deepEqual(kept('failed-job'), [true, 'failed', true]);
  assert.deepEqual(kept('error-job'), [true, 'error', true]);
  assert.deepEqual(kept('slow-job'), [true, 'slow', true]);
  assert.deepEqual(kept('cheap-llm-job'), [false, null, false], '5,000 tokens is under expensiveTokens');
  assert.deepEqual(kept('expensive-llm-job'), [true, 'expensive', true], '11,000 tokens: kept, LLM spans and all');
  assert.equal(by('expensive-llm-job').spans!.filter((s) => s.kind === 'llm').length, 2);
  assert.deepEqual(kept('vip-job'), [true, 'rule', true], 'the app\'s keep rule');
  assert.deepEqual(kept('boom-rule'), [false, null, false], 'a rule that throws keeps nothing');
  assert.deepEqual(kept('/fast'), [false, null, false]);
  assert.deepEqual(kept('/slow'), [true, 'slow', true], 'a request slower than slowMs');
  // Every run is still reported, kept or not.
  assert.equal(traces.length, 10);
});
