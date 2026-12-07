// 0.25.1: AI frameworks and providers that @obzerver/plugin-llm sets up on its own when the app uses them.
//
// - AWS Bedrock (@aws-sdk/client-bedrock-runtime): its calls don't go through fetch, so the client's `send` is wrapped:
//   Converse and ConverseStream, InvokeModel and InvokeModelWithResponseStream (Claude bodies read in full; any model's
//   token counts from Bedrock's own invocation metrics).
// - The OpenAI Agents SDK (@openai/agents): a trace processor on its global trace provider turns agents, tools,
//   handoffs and guardrails into spans.
// - LangChain.js (@langchain/core): a callback handler added to every run turns chains, agents, tools and retrievers
//   into spans.
// - Mastra: `obzerverExporter()` in the Mastra instance's observability config (exporters can't be added from outside).
//
// The model calls these make over fetch are recorded as before; each now goes under the framework step that made it.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { recordOf, applyResponse, StreamReader, type LlmRecord, type LlmMessage } from './capture';
import { beginCall, type Calls } from './plugin';
import type { PluginApi, PluginSpan } from './api';

type Any = Record<string, any>;
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A framework step's input or output as span text: scrubbed like conversations, and capped. */
function textAttr(c: Calls, v: unknown, max = 4000): string | undefined {
  if (!c.o.captureContent || v === undefined) return undefined;
  const s = c.api.scrubber ? c.api.scrubber.text(str(v)) : c.api.redactor.string(str(v));
  return s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters]` : s;
}

// ------------------------------------------------------------------ framework steps as spans

/**
 * Spans for a framework's steps, by the framework's own ids. A step starts under its parent step (or, for the first,
 * under whatever span is current where it runs: the request); model calls made while a step is open go under the
 * newest open step of the same request.
 */
class Steps {
  private open = new Map<string, { span: PluginSpan; trace: string }>();
  /** Steps that aren't shown (a model-generation wrapper): their children go under their parent instead. */
  private alias = new Map<string, string | null>();
  private order: string[] = [];
  constructor(private readonly c: Calls) {
    c.parents.push(() => this.newest());
  }
  start(id: string, parentId: string | null | undefined, name: string, kind: 'agent' | 'tool' | 'function', attrs: Any): void {
    const trace = this.c.api.current();
    if (!trace) return;
    const pid = this.resolve(parentId ?? null);
    const parent = pid ? this.open.get(pid)?.span ?? null : null;
    const span = this.c.api.startSpan(name, kind, attrs, parent);
    if (!span) return;
    this.open.set(id, { span, trace: trace.traceId });
    this.order.push(id);
  }
  /** A step that isn't shown: what starts under it goes under its parent. */
  skip(id: string, parentId: string | null | undefined): void { this.alias.set(id, parentId ?? null); }
  end(id: string, attrs: Any = {}, error?: unknown): void {
    this.alias.delete(id);
    const s = this.open.get(id);
    if (!s) return;
    this.open.delete(id);
    this.order = this.order.filter((x) => x !== id);
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) s.span.attrs[k] = v;
    if (error) s.span.fail(error);
    s.span.finish();
  }
  /** The open span for a framework id (or for the nearest shown step above it). */
  spanFor(id: string): PluginSpan | null { const r = this.resolve(id); return r ? this.open.get(r)!.span : null; }
  private resolve(id: string | null): string | null {
    for (let i = 0; id && !this.open.has(id) && this.alias.has(id) && i < 50; i++) id = this.alias.get(id) ?? null;
    return id && this.open.has(id) ? id : null;
  }
  private newest(): PluginSpan | null {
    const trace = this.c.api.current();
    if (!trace) return null;
    for (let i = this.order.length - 1; i >= 0; i--) {
      const s = this.open.get(this.order[i]);
      if (s && s.trace === trace.traceId) return s.span;
    }
    return null;
  }
}

// ------------------------------------------------------------------ AWS Bedrock

const BEDROCK_COMMANDS = new Set(['ConverseCommand', 'ConverseStreamCommand', 'InvokeModelCommand', 'InvokeModelWithResponseStreamCommand']);

/** Converse content blocks as one message (text, tool calls, tool results). */
function converseMessage(m: Any): LlmMessage {
  const blocks: Any[] = Array.isArray(m?.content) ? m.content : [];
  const text: string[] = [];
  const toolCalls: Array<{ name: string; args: string }> = [];
  let role = String(m?.role ?? 'user');
  for (const b of blocks) {
    if (typeof b?.text === 'string') text.push(b.text);
    else if (b?.toolUse) toolCalls.push({ name: String(b.toolUse.name ?? ''), args: str(b.toolUse.input) });
    else if (b?.toolResult) { role = 'tool'; text.push((b.toolResult.content ?? []).map((x: Any) => (typeof x?.text === 'string' ? x.text : x?.json !== undefined ? str(x.json) : '')).join('\n')); }
    else if (b?.image || b?.document || b?.video) text.push(`[${b.image ? 'image' : b.document ? 'document' : 'video'}]`);
  }
  return { role, content: text.join('\n'), ...(toolCalls.length ? { toolCalls } : {}) };
}

function bedrockRecord(command: string, input: Any): { r: LlmRecord; claude: boolean } {
  const model = typeof input?.modelId === 'string' ? input.modelId : null;
  if (command.startsWith('Converse')) {
    const system = (Array.isArray(input.system) ? input.system : []).map((s: Any) => s?.text).filter((t: unknown) => typeof t === 'string').join('\n');
    const messages: LlmMessage[] = [...(system ? [{ role: 'system', content: system }] : []), ...(Array.isArray(input.messages) ? input.messages.map(converseMessage) : [])];
    const ic = input.inferenceConfig ?? {};
    const settings: Any = {};
    if (ic.maxTokens != null) settings.maxTokens = ic.maxTokens;
    if (ic.temperature != null) settings.temperature = ic.temperature;
    if (ic.topP != null) settings.topP = ic.topP;
    return { claude: false, r: {
      provider: 'bedrock', api: 'chat', model, responseModel: null, stream: command === 'ConverseStreamCommand', settings,
      tools: (input.toolConfig?.tools ?? []).map((t: Any) => t?.toolSpec?.name).filter(Boolean), messages, output: null,
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, estimated: false,
      finishReason: null, toolCalls: 0, ttftMs: null, status: null, error: null, serviceTier: input.performanceConfig?.latency === 'optimized' ? 'latency-optimized' : null, cacheWrite1hTokens: null,
    } };
  }
  // InvokeModel: Claude takes Anthropic's Messages body; other models' bodies are their own.
  const claude = /(^|\.)anthropic\./.test(model ?? '');
  const r = recordOf({ provider: 'bedrock', family: 'anthropic', api: claude ? 'messages' : 'generate', model }, claude ? input.body : undefined);
  r.stream = command === 'InvokeModelWithResponseStreamCommand';
  return { r, claude };
}

/** Usage, stop reason and the reply from a Converse response (or its final stream events). */
function applyConverse(r: LlmRecord, out: Any): void {
  const u = out?.usage ?? {};
  r.inputTokens = num(u.inputTokens) != null ? (u.inputTokens as number) + (num(u.cacheReadInputTokens) ?? 0) + (num(u.cacheWriteInputTokens) ?? 0) : r.inputTokens;
  r.outputTokens = num(u.outputTokens) ?? r.outputTokens;
  r.cacheReadTokens = num(u.cacheReadInputTokens) ?? r.cacheReadTokens;
  r.cacheWriteTokens = num(u.cacheWriteInputTokens) ?? r.cacheWriteTokens;
  if (typeof out?.stopReason === 'string') r.finishReason = out.stopReason;
  if (out?.output?.message) { r.output = converseMessage(out.output.message); r.toolCalls = r.output.toolCalls?.length ?? 0; }
}

/** Token counts Bedrock adds to the last chunk of any model's stream. */
function applyInvocationMetrics(r: LlmRecord, m: Any): void {
  if (!m) return;
  if (r.inputTokens == null) r.inputTokens = num(m.inputTokenCount);
  if (r.outputTokens == null) r.outputTokens = num(m.outputTokenCount);
}

/** Other models' InvokeModel replies: the fields Llama, Titan, Mistral, Cohere and Nova use. */
function applyOtherBody(r: LlmRecord, j: Any): void {
  const text = j.generation ?? j.outputText ?? j.results?.[0]?.outputText ?? j.outputs?.[0]?.text ?? j.generations?.[0]?.text ?? j.text ?? j.output?.message?.content?.[0]?.text;
  if (typeof text === 'string') r.output = { role: 'assistant', content: text };
  r.inputTokens = num(j.prompt_token_count) ?? num(j.inputTextTokenCount) ?? num(j.usage?.inputTokens) ?? r.inputTokens;
  r.outputTokens = num(j.generation_token_count) ?? num(j.results?.[0]?.tokenCount) ?? num(j.usage?.outputTokens) ?? r.outputTokens;
  r.finishReason = j.stop_reason ?? j.results?.[0]?.completionReason ?? j.outputs?.[0]?.stop_reason ?? j.stopReason ?? r.finishReason;
}

const decode = (b: unknown): string => (typeof b === 'string' ? b : b instanceof Uint8Array ? new TextDecoder().decode(b) : '');

function patchBedrock(c: Calls, exp: unknown): void {
  const Client = (exp as Any)?.BedrockRuntimeClient;
  const proto = Client?.prototype;
  if (!proto || typeof proto.send !== 'function' || proto.send.__obzerver) return;
  const send = proto.send;
  const wrapped = function (this: unknown, command: Any, ...rest: unknown[]) {
    const name = command?.constructor?.name;
    if (!BEDROCK_COMMANDS.has(name) || typeof rest[rest.length - 1] === 'function') return send.call(this, command, ...rest);
    let r: LlmRecord, claude: boolean;
    try { ({ r, claude } = bedrockRecord(name, command.input ?? {})); } catch { return send.call(this, command, ...rest); }
    const call = beginCall(c, r);
    const fail = (err: unknown) => {
      const e = err as Any;
      r.status = num(e?.$metadata?.httpStatusCode) ?? r.status;
      r.error = `${e?.name ?? 'Error'}: ${String(e?.message ?? err).slice(0, 300)}`;
      call.finish();
      throw err;
    };
    const run = () => (send.call(this, command, ...rest) as Promise<Any>).then((out) => {
      r.status = num(out?.$metadata?.httpStatusCode) ?? 200;
      if (name === 'ConverseCommand') { applyConverse(r, out); call.finish(); return out; }
      if (name === 'InvokeModelCommand') {
        try { const j = JSON.parse(decode(out.body)); if (claude) applyResponse(r, 'anthropic', j); else applyOtherBody(r, j); } catch { /* not JSON */ }
        call.finish();
        return out;
      }
      // Streams: read alongside the app, finish when the app is done with it (or stops early).
      const key = name === 'ConverseStreamCommand' ? 'stream' : 'body';
      const source = out?.[key];
      if (!source || typeof source[Symbol.asyncIterator] !== 'function') { call.finish(); return out; }
      const reader = claude ? new StreamReader(r, 'anthropic', call.started, Date.now) : null;
      let text = '';
      const calls = new Map<number, { name: string; args: string }>();
      out[key] = (async function* () {
        try {
          for await (const ev of source as AsyncIterable<Any>) {
            if (name === 'ConverseStreamCommand') {
              const d = ev?.contentBlockDelta?.delta;
              if (d && r.ttftMs == null) r.ttftMs = Math.max(0, Date.now() - call.started);
              if (typeof d?.text === 'string') text += d.text;
              const st = ev?.contentBlockStart;
              if (st?.start?.toolUse) calls.set(st.contentBlockIndex ?? calls.size, { name: String(st.start.toolUse.name ?? ''), args: '' });
              if (d?.toolUse) { const t = calls.get(ev.contentBlockDelta.contentBlockIndex ?? calls.size - 1); if (t) t.args += d.toolUse.input ?? ''; }
              if (ev?.messageStop) r.finishReason = ev.messageStop.stopReason ?? r.finishReason;
              if (ev?.metadata) applyConverse(r, ev.metadata);
            } else {
              const raw = decode(ev?.chunk?.bytes);
              if (raw) {
                let j: Any | null = null;
                try { j = JSON.parse(raw); } catch { /* not JSON */ }
                if (r.ttftMs == null) r.ttftMs = Math.max(0, Date.now() - call.started);
                if (reader) reader.push(`data: ${raw}\n\n`);
                else if (j) { const t = j.generation ?? j.outputText ?? j.outputs?.[0]?.text ?? j.text; if (typeof t === 'string') text += t; }
                if (j) applyInvocationMetrics(r, j['amazon-bedrock-invocationMetrics']);
              }
            }
            yield ev;
          }
        } catch (e) { r.error ??= `stream interrupted: ${(e as Error)?.message ?? e}`; throw e; } finally {
          if (reader) reader.end();
          else {
            const tc = [...calls.values()];
            r.output = { role: 'assistant', content: text, ...(tc.length ? { toolCalls: tc } : {}) };
            r.toolCalls = tc.length;
          }
          call.finish();
        }
      })();
      return out;
    }, fail);
    return call.span ? c.api.within(call.span, run) : run();
  };
  (wrapped as Any).__obzerver = true;
  proto.send = wrapped;
  c.api.debug('bedrock: BedrockRuntimeClient instrumented');
}

// ------------------------------------------------------------------ OpenAI Agents SDK

function openaiAgents(c: Calls, core: Any): void {
  const flag = Symbol.for('obzerver.openai-agents');
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (typeof core?.addTraceProcessor !== 'function' || g[flag]) return;
  g[flag] = true;
  const steps = new Steps(c);
  // Model calls go under the agent step that is current where they run (the Agents SDK keeps it in a shared context).
  if (typeof core.getCurrentSpan === 'function') c.parents.unshift(() => { const s = core.getCurrentSpan(); return s ? steps.spanFor(String(s.spanId)) : null; });
  const processor = {
    onTraceStart: async () => {}, onTraceEnd: async () => {}, shutdown: async () => {}, forceFlush: async () => {},
    onSpanStart: async (span: Any) => {
      try {
        const d = span?.spanData ?? {};
        const id = String(span.spanId), parent = span.parentId ?? null;
        if (d.type === 'agent') steps.start(id, parent, `agent ${d.name ?? ''}`.trim(), 'agent', { framework: 'openai-agents', ...(d.tools?.length ? { tools: d.tools } : {}), ...(d.handoffs?.length ? { handoffs: d.handoffs } : {}) });
        else if (d.type === 'function') steps.start(id, parent, `tool ${d.name ?? ''}`.trim(), 'tool', { framework: 'openai-agents' });
        else if (d.type === 'handoff') steps.start(id, parent, `handoff ${d.from_agent ?? '?'} → ${d.to_agent ?? '?'}`, 'tool', { framework: 'openai-agents' });
        else if (d.type === 'guardrail') steps.start(id, parent, `guardrail ${d.name ?? ''}`.trim(), 'tool', { framework: 'openai-agents' });
        else if (d.type === 'mcp_tools') steps.start(id, parent, `mcp tools ${d.server ?? ''}`.trim(), 'tool', { framework: 'openai-agents' });
        else if (d.type === 'custom') steps.start(id, parent, String(d.name ?? 'custom'), 'function', { framework: 'openai-agents' });
        else steps.skip(id, parent);
      } catch (e) { c.api.debug('openai-agents: span start', e); }
    },
    onSpanEnd: async (span: Any) => {
      try {
        const d = span?.spanData ?? {};
        steps.end(String(span.spanId), {
          ...(d.type === 'function' ? { input: textAttr(c, d.input), output: textAttr(c, d.output) } : {}),
          ...(d.type === 'guardrail' ? { triggered: !!d.triggered } : {}),
          ...(d.type === 'agent' && d.output_type ? { outputType: d.output_type } : {}),
        }, span.error ? `${span.error.message ?? 'error'}${span.error.data ? `: ${str(span.error.data).slice(0, 200)}` : ''}` : undefined);
      } catch (e) { c.api.debug('openai-agents: span end', e); }
    },
  };
  core.addTraceProcessor(processor);
  // Loading @openai/agents replaces the processor list with its own exporter (and an app may call setTraceProcessors):
  // the provider is shared, so keep ours in whatever list it is given.
  const provider = g[Symbol.for('openai.agents.core.traceProvider')] as Any | undefined;
  if (provider && typeof provider.setProcessors === 'function' && !provider.setProcessors.__obzerver) {
    const set = provider.setProcessors.bind(provider);
    const keep = (list: unknown[]) => set([...(Array.isArray(list) ? list : []).filter((x) => x !== processor), processor]);
    (keep as Any).__obzerver = true;
    provider.setProcessors = keep;
  }
  c.api.debug('openai-agents: trace processor added');
}

// ------------------------------------------------------------------ LangChain.js

function langchainHandler(c: Calls, Base: new (...a: any[]) => Any, steps: Steps): Any {
  const kindOf = (runType: unknown, name: string): 'agent' | 'function' => (runType === 'agent' || /agent|graph/i.test(name) ? 'agent' : 'function');
  const nameOf = (s: Any, fallback: string) => String(s?.name ?? (Array.isArray(s?.id) ? s.id[s.id.length - 1] : undefined) ?? fallback);
  class ObzerverLangChainHandler extends Base {
    name = 'obzerver';
    awaitHandlers = true;
    // Model runs aren't spans of their own: the model call itself is one (recorded at fetch, or by the Bedrock client).
    handleChainStart(chain: Any, inputs: unknown, runId: string, parentRunId?: string, _tags?: unknown, _meta?: unknown, runType?: string, runName?: string) {
      const name = runName ?? nameOf(chain, 'chain');
      // LangChain's plumbing (RunnableSequence steps named like RunnableLambda) would only add noise.
      if (/^Runnable(Lambda|Map|Passthrough|Assign|Parallel)$|^ChannelWrite|^ChannelRead|^Branch<|^__start__$/.test(name)) { steps.skip(runId, parentRunId); return; }
      steps.start(runId, parentRunId, name, kindOf(runType, name), { framework: 'langchain', input: textAttr(c, inputs) });
    }
    handleChainEnd(outputs: unknown, runId: string) { steps.end(runId, { output: textAttr(c, outputs) }); }
    handleChainError(err: unknown, runId: string) { steps.end(runId, {}, err); }
    handleToolStart(tool: Any, input: string, runId: string, parentRunId?: string, _tags?: unknown, _meta?: unknown, runName?: string) {
      steps.start(runId, parentRunId, `tool ${runName ?? nameOf(tool, 'tool')}`, 'tool', { framework: 'langchain', input: textAttr(c, input) });
    }
    handleToolEnd(output: unknown, runId: string) { steps.end(runId, { output: textAttr(c, (output as Any)?.content ?? output) }); }
    handleToolError(err: unknown, runId: string) { steps.end(runId, {}, err); }
    handleRetrieverStart(retriever: Any, query: string, runId: string, parentRunId?: string, _tags?: unknown, _meta?: unknown, runName?: string) {
      steps.start(runId, parentRunId, `retriever ${runName ?? nameOf(retriever, 'retriever')}`, 'tool', { framework: 'langchain', input: textAttr(c, query) });
    }
    handleRetrieverEnd(docs: unknown, runId: string) { steps.end(runId, { documents: Array.isArray(docs) ? docs.length : undefined }); }
    handleRetrieverError(err: unknown, runId: string) { steps.end(runId, {}, err); }
    handleLLMStart(_llm: unknown, _prompts: unknown, runId: string, parentRunId?: string) { steps.skip(runId, parentRunId); }
    handleChatModelStart(_llm: unknown, _messages: unknown, runId: string, parentRunId?: string) { steps.skip(runId, parentRunId); }
    handleLLMEnd(_out: unknown, runId: string) { steps.end(runId); }
    handleLLMError(_err: unknown, runId: string) { steps.end(runId); }
  }
  return new ObzerverLangChainHandler();
}

function patchLangChain(c: Calls, exp: unknown, file: string | null): void {
  const CM = (exp as Any)?.CallbackManager;
  if (!CM || typeof CM._configureSync !== 'function' || CM._configureSync.__obzerver || !file) return;
  const Base = (createRequire(file)('@langchain/core/callbacks/base') as Any).BaseCallbackHandler;
  if (!Base) return;
  const steps = new Steps(c);
  const handler = langchainHandler(c, Base, steps);
  const configure = CM._configureSync;
  const wrapped = function (this: Any, ...args: unknown[]) {
    let mgr = configure.apply(this, args);
    if (!c.api.current()) return mgr;
    if (!mgr) mgr = new CM();
    if (!mgr.handlers?.some((h: Any) => h?.name === 'obzerver')) mgr.addHandler(handler, true);
    return mgr;
  };
  (wrapped as Any).__obzerver = true;
  CM._configureSync = wrapped;
  c.api.debug('langchain: callback handler added to every run');
}

// ------------------------------------------------------------------ Mastra

let mastraCalls: Calls | null = null;

/**
 * Mastra's exporter for Obzerver: add it to your Mastra instance's observability config and agents, workflows and
 * tool calls show as spans in the request that ran them, with their model calls under them.
 *
 *   import { Observability } from '@mastra/observability';
 *   import { obzerverExporter } from '@obzerver/plugin-llm';
 *   new Mastra({ observability: new Observability({ configs: { obzerver: { serviceName: 'my-app', exporters: [obzerverExporter()] } } }) });
 */
export function obzerverExporter(): Any {
  let steps: Steps | null = null;
  const stepsOf = () => (steps ??= mastraCalls ? new Steps(mastraCalls) : null);
  const handle = (event: Any): void => {
    const st = stepsOf();
    const s = event?.exportedSpan;
    if (!st || !s || s.isEvent) return;
    const c = mastraCalls!;
    const id = String(s.id), parent = s.parentSpanId ?? null;
    const type = String(s.type ?? '');
    if (event.type === 'span_started') {
      // Mastra names spans like "agent run: 'support'"; entityName is the name the app gave ("Support").
      const name = String(s.entityName ?? s.entityId ?? s.name ?? type);
      if (type === 'agent_run') st.start(id, parent, `agent ${name}`, 'agent', { framework: 'mastra', input: textAttr(c, s.input) });
      else if (type === 'workflow_run') st.start(id, parent, `workflow ${name}`, 'agent', { framework: 'mastra', input: textAttr(c, s.input) });
      else if (type === 'workflow_step') st.start(id, parent, `step ${name}`, 'function', { framework: 'mastra' });
      else if (type === 'tool_call' || type === 'mcp_tool_call') st.start(id, parent, `tool ${name}`, 'tool', { framework: 'mastra', input: textAttr(c, s.input) });
      else st.skip(id, parent);
    } else if (event.type === 'span_ended') {
      st.end(id, { output: textAttr(c, s.output) }, s.errorInfo ? String(s.errorInfo.message ?? 'error') : undefined);
    }
  };
  return {
    name: 'obzerver',
    exportTracingEvent: async (event: Any) => handle(event),
    onTracingEvent: (event: Any) => handle(event),
    flush: async () => {}, shutdown: async () => {},
  };
}

// ------------------------------------------------------------------ set-up

export const INTEGRATIONS: Array<[string, (c: Calls) => void]> = [
  ['bedrock', (c) => c.api.onModule('@aws-sdk/client-bedrock-runtime', (exp) => patchBedrock(c, exp))],
  ['langchain', (c) => c.api.onModule('@langchain/core/callbacks/manager', (exp, file) => patchLangChain(c, exp, file), { esm: 'prefix' })],
  ['openai-agents', (c) => {
    // The Agents SDK keeps its trace provider on globalThis, so any copy of it can add the processor; loaded from the
    // app's folder only when the app has it.
    const req = createRequire(path.join(c.api.cwd ?? process.cwd(), 'noop.js'));
    let core: Any;
    try { core = req('@openai/agents-core'); } catch { return; }
    openaiAgents(c, core);
  }],
  ['mastra', (c) => { mastraCalls = c; }],
];

export type { PluginApi };
