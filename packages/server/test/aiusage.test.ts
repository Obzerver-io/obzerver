// Cost control for Ask Obzeri: tokens counted from what the provider reports, a cap per question,
// daily and monthly budgets, a per-browser rate limit, shorter history and quota thresholds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../dist/server.js';

type Json = Record<string, any>;

function fakeModel(script: (body: Json, n: number) => Json) {
  const seen: Json[] = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }).on('end', () => {
      const body = JSON.parse(raw) as Json;
      seen.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(script(body, seen.length)));
    });
  });
  return { srv, seen, listen: () => new Promise<string>((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`))) };
}
const events = (body: string): Json[] => body.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)) as Json);
const answer = (id = 'a') => ({ type: 'tool_use', id, name: 'answer', input: { summary: 'ok', evidence: [], links: [], confidence: 'medium', confidenceReason: 'r' } });
/** Anthropic replies that look up services once, then answer; each call reports these tokens. */
const lookThenAnswer = (input: number, output: number) => (_b: Json, n: number) => ({
  stop_reason: 'tool_use', usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 },
  content: [n % 2 === 1 ? { type: 'tool_use', id: `t${n}`, name: 'list_services', input: {} } : answer(`a${n}`)],
});

async function setup(script: (b: Json, n: number) => Json, provider: 'anthropic' | 'openai' = 'anthropic') {
  const model = fakeModel(script);
  const base = await model.listen();
  const srv = await createServer({ dbFile: ':memory:', defaultKey: 'k', alertIntervalMs: 1e9, ticketSyncMs: 1e9, port: 0 });
  await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', payload: provider === 'anthropic' ? { provider, apiKey: 'sk-ant-xxxxxxxxxxxxxxxxxxxx', baseUrl: base } : { provider, model: 'llama3.1', baseUrl: base } });
  const ask = async (question = 'Which apps?', extra: Json = {}, cookie?: string) => {
    const r = await srv.app.inject({ method: 'POST', url: '/api/ai/ask', payload: { question, ...extra }, headers: cookie ? { cookie } : {} });
    return { status: r.statusCode, headers: r.headers, json: () => r.json() as Json, events: r.statusCode === 200 ? events(r.body) : [] };
  };
  const limits = async (body: Json) => srv.app.inject({ method: 'PUT', url: '/api/ai/usage', payload: body });
  const report = async () => (await srv.app.inject({ url: '/api/ai/usage' })).json() as Json;
  const close = async () => { model.srv.close(); await srv.app.close(); };
  return { srv, model, ask, limits, report, close };
}

test('tokens are counted per call and per question; cost appears once prices are set', async () => {
  const s = await setup(lookThenAnswer(1200, 300));
  let r = await s.ask();
  let u = r.events.find((e) => e.type === 'usage')!;
  assert.deepEqual([u.tokens, u.steps, u.capped, u.cost], [{ input: 2400, output: 600 }, 2, false, null]);
  assert.equal((await s.limits({ prices: { input: 3, output: 15 } })).statusCode, 200);
  r = await s.ask();
  u = r.events.find((e) => e.type === 'usage')!;
  assert.equal(u.cost, (2400 * 3 + 600 * 15) / 1e6);
  const rep = await s.report();
  assert.deepEqual([rep.month.questions, rep.month.tokens, rep.today.tokens, rep.perQuestion], [2, 6000, 6000, 3000]);
  assert.equal(rep.byModel[0].name, 'claude-sonnet-5-5');
  assert.equal(rep.byProject[0].name, 'default');
  assert.equal(rep.month.cost, (4800 * 3 + 1200 * 15) / 1e6);
  await s.close();
});

test('a question that reaches its token cap has to answer with what it has', async () => {
  // Every call reports 8k in and 3k out, and the model would keep looking forever.
  const s = await setup((b, n) => ({
    stop_reason: 'tool_use', usage: { input_tokens: 8000, output_tokens: 3000 },
    content: [b.tools.length === 1 ? answer() : { type: 'tool_use', id: `t${n}`, name: 'list_services', input: {} }],
  }));
  await s.limits({ perQuestion: 10_000 });
  const r = await s.ask();
  assert.equal(s.model.seen.length, 2, 'stopped after the call that crossed the cap');
  assert.deepEqual(s.model.seen[1].tools.map((t: Json) => t.name), ['answer']);
  assert.match(JSON.stringify(s.model.seen[1].messages.at(-1)), /reached its token limit/);
  const a = r.events.find((e) => e.type === 'answer')!.answer;
  assert.ok(a.checks.some((c: string) => /Answered early.*10k-token/.test(c)));
  assert.equal(r.events.find((e) => e.type === 'usage')!.capped, true);
  assert.equal((await s.limits({ perQuestion: 500 })).statusCode, 400, 'too small to answer anything');
  await s.close();
});

test('daily and monthly budgets stop new questions, in tokens or dollars', async () => {
  const s = await setup(lookThenAnswer(5000, 1000));
  await s.limits({ monthly: 10_000 });
  assert.equal((await s.ask()).status, 200);
  const blocked = await s.ask();
  assert.equal(blocked.status, 402);
  assert.match(blocked.json().error, /this month's budget \(10,000 tokens\)/);
  assert.equal(blocked.json().limit, 'monthly');
  assert.match((await s.srv.app.inject({ url: '/api/meta' })).json().aiBlocked, /month/);
  assert.equal((await s.report()).blocked.kind, 'monthly');

  assert.equal((await s.limits({ budgetUnit: 'usd', monthly: 5 })).statusCode, 400, 'dollar budgets need prices');
  await s.limits({ budgetUnit: 'usd', monthly: null, daily: 0.05, prices: { input: 3, output: 15 } });
  // 12,000 in and 2,000 out so far: $0.066, past $0.05 today.
  const daily = await s.ask();
  assert.equal(daily.status, 402);
  assert.match(daily.json().error, /today's budget \(\$0\.05\)/);
  await s.limits({ daily: null });
  assert.equal((await s.ask()).status, 200);
  await s.close();
});

test('questions per hour are limited per signed-in browser', async () => {
  const s = await setup(lookThenAnswer(100, 10));
  await s.limits({ perHour: 2 });
  assert.equal((await s.ask('a', {}, 'obz_session=one')).status, 200);
  assert.equal((await s.ask('b', {}, 'obz_session=one')).status, 200);
  const third = await s.ask('c', {}, 'obz_session=one');
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers['retry-after']) > 0);
  assert.match(third.json().error, /2 questions in the last hour/);
  assert.equal((await s.ask('d', {}, 'obz_session=two')).status, 200, 'another browser has its own limit');
  await s.limits({ perHour: 0 });
  assert.equal((await s.ask('e', {}, 'obz_session=one')).status, 200, '0 turns it off');
  await s.close();
});

test('only the last few turns go back to the model, each cut short', async () => {
  const s = await setup(lookThenAnswer(100, 10));
  await s.limits({ historyTurns: 2 });
  const long = 'x'.repeat(5000);
  const history = [
    { role: 'user', text: 'first question' }, { role: 'assistant', text: 'first answer' },
    { role: 'user', text: 'second question' }, { role: 'assistant', text: long },
  ];
  await s.ask('third question', { history });
  const sent = JSON.stringify(s.model.seen[0].messages);
  assert.ok(!sent.includes('first question') && sent.includes('second question'));
  assert.ok(sent.includes(`${'x'.repeat(1500)}…`) && !sent.includes('x'.repeat(1501)));
  await s.close();
});

test('OpenAI-compatible usage is read, and estimated when a local model reports none', async () => {
  let report = true;
  const s = await setup((_b, n) => ({
    ...(report ? { usage: { prompt_tokens: 700, completion_tokens: 70 } } : {}),
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'answer', arguments: JSON.stringify({ summary: 'ok', evidence: [], links: [], confidence: 'low', confidenceReason: 'r' }) } }] } }],
  }), 'openai');
  assert.deepEqual((await s.ask()).events.find((e) => e.type === 'usage')!.tokens, { input: 700, output: 70 });
  report = false;
  const est = (await s.ask()).events.find((e) => e.type === 'usage')!.tokens;
  assert.ok(est.input > 1000 && est.output > 10, 'about four characters a token');
  await s.close();
});

test('monthly thresholds are recorded once each', async () => {
  const s = await setup(lookThenAnswer(1000, 250));
  await s.limits({ monthly: 10_000, thresholds: [25, 50, 90] });
  await s.ask();
  assert.deepEqual((await s.report()).notified, [25]);
  await s.ask();
  assert.deepEqual((await s.report()).notified, [25, 50]);
  assert.equal((await s.limits({ thresholds: [1, 2, 3, 4, 5, 6] })).statusCode, 400);
  await s.close();
});
