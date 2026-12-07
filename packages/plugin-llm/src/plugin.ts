// The LLM plugin (0.24.0): LLM calls made with fetch (OpenAI, Anthropic, Google, the Vercel AI SDK and anything
// OpenAI-compatible), each a span in the trace it runs in and a usage record either way, with secrets in prompts and
// responses masked and reported. Uses only the plugin API.
import { llmTargetOf, recordOf, applyResponse, StreamReader, errorOf, contentFor, secretsIn, type LlmRecord } from './capture';
import type { ObzerverPlugin, PluginApi } from './api';

export const PLUGIN_VERSION = '0.24.1';

export interface LlmPluginOptions {
  /** Keep the conversation (prompts, responses, tool calls) with each call. Default: the SDK's `llm.captureContent` (true). */
  captureContent?: boolean;
  /** Characters of conversation kept per call, at least 1000. Default: the SDK's `llm.maxContentChars` (32000). */
  maxContentChars?: number;
  /** Report secrets found in prompts and responses to Secret leaks. Default: the SDK's `llm.detectSecrets` (true). */
  detectSecrets?: boolean;
  /** @internal The copy built into @obzerver/node says once that it is moving to @obzerver/plugin-llm. */
  builtIn?: boolean;
}

export function llm(opts: LlmPluginOptions = {}): ObzerverPlugin {
  return { name: 'llm', version: PLUGIN_VERSION, setup: (api) => setup(api, opts) };
}

function setup(api: PluginApi, opts: LlmPluginOptions): void {
  if (!api.options.instrument.llm) { api.debug('off (instrument.llm: false)'); return; }
  const o = {
    captureContent: opts.captureContent ?? api.options.llm.captureContent,
    maxContentChars: Math.max(1000, opts.maxContentChars ?? api.options.llm.maxContentChars),
    detectSecrets: opts.detectSecrets ?? api.options.llm.detectSecrets,
  };
  let told = !opts.builtIn;
  api.onFetch((call) => {
    const t = llmTargetOf(call.url, call.method);
    if (!t) return undefined;
    if (!told) {
      told = true;
      api.log('LLM calls are recorded by the copy built into @obzerver/node, which is removed in 0.25: `npm i @obzerver/plugin-llm` to keep recording them.');
    }
    return record(api, o, call, t);
  });
}

type Resolved = { captureContent: boolean; maxContentChars: number; detectSecrets: boolean };

/** An LLM call: a span when it runs in a trace, and a usage record either way. */
function record(api: PluginApi, o: Resolved, call: Parameters<Parameters<PluginApi['onFetch']>[0]>[0], t: NonNullable<ReturnType<typeof llmTargetOf>>): Promise<Response> {
  const r: LlmRecord = recordOf(t, call.init?.body);
  if (call.url.pathname.endsWith(':streamGenerateContent') || call.url.searchParams.get('alt') === 'sse') r.stream = true;
  const trace = api.current();
  const op = r.api === 'embeddings' ? 'embeddings' : 'chat';
  const span = trace ? api.startSpan(`${op} ${r.model ?? t.provider}`, 'llm') : null;
  const started = Date.now();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - started;
    if (span) {
      if (r.responseModel && !r.model) span.name = `${op} ${r.responseModel}`;
      const content = o.captureContent && r.messages ? contentFor(r, api.redactor, o.maxContentChars) : null;
      span.attrs = {
        provider: r.provider, model: r.model ?? r.responseModel, ...(r.responseModel && r.responseModel !== r.model ? { responseModel: r.responseModel } : {}), api: r.api, stream: r.stream,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens,
        ...(r.estimated ? { estimated: true } : {}), finishReason: r.finishReason, toolCalls: r.toolCalls, ttftMs: r.ttftMs, status: r.status,
        ...(r.serviceTier ? { serviceTier: r.serviceTier } : {}), ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}),
        settings: r.settings, tools: r.tools,
        ...(content ? { messages: content.messages, output: content.output, ...(content.truncated ? { truncated: true } : {}) } : {}),
      };
      if (r.error) span.fail(r.error);
      span.finish();
    }
    // A secret sent to the provider (or coming back from it) is a leak, reported to Secret leaks.
    if (o.detectSecrets) {
      try {
        const found = secretsIn(r, api.redactor, o.captureContent);
        const where = (sample: string) => ({ logger: r.model ?? r.responseModel ?? r.provider, level: null, operation: trace?.name ?? null, traceId: trace?.traceId ?? null, sample });
        if (found.prompt) api.reportSecrets(found.prompt.rules, 'llm-prompt', where(found.prompt.sample));
        if (found.response) api.reportSecrets(found.response.rules, 'llm-response', where(found.response.sample));
      } catch (e) { api.debug('secret scan failed', e); }
    }
    api.send('llm', {
      ts: started, durationMs, traceId: trace?.traceId ?? null, spanId: span?.id ?? null, operation: trace?.name ?? null,
      provider: r.provider, api: r.api, model: r.model, responseModel: r.responseModel, stream: r.stream,
      inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens,
      estimated: r.estimated, finishReason: r.finishReason, toolCalls: r.toolCalls, ttftMs: r.ttftMs, status: r.status, error: r.error,
      userId: trace?.userId ?? null, tenantId: trace?.tenantId ?? null, serviceTier: r.serviceTier, cacheWrite1hTokens: r.cacheWrite1hTokens,
    });
  };
  const run = () => call.next().then(async (res: Response) => {
    r.status = res.status;
    if (!res.ok) {
      try { r.error = errorOf(await res.clone().json(), res.status); } catch { r.error = `HTTP ${res.status}`; }
      finish();
      return res;
    }
    const ct = res.headers.get('content-type') || '';
    if ((r.stream || ct.includes('event-stream')) && res.body) {
      r.stream = true;
      const [mine, theirs] = res.body.tee();
      const reader = new StreamReader(r, t.family, started, Date.now);
      void (async () => {
        const rd = mine.getReader();
        const dec = new TextDecoder();
        try {
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            reader.push(dec.decode(value, { stream: true }));
          }
        } catch (e) { r.error ??= `stream interrupted: ${(e as Error)?.message ?? e}`; }
        reader.end();
        finish();
      })();
      return new Response(theirs, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    try { applyResponse(r, t.family, await res.clone().json() as Record<string, unknown>); } catch { /* not JSON */ }
    finish();
    return res;
  }, (err: unknown) => {
    r.error = String((err as Error)?.message ?? err);
    finish();
    throw err;
  });
  return span ? api.within(span, run) : run();
}
