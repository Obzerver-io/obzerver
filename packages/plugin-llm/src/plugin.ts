// The LLM plugin (0.24.0): LLM calls made with fetch (OpenAI, Anthropic, Google, the Vercel AI SDK and anything
// OpenAI-compatible), each a span in the trace it runs in and a usage record either way, with secrets in prompts and
// responses masked and reported. Uses only the plugin API. 0.25.1: AWS Bedrock, and the steps of LangChain.js, the
// OpenAI Agents SDK and Mastra agents as spans with their model calls under them (integrations.ts).
import { llmTargetOf, recordOf, applyResponse, StreamReader, errorOf, contentFor, secretsIn, type LlmRecord } from './capture';
import type { ObzerverPlugin, PluginApi, PluginSpan } from './api';
import { INTEGRATIONS } from './integrations';

export const PLUGIN_VERSION = '0.32.12';

export interface LlmPluginOptions {
  /** Keep the conversation (prompts, responses, tool calls) with each call. Default: the SDK's `llm.captureContent` (true). */
  captureContent?: boolean;
  /** Characters of conversation kept per call, at least 1000. Default: the SDK's `llm.maxContentChars` (32000). */
  maxContentChars?: number;
  /** Report secrets found in prompts and responses to Secret leaks. Default: the SDK's `llm.detectSecrets` (true). */
  detectSecrets?: boolean;
  /** 0.25.1: LangChain.js, the OpenAI Agents SDK and AWS Bedrock, set up on their own when the app uses them. Default true. */
  integrations?: boolean;
}

export function llm(opts: LlmPluginOptions = {}): ObzerverPlugin {
  return { name: 'llm', version: PLUGIN_VERSION, setup: (api) => setup(api, opts) };
}

function setup(api: PluginApi, opts: LlmPluginOptions): void {
  if (!api.options.instrument.llm) { api.debug('off (instrument.llm: false)'); return; }
  const o: Resolved = {
    captureContent: opts.captureContent ?? api.options.llm.captureContent,
    maxContentChars: Math.max(1000, opts.maxContentChars ?? api.options.llm.maxContentChars),
    detectSecrets: opts.detectSecrets ?? api.options.llm.detectSecrets,
  };
  const calls: Calls = { api, o, parents: [] };
  api.onFetch((call) => {
    const t = llmTargetOf(call.url, call.method);
    return t ? record(calls, call, t) : undefined;
  });
  // 0.25.1: the agent and chain frameworks (their steps as spans, the model calls under them) and AWS Bedrock.
  if (opts.integrations !== false) {
    for (const [name, install] of INTEGRATIONS) {
      try { install(calls); } catch (e) { api.debug(`${name}: not set up`, e); }
    }
  }
}

type Resolved = { captureContent: boolean; maxContentChars: number; detectSecrets: boolean };

/** What the integrations share: the plugin API, the options, and who to ask for the span a model call belongs under. */
export interface Calls {
  api: PluginApi; o: Resolved;
  /** Each returns the open framework span (agent step, chain) the calling code runs in, or null. */
  parents: Array<() => PluginSpan | null>;
}

/** An LLM call under way: finish() once it has its response (or failed); r is filled in as it arrives. */
export interface LlmCallTracker { r: LlmRecord; span: PluginSpan | null; started: number; finish(): void }

/** Start tracking one LLM call: a span under the right parent (when in a trace), then the usage record at finish. */
export function beginCall(c: Calls, r: LlmRecord): LlmCallTracker {
  const { api, o } = c;
  const trace = api.current();
  const op = r.api === 'embeddings' ? 'embeddings' : 'chat';
  let parent: PluginSpan | null = null;
  for (const p of c.parents) { try { parent = p(); } catch { parent = null; } if (parent) break; }
  const span = trace ? api.startSpan(`${op} ${r.model ?? r.provider}`, 'llm', undefined, parent) : null;
  const started = Date.now();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - started;
    if (span) {
      if (r.responseModel && !r.model) span.name = `${op} ${r.responseModel}`;
      // 0.25.1: secrets and personal data out before it leaves the app; the span says how many of each kind.
      const scrubbed: Record<string, number> = {};
      const content = o.captureContent && r.messages ? contentFor(r, api.scrubber ?? { text: (s: string) => api.redactor.string(s) }, o.maxContentChars, scrubbed) : null;
      span.attrs = {
        ...span.attrs,
        provider: r.provider, model: r.model ?? r.responseModel, ...(r.responseModel && r.responseModel !== r.model ? { responseModel: r.responseModel } : {}), api: r.api, stream: r.stream,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens,
        ...(r.estimated ? { estimated: true } : {}), finishReason: r.finishReason, toolCalls: r.toolCalls, ttftMs: r.ttftMs, status: r.status,
        ...(r.serviceTier ? { serviceTier: r.serviceTier } : {}), ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}),
        settings: r.settings, tools: r.tools,
        ...(content ? { messages: content.messages, output: content.output, ...(content.truncated ? { truncated: true } : {}) } : {}),
        // A list, not an object: keys like "secret" or "ssn" would themselves be masked on the way out.
        ...(Object.keys(scrubbed).length ? { scrubbed: Object.entries(scrubbed).map(([kind, count]) => ({ kind, count })) } : {}),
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
  return { r, span, started, finish };
}

/** An LLM call made with fetch. */
function record(c: Calls, call: Parameters<Parameters<PluginApi['onFetch']>[0]>[0], t: NonNullable<ReturnType<typeof llmTargetOf>>): Promise<Response> {
  const r: LlmRecord = recordOf(t, call.init?.body);
  if (call.url.pathname.endsWith(':streamGenerateContent') || call.url.searchParams.get('alt') === 'sse') r.stream = true;
  const { api } = c;
  const { span, started, finish } = beginCall(c, r);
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
