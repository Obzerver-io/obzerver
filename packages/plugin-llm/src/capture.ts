// LLM calls (0.23.0). Every LLM SDK talks to its provider over fetch: OpenAI's and Anthropic's SDKs, Google's GenAI
// SDK, and the Vercel AI SDK's providers. The fetch wrapper recognises a call by its API path (so Azure OpenAI,
// OpenRouter, Groq, Ollama and proxies count too), reads the request (model, messages, settings, tools) and the
// response (output, tool calls, tokens, why it stopped), streaming or not, and records it: a span in the trace, with
// the conversation when content capture is on (secrets masked first), and a usage record for every call, sampled or
// not, so cost is counted exactly. Prices are the server's business; the SDK only counts tokens.
import type { Redactor, Scrubber, ScrubFound } from './api';

export type LlmApi = 'chat' | 'responses' | 'completions' | 'embeddings' | 'messages' | 'generate';
export interface LlmTarget { provider: string; api: LlmApi; family: 'openai' | 'anthropic' | 'google'; model: string | null }

const HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)api\.openai\.com$/, 'openai'], [/\.openai\.azure\.com$|\.cognitiveservices\.azure\.com$/, 'azure-openai'], [/(^|\.)openrouter\.ai$/, 'openrouter'],
  [/(^|\.)api\.groq\.com$/, 'groq'], [/(^|\.)api\.mistral\.ai$/, 'mistral'], [/(^|\.)api\.deepseek\.com$/, 'deepseek'], [/(^|\.)api\.x\.ai$/, 'xai'],
  [/(^|\.)api\.together\.xyz$/, 'together'], [/(^|\.)api\.fireworks\.ai$/, 'fireworks'], [/(^|\.)api\.perplexity\.ai$/, 'perplexity'],
  [/(^|\.)api\.anthropic\.com$/, 'anthropic'], [/(^|\.)generativelanguage\.googleapis\.com$/, 'google'], [/aiplatform\.googleapis\.com$/, 'vertex'],
  [/^(localhost|127\.0\.0\.1):11434$/, 'ollama'],
];

/** Is this request an LLM call, and which kind? By path first (any host), then by host. */
export function llmTargetOf(url: URL, method: string): LlmTarget | null {
  if (method !== 'POST') return null;
  const host = url.host, p = url.pathname;
  const named = HOSTS.find(([re]) => re.test(host))?.[1];
  const g = /\/models\/([^/:]+):(generateContent|streamGenerateContent|embedContent|batchEmbedContents)$/.exec(p);
  if (g) return { provider: named ?? 'google', family: 'google', api: g[2].includes('mbed') ? 'embeddings' : 'generate', model: decodeURIComponent(g[1]) };
  if (/\/v1\/messages$/.test(p) && !/\/count_tokens$/.test(p)) return { provider: named ?? 'anthropic', family: 'anthropic', api: 'messages', model: null };
  const o = /\/(chat\/completions|responses|completions|embeddings)$/.exec(p);
  if (o) {
    const azure = /\/openai\/deployments\/([^/]+)\//.exec(p);
    return { provider: named ?? 'openai-compatible', family: 'openai', api: o[1] === 'chat/completions' ? 'chat' : o[1] as LlmApi, model: azure ? decodeURIComponent(azure[1]) : null };
  }
  return null;
}

export interface LlmMessage { role: string; content: string; toolCalls?: Array<{ name: string; args: string }>; toolCallId?: string }
export interface LlmRecord {
  provider: string; api: LlmApi; model: string | null; responseModel: string | null; stream: boolean;
  settings: Record<string, unknown>; tools: string[];
  messages: LlmMessage[] | null; output: LlmMessage | null;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  /** Tokens counted from the text, because the provider didn't say (a stream without usage). */
  estimated: boolean;
  finishReason: string | null; toolCalls: number; ttftMs: number | null; status: number | null; error: string | null;
  /** 0.24.1: the tier the provider served it on (standard, batch, flex, priority…), and Anthropic's cache writes kept
   *  for an hour (priced higher than the five-minute ones, which are the rest of cacheWriteTokens). */
  serviceTier: string | null; cacheWrite1hTokens: number | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/** The text of a content value in any provider's shape (strings, parts, blocks). */
function textOf(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return c && typeof c === 'object' && 'text' in c ? str((c as { text: unknown }).text) : '';
  return c.map((p) => {
    if (typeof p === 'string') return p;
    if (!p || typeof p !== 'object') return '';
    const o = p as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (o.type === 'image_url' || o.type === 'image' || o.type === 'input_image' || o.inlineData || o.inline_data) return '[image]';
    if (o.type === 'tool_result' || o.functionResponse) return textOf(o.content ?? (o.functionResponse as { response?: unknown })?.response);
    if (o.type === 'tool_use' || o.functionCall || o.type === 'function_call') return '';
    return '';
  }).filter(Boolean).join('\n');
}

function settingsOf(b: Record<string, unknown>, family: LlmTarget['family']): Record<string, unknown> {
  const gc = (b.generationConfig ?? b.config ?? {}) as Record<string, unknown>;
  const s: Record<string, unknown> = {
    temperature: b.temperature ?? gc.temperature, topP: b.top_p ?? gc.topP,
    maxTokens: b.max_tokens ?? b.max_completion_tokens ?? b.max_output_tokens ?? gc.maxOutputTokens,
    reasoningEffort: b.reasoning_effort ?? (b.reasoning as { effort?: unknown } | undefined)?.effort,
    thinkingBudget: (b.thinking as { budget_tokens?: unknown } | undefined)?.budget_tokens ?? (gc.thinkingConfig as { thinkingBudget?: unknown } | undefined)?.thinkingBudget,
    responseFormat: (b.response_format as { type?: unknown } | undefined)?.type ?? gc.responseMimeType,
    toolChoice: typeof b.tool_choice === 'string' ? b.tool_choice : (b.tool_choice as { type?: unknown } | undefined)?.type,
  };
  void family;
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v != null));
}

function toolsOf(b: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const t of (Array.isArray(b.tools) ? b.tools : []) as Array<Record<string, unknown>>) {
    const fn = t.function as { name?: string } | undefined;
    if (fn?.name) out.push(fn.name);
    else if (typeof t.name === 'string') out.push(t.name);
    else if (Array.isArray(t.functionDeclarations)) for (const d of t.functionDeclarations as Array<{ name?: string }>) if (d.name) out.push(d.name);
    else if (typeof t.type === 'string') out.push(t.type);
  }
  return out;
}

/** The request's conversation, in one shape: system, user, assistant (with its tool calls) and tool results. */
function messagesOf(b: Record<string, unknown>, t: LlmTarget): LlmMessage[] {
  const out: LlmMessage[] = [];
  if (t.family === 'anthropic') {
    if (b.system) out.push({ role: 'system', content: textOf(b.system) });
    for (const m of (Array.isArray(b.messages) ? b.messages : []) as Array<{ role: string; content: unknown }>) {
      const blocks = Array.isArray(m.content) ? m.content as Array<Record<string, unknown>> : [];
      const calls = blocks.filter((x) => x.type === 'tool_use').map((x) => ({ name: str(x.name), args: str(x.input) }));
      const results = blocks.filter((x) => x.type === 'tool_result');
      if (results.length) for (const r of results) out.push({ role: 'tool', content: textOf(r.content), toolCallId: str(r.tool_use_id) });
      const text = textOf(blocks.length ? blocks.filter((x) => x.type !== 'tool_result') : m.content);
      if (text || calls.length) out.push({ role: m.role, content: text, ...(calls.length ? { toolCalls: calls } : {}) });
    }
    return out;
  }
  if (t.family === 'google') {
    const sys = b.systemInstruction ?? (b.config as { systemInstruction?: unknown } | undefined)?.systemInstruction;
    if (sys) out.push({ role: 'system', content: textOf((sys as { parts?: unknown }).parts ?? sys) });
    for (const c of (Array.isArray(b.contents) ? b.contents : []) as Array<{ role?: string; parts?: Array<Record<string, unknown>> }>) {
      const parts = c.parts ?? [];
      const calls = parts.filter((p) => p.functionCall).map((p) => { const f = p.functionCall as { name?: string; args?: unknown }; return { name: str(f.name), args: str(f.args) }; });
      const resp = parts.filter((p) => p.functionResponse);
      for (const r of resp) out.push({ role: 'tool', content: str((r.functionResponse as { response?: unknown }).response), toolCallId: str((r.functionResponse as { name?: unknown }).name) });
      const text = textOf(parts.filter((p) => !p.functionResponse));
      if (text || calls.length) out.push({ role: c.role === 'model' ? 'assistant' : c.role ?? 'user', content: text, ...(calls.length ? { toolCalls: calls } : {}) });
    }
    return out;
  }
  if (t.api === 'responses') {
    if (b.instructions) out.push({ role: 'system', content: str(b.instructions) });
    if (typeof b.input === 'string') out.push({ role: 'user', content: b.input });
    for (const m of (Array.isArray(b.input) ? b.input : []) as Array<Record<string, unknown>>) {
      if (m.type === 'function_call') out.push({ role: 'assistant', content: '', toolCalls: [{ name: str(m.name), args: str(m.arguments) }] });
      else if (m.type === 'function_call_output') out.push({ role: 'tool', content: str(m.output), toolCallId: str(m.call_id) });
      else out.push({ role: str(m.role) || 'user', content: textOf(m.content) });
    }
    return out;
  }
  if (t.api === 'embeddings' || t.api === 'completions') {
    const input = b.input ?? b.prompt;
    out.push({ role: 'user', content: Array.isArray(input) ? input.map(str).join('\n') : str(input) });
    return out;
  }
  for (const m of (Array.isArray(b.messages) ? b.messages : []) as Array<Record<string, unknown>>) {
    const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : []) as Array<{ function?: { name?: string; arguments?: string } }>;
    out.push({ role: m.role === 'developer' ? 'system' : str(m.role), content: textOf(m.content),
      ...(calls.length ? { toolCalls: calls.map((c) => ({ name: str(c.function?.name), args: str(c.function?.arguments) })) } : {}),
      ...(m.tool_call_id ? { toolCallId: str(m.tool_call_id) } : {}) });
  }
  return out;
}

/** A blank record for a call, from its request body (a JSON string; anything else is counted without content). */
export function recordOf(t: LlmTarget, body: unknown): LlmRecord {
  let b: Record<string, unknown> = {};
  try {
    const text = typeof body === 'string' ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : null;
    if (text) b = JSON.parse(text) as Record<string, unknown>;
  } catch { /* not JSON */ }
  const stream = b.stream === true;
  return {
    provider: t.provider, api: t.api, model: t.model ?? (typeof b.model === 'string' ? b.model : null), responseModel: null, stream,
    settings: settingsOf(b, t.family), tools: toolsOf(b), messages: Object.keys(b).length ? messagesOf(b, t) : null, output: null,
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, estimated: false, serviceTier: null, cacheWrite1hTokens: null,
    finishReason: null, toolCalls: 0, ttftMs: null, status: null, error: null,
  };
}

// ---------------------------------------------------------------- responses

function openaiUsage(r: LlmRecord, u: Record<string, unknown> | undefined): void {
  if (!u) return;
  r.inputTokens = num(u.prompt_tokens) ?? num(u.input_tokens) ?? r.inputTokens;
  r.outputTokens = num(u.completion_tokens) ?? num(u.output_tokens) ?? r.outputTokens;
  const id = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | undefined;
  const od = (u.completion_tokens_details ?? u.output_tokens_details) as Record<string, unknown> | undefined;
  r.cacheReadTokens = num(id?.cached_tokens) ?? r.cacheReadTokens;
  r.reasoningTokens = num(od?.reasoning_tokens) ?? r.reasoningTokens;
  if (r.api === 'embeddings' && r.outputTokens == null) r.outputTokens = 0;
}

function anthropicUsage(r: LlmRecord, u: Record<string, unknown> | undefined): void {
  if (!u) return;
  // Anthropic counts cached input apart from input_tokens: inputTokens here is all of it, cache reads and writes included.
  const read = num(u.cache_read_input_tokens), write = num(u.cache_creation_input_tokens), inp = num(u.input_tokens);
  if (inp != null) r.inputTokens = inp + (read ?? 0) + (write ?? 0);
  if (read != null) r.cacheReadTokens = read;
  if (write != null) r.cacheWriteTokens = write;
  const cc = u.cache_creation as Record<string, unknown> | undefined;
  if (num(cc?.ephemeral_1h_input_tokens) != null) r.cacheWrite1hTokens = num(cc!.ephemeral_1h_input_tokens);
  if (typeof u.service_tier === 'string' && u.service_tier) r.serviceTier = u.service_tier;
  if (num(u.output_tokens) != null) r.outputTokens = num(u.output_tokens);
}

function googleUsage(r: LlmRecord, u: Record<string, unknown> | undefined): void {
  if (!u) return;
  r.inputTokens = num(u.promptTokenCount) ?? r.inputTokens;
  const out = num(u.candidatesTokenCount), thoughts = num(u.thoughtsTokenCount);
  if (out != null || thoughts != null) r.outputTokens = (out ?? 0) + (thoughts ?? 0);
  r.reasoningTokens = thoughts ?? r.reasoningTokens;
  r.cacheReadTokens = num(u.cachedContentTokenCount) ?? r.cacheReadTokens;
}

/** A complete (not streamed) response body. */
export function applyResponse(r: LlmRecord, family: LlmTarget['family'], j: Record<string, unknown>): void {
  r.responseModel = typeof j.model === 'string' ? j.model : typeof j.modelVersion === 'string' ? j.modelVersion : r.responseModel;
  if (typeof j.service_tier === 'string' && j.service_tier) r.serviceTier = j.service_tier;
  if (family === 'anthropic') {
    const blocks = (Array.isArray(j.content) ? j.content : []) as Array<Record<string, unknown>>;
    const calls = blocks.filter((x) => x.type === 'tool_use').map((x) => ({ name: str(x.name), args: str(x.input) }));
    r.output = { role: 'assistant', content: blocks.filter((x) => x.type === 'text').map((x) => str(x.text)).join(''), ...(calls.length ? { toolCalls: calls } : {}) };
    r.toolCalls = calls.length;
    r.finishReason = typeof j.stop_reason === 'string' ? j.stop_reason : null;
    anthropicUsage(r, j.usage as Record<string, unknown>);
    return;
  }
  if (family === 'google') {
    const cand = ((j.candidates as Array<Record<string, unknown>> | undefined) ?? [])[0];
    const parts = ((cand?.content as { parts?: Array<Record<string, unknown>> } | undefined)?.parts ?? []);
    const calls = parts.filter((p) => p.functionCall).map((p) => { const f = p.functionCall as { name?: string; args?: unknown }; return { name: str(f.name), args: str(f.args) }; });
    r.output = { role: 'assistant', content: parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text as string).join(''), ...(calls.length ? { toolCalls: calls } : {}) };
    r.toolCalls = calls.length;
    r.finishReason = typeof cand?.finishReason === 'string' ? cand.finishReason : r.finishReason;
    googleUsage(r, j.usageMetadata as Record<string, unknown>);
    return;
  }
  if (r.api === 'responses') {
    const items = (Array.isArray(j.output) ? j.output : []) as Array<Record<string, unknown>>;
    const calls = items.filter((x) => x.type === 'function_call').map((x) => ({ name: str(x.name), args: str(x.arguments) }));
    const text = items.filter((x) => x.type === 'message').map((x) => textOf(x.content)).join('');
    r.output = { role: 'assistant', content: text, ...(calls.length ? { toolCalls: calls } : {}) };
    r.toolCalls = calls.length;
    const inc = (j.incomplete_details as { reason?: string } | undefined)?.reason;
    r.finishReason = inc ?? (calls.length ? 'tool_calls' : typeof j.status === 'string' ? j.status : null);
    openaiUsage(r, j.usage as Record<string, unknown>);
    return;
  }
  if (r.api === 'embeddings') { openaiUsage(r, j.usage as Record<string, unknown>); return; }
  const ch = ((j.choices as Array<Record<string, unknown>> | undefined) ?? [])[0];
  const msg = (ch?.message ?? {}) as Record<string, unknown>;
  const calls = ((Array.isArray(msg.tool_calls) ? msg.tool_calls : []) as Array<{ function?: { name?: string; arguments?: string } }>).map((c) => ({ name: str(c.function?.name), args: str(c.function?.arguments) }));
  r.output = { role: 'assistant', content: r.api === 'completions' ? str(ch?.text) : textOf(msg.content), ...(calls.length ? { toolCalls: calls } : {}) };
  r.toolCalls = calls.length;
  r.finishReason = typeof ch?.finish_reason === 'string' ? ch.finish_reason : null;
  openaiUsage(r, j.usage as Record<string, unknown>);
}

/** Builds up a streamed response, event by event (server-sent events, the same for all three families). */
export class StreamReader {
  private buf = '';
  private text = '';
  private calls = new Map<string | number, { name: string; args: string }>();
  constructor(private readonly r: LlmRecord, private readonly family: LlmTarget['family'], private readonly started: number, private readonly now: () => number) {}

  private first(): void { if (this.r.ttftMs == null) this.r.ttftMs = Math.max(0, this.now() - this.started); }

  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = this.buf.slice(0, i);
      this.buf = this.buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data || data === '[DONE]') continue;
      try { this.event(JSON.parse(data) as Record<string, unknown>); } catch { /* not JSON */ }
    }
  }

  private event(e: Record<string, unknown>): void {
    const r = this.r;
    if (this.family === 'anthropic') {
      if (e.type === 'message_start') { const m = e.message as Record<string, unknown>; r.responseModel = str(m?.model) || r.responseModel; anthropicUsage(r, m?.usage as Record<string, unknown>); }
      else if (e.type === 'content_block_start') {
        const b = e.content_block as Record<string, unknown>;
        if (b?.type === 'tool_use') { this.first(); this.calls.set(Number(e.index), { name: str(b.name), args: '' }); }
      } else if (e.type === 'content_block_delta') {
        const d = e.delta as Record<string, unknown>;
        if (d?.type === 'text_delta') { this.first(); this.text += str(d.text); }
        else if (d?.type === 'input_json_delta') { const c = this.calls.get(Number(e.index)); if (c) c.args += str(d.partial_json); }
        else if (d?.type === 'thinking_delta') this.first();
      } else if (e.type === 'message_delta') {
        const d = e.delta as Record<string, unknown>;
        if (typeof d?.stop_reason === 'string') r.finishReason = d.stop_reason;
        anthropicUsage(r, e.usage as Record<string, unknown>);
      } else if (e.type === 'error') r.error = str((e.error as { message?: unknown })?.message) || 'stream error';
      return;
    }
    if (this.family === 'google') {
      const cand = ((e.candidates as Array<Record<string, unknown>> | undefined) ?? [])[0];
      for (const p of ((cand?.content as { parts?: Array<Record<string, unknown>> } | undefined)?.parts ?? [])) {
        if (typeof p.text === 'string' && !p.thought) { this.first(); this.text += p.text; }
        if (p.functionCall) { this.first(); const f = p.functionCall as { name?: string; args?: unknown }; this.calls.set(this.calls.size, { name: str(f.name), args: str(f.args) }); }
      }
      if (typeof cand?.finishReason === 'string') r.finishReason = cand.finishReason;
      if (typeof e.modelVersion === 'string') r.responseModel = e.modelVersion;
      googleUsage(r, e.usageMetadata as Record<string, unknown>);
      return;
    }
    if (r.api === 'responses') {
      const type = str(e.type);
      if (type === 'response.output_text.delta') { this.first(); this.text += str(e.delta); }
      else if (type === 'response.output_item.added' && (e.item as { type?: string })?.type === 'function_call') this.first();
      else if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
        const resp = e.response as Record<string, unknown>;
        if (resp) { const keepTtft = r.ttftMs; applyResponse(r, 'openai', resp); r.ttftMs = keepTtft; this.done = true; }
        if (type === 'response.failed') r.error = str((resp?.error as { message?: unknown })?.message) || 'response failed';
      } else if (type === 'error') r.error = str(e.message) || 'stream error';
      return;
    }
    if (typeof e.model === 'string') r.responseModel = e.model;
    if (typeof e.service_tier === 'string' && e.service_tier) r.serviceTier = e.service_tier;
    const ch = ((e.choices as Array<Record<string, unknown>> | undefined) ?? [])[0];
    const d = (ch?.delta ?? {}) as Record<string, unknown>;
    if (typeof d.content === 'string' && d.content) { this.first(); this.text += d.content; }
    if (typeof ch?.text === 'string' && ch.text) { this.first(); this.text += ch.text; }
    for (const c of (Array.isArray(d.tool_calls) ? d.tool_calls : []) as Array<{ index?: number; function?: { name?: string; arguments?: string } }>) {
      this.first();
      const k = c.index ?? this.calls.size;
      const cur = this.calls.get(k) ?? { name: '', args: '' };
      if (c.function?.name) cur.name += c.function.name;
      if (c.function?.arguments) cur.args += c.function.arguments;
      this.calls.set(k, cur);
    }
    if (typeof ch?.finish_reason === 'string') r.finishReason = ch.finish_reason;
    openaiUsage(r, e.usage as Record<string, unknown>);
  }

  private done = false;

  /** The stream ended: the output as assembled, and tokens counted from the text when the provider didn't send usage. */
  end(): void {
    if (this.buf.trim()) this.push('\n\n');
    const r = this.r;
    if (this.done && r.output) return;
    const calls = [...this.calls.values()];
    r.output = { role: 'assistant', content: this.text, ...(calls.length ? { toolCalls: calls } : {}) };
    r.toolCalls = calls.length;
    if (r.outputTokens == null && (this.text || calls.length)) { r.outputTokens = Math.ceil((this.text.length + calls.reduce((n, c) => n + c.args.length + c.name.length, 0)) / 4); r.estimated = true; }
    if (r.inputTokens == null && r.messages) { r.inputTokens = Math.ceil(r.messages.reduce((n, m) => n + m.content.length, 0) / 4); r.estimated = true; }
  }
}

/** An error response's message, in any provider's shape. */
export function errorOf(j: unknown, status: number): string {
  const e = (j as { error?: unknown } | null)?.error;
  const msg = typeof e === 'string' ? e : (e as { message?: unknown } | undefined)?.message;
  return typeof msg === 'string' && msg ? `HTTP ${status}: ${msg.slice(0, 300)}` : `HTTP ${status}`;
}

/**
 * The conversation as sent with the span: each message's text and tool call scrubbed (secrets masked, personal data
 * taken out, 0.25.1) and capped, and the whole capped at
 * maxChars (the oldest middle messages go first; the system prompt and the last messages stay).
 */
/** Secrets in what was sent to the provider and in what came back: the rules that matched, and a masked sample
 *  around the first one (only when content may be captured). At most 200k characters of each side are read. */
export function secretsIn(r: LlmRecord, redactor: Redactor, withSample: boolean): { prompt: { rules: Set<string>; sample: string } | null; response: { rules: Set<string>; sample: string } | null } {
  const scan = (texts: string[]) => {
    const rules = new Set<string>();
    let sample = '';
    let budget = 200_000;
    for (const t of texts) {
      if (budget <= 0) break;
      const part = t.length > budget ? t.slice(0, budget) : t;
      budget -= part.length;
      const before = rules.size;
      const masked = redactor.string(part, (rule) => rules.add(rule));
      if (!sample && rules.size > before && withSample) {
        const at = Math.max(0, masked.indexOf('[REDACTED]'));
        sample = (at > 120 ? '…' : '') + masked.slice(Math.max(0, at - 120), at + 160) + (masked.length > at + 160 ? '…' : '');
      }
    }
    return rules.size ? { rules, sample: sample || (withSample ? '' : '(content not captured)') } : null;
  };
  const textsOf = (m: LlmMessage) => [m.content, ...(m.toolCalls?.map((c) => c.args) ?? [])];
  return { prompt: scan((r.messages ?? []).flatMap(textsOf)), response: r.output ? scan(textsOf(r.output)) : null };
}

export function contentFor(r: LlmRecord, scrubber: Pick<Scrubber, 'text'>, maxChars: number, found?: ScrubFound): { messages: LlmMessage[]; output: LlmMessage | null; truncated: boolean } {
  const per = Math.max(500, Math.floor(maxChars / 4));
  let truncated = false;
  const clip = (s: string) => { const x = scrubber.text(s, found); if (x.length > per) { truncated = true; return `${x.slice(0, per)}… [${x.length - per} more characters]`; } return x; };
  const fix = (m: LlmMessage): LlmMessage => ({ ...m, content: clip(m.content), ...(m.toolCalls ? { toolCalls: m.toolCalls.map((c) => ({ name: c.name, args: clip(c.args) })) } : {}) });
  const messages = (r.messages ?? []).map(fix);
  const output = r.output ? fix(r.output) : null;
  const size = () => messages.reduce((n, m) => n + m.content.length + (m.toolCalls?.reduce((k, c) => k + c.args.length, 0) ?? 0), 0) + (output?.content.length ?? 0);
  const head = messages[0]?.role === 'system' ? 1 : 0;
  let dropped = 0;
  while (size() > maxChars && messages.length - head > 2) { messages.splice(head, 1); dropped++; }
  if (dropped) { messages.splice(head, 0, { role: 'note', content: `[${dropped} earlier message${dropped > 1 ? 's' : ''} left out]` }); truncated = true; }
  return { messages, output, truncated };
}
