import * as http from 'node:http';
import * as https from 'node:https';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { als, runSpan, startSpan, traceparentFor } from '../context';
import { kTrace, type AgentHooks, type TracedRequest } from '../agent-types';
import { normalizeSql, summarizeSql, insideDbSpan } from './db';
import { neonQueryOf } from './drivers';
import { llmTargetOf, recordOf, applyResponse, StreamReader, errorOf, contentFor, secretsIn, type LlmTarget, type LlmRecord } from './llm';

const kPatched = Symbol.for('obzerver.patched');
type Patchable = Function & { [kPatched]?: boolean };

/**
 * Every incoming request on any http/https server gets its own trace and async
 * context. Frameworks (Express, Fastify) only enrich it with route templates,
 * handler spans and errors, so plain `http.createServer` apps are traced too.
 */
export function patchServers(agent: AgentHooks): void {
  for (const Server of [http.Server, https.Server]) {
    const proto = Server.prototype as unknown as { emit: Patchable };
    if (Object.prototype.hasOwnProperty.call(proto, 'emit') && proto.emit[kPatched]) continue;
    const orig = proto.emit as (...a: unknown[]) => boolean;
    const emit = function (this: unknown, event: string | symbol, req?: TracedRequest, res?: ServerResponse): boolean {
      // eslint-disable-next-line prefer-rest-params
      const args = arguments as unknown as unknown[];
      if (event !== 'request' || !req || !res || req[kTrace] !== undefined) return orig.apply(this, args);
      let trace = null;
      try { trace = agent.startHttp(req, res); } catch (e) { agent.debug('startHttp failed', e); }
      req[kTrace] = trace;
      if (!trace) return orig.apply(this, args);
      return als.run({ trace, span: trace.root }, () => orig.apply(this, args));
    } as Patchable;
    emit[kPatched] = true;
    proto.emit = emit;
  }
}

function describeClientRequest(req: ClientRequest): { host: string; path: string; method: string; protocol: string } {
  let host = String(req.host || req.getHeader('host') || 'unknown');
  host = host.replace(/:(80|443)$/, '');
  return { host, path: String(req.path || '/').split('?')[0], method: req.method || 'GET', protocol: req.protocol || 'http:' };
}

type RequestFn = typeof http.request;

function wrapRequestFn(agent: AgentHooks, mod: { request: RequestFn }): void {
  const orig = mod.request as RequestFn & Patchable;
  if (orig[kPatched]) return;
  const wrapped = function (this: unknown, ...args: unknown[]): ClientRequest {
    const call = () => (orig as (...a: unknown[]) => ClientRequest).apply(this, args);
    const store = als.getStore();
    if (!store || store.trace.finished) return call();
    for (const a of args) {
      const h = a && typeof a === 'object' ? (a as { headers?: Record<string, unknown> }).headers : undefined;
      if (h && (h['x-obzerver-internal'] || h['X-Obzerver-Internal'])) return call();
    }
    const span = startSpan('http', 'http');
    let req: ClientRequest;
    try {
      req = call();
    } catch (e) {
      span?.fail(e).finish();
      throw e;
    }
    if (!span) return req;
    try {
      const d = describeClientRequest(req);
      span.name = `${d.method} ${d.host}`;
      span.attrs = { host: d.host, url: `${d.protocol}//${d.host}${agent.redactor.string(d.path)}`, method: d.method };
      if (!req.headersSent && !req.getHeader('traceparent')) req.setHeader('traceparent', traceparentFor(store.trace, span));
    } catch { /* headers may already be flushed */ }
    req.once('response', (res: IncomingMessage) => {
      span.attrs.status = res.statusCode;
      if ((res.statusCode ?? 0) >= 500) span.fail(`HTTP ${res.statusCode}`);
      const done = () => span.finish();
      res.once('end', done);
      res.once('close', done);
      res.once('error', done);
    });
    req.once('error', (e: Error) => span.fail(e).finish());
    req.once('close', () => setImmediate(() => span.finish()));
    return req;
  } as unknown as RequestFn & Patchable;
  wrapped[kPatched] = true;
  mod.request = wrapped;
}

export function patchClients(agent: AgentHooks): void {
  wrapRequestFn(agent, http as unknown as { request: RequestFn });
  wrapRequestFn(agent, https as unknown as { request: RequestFn });
  // http.get calls the module-internal request, so route it through the wrapper.
  for (const mod of [http, https] as unknown as Array<{ request: RequestFn; get: RequestFn & Patchable }>) {
    if (mod.get[kPatched]) continue;
    const get = function (this: unknown, ...args: unknown[]): ClientRequest {
      const r = (mod.request as (...a: unknown[]) => ClientRequest).apply(this, args);
      r.end();
      return r;
    } as unknown as RequestFn & Patchable;
    get[kPatched] = true;
    mod.get = get;
  }
}

export function patchFetch(agent: AgentHooks): void {
  const orig = globalThis.fetch as typeof fetch & Patchable;
  if (typeof orig !== 'function' || orig[kPatched]) return;
  const wrapped = function fetch(this: unknown, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const store = als.getStore();
    let url: URL;
    try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url); } catch { return orig.call(this, input, init); }
    const method = String(init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    // 0.23.0: an LLM call is recorded inside a trace or not (its usage counts either way).
    const llm = agent.options.instrument.llm ? llmTargetOf(url, method) : null;
    if (llm) return llmFetch(agent, orig, this, input, init, url, llm);
    if (!store || store.trace.finished || !agent.options.instrument.fetch) return orig.call(this, input, init);
    const host = url.host;
    // Neon's serverless driver over HTTP: the call is a SQL query, recorded as one.
    const neon = agent.options.instrument.neon ? neonQueryOf(init?.headers, init?.body) : null;
    if (neon) {
      if (insideDbSpan()) return orig.call(this, input, init);
      const norm = normalizeSql(neon.sql, 'postgres');
      return runSpan(neon.batch > 1 ? `BATCH ${neon.batch} · ${summarizeSql(norm)}` : summarizeSql(norm), 'db', () => {
        const span = als.getStore()!.span!;
        return orig.call(this, input, init).then(async (res: Response) => {
          try {
            const j = await res.clone().json() as { rows?: unknown[]; rowCount?: number; message?: string; results?: Array<{ rows?: unknown[] }> };
            if (!res.ok) span.fail(j?.message || `HTTP ${res.status}`);
            else if (Array.isArray(j?.rows)) span.attrs.rows = typeof j.rowCount === 'number' && !j.rows.length ? j.rowCount : j.rows.length;
            else if (Array.isArray(j?.results)) span.attrs.rows = j.results.reduce((n, r) => n + (Array.isArray(r?.rows) ? r.rows.length : 0), 0);
          } catch { if (!res.ok) span.fail(`HTTP ${res.status}`); }
          return res;
        });
      }, { system: 'postgres', statement: norm, host, driver: 'neon', ...(neon.batch > 1 ? { batch: neon.batch } : {}) });
    }
    return runSpan(`${method} ${host}`, 'http', () => {
      const span = als.getStore()!.span!;
      span.attrs = { host, url: `${url.protocol}//${host}${agent.redactor.string(url.pathname)}`, method };
      const headers = new Headers(init?.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined));
      if (!headers.has('traceparent')) headers.set('traceparent', traceparentFor(store.trace, span));
      return orig.call(this, input, { ...(init || {}), headers }).then((res: Response) => {
        span.attrs.status = res.status;
        if (res.status >= 500) span.fail(`HTTP ${res.status}`);
        return res;
      });
    });
  } as typeof fetch & Patchable;
  wrapped[kPatched] = true;
  globalThis.fetch = wrapped;
}

/** An LLM call: a span when it runs in a trace, and a usage record either way. */
function llmFetch(agent: AgentHooks, orig: typeof fetch, self: unknown, input: string | URL | Request, init: RequestInit | undefined, url: URL, t: LlmTarget): Promise<Response> {
  const r: LlmRecord = recordOf(t, init?.body);
  if (url.pathname.endsWith(':streamGenerateContent') || url.searchParams.get('alt') === 'sse') r.stream = true;
  const store = als.getStore();
  const inTrace = !!store && !store.trace.finished;
  const op = r.api === 'embeddings' ? 'embeddings' : 'chat';
  const span = inTrace ? startSpan(`${op} ${r.model ?? t.provider}`, 'llm') : null;
  const started = Date.now();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - started;
    if (span) {
      if (r.responseModel && !r.model) span.name = `${op} ${r.responseModel}`;
      const content = agent.options.llm.captureContent && r.messages ? contentFor(r, agent.redactor, agent.options.llm.maxContentChars) : null;
      span.attrs = {
        provider: r.provider, model: r.model ?? r.responseModel, ...(r.responseModel && r.responseModel !== r.model ? { responseModel: r.responseModel } : {}), api: r.api, stream: r.stream,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens,
        ...(r.estimated ? { estimated: true } : {}), finishReason: r.finishReason, toolCalls: r.toolCalls, ttftMs: r.ttftMs, status: r.status,
        settings: r.settings, tools: r.tools,
        ...(content ? { messages: content.messages, output: content.output, ...(content.truncated ? { truncated: true } : {}) } : {}),
      };
      if (r.error) span.fail(r.error);
      span.finish();
    }
    // 0.23.2: a secret sent to the provider (or coming back from it) is a leak, reported to Secrets.
    if (agent.options.llm.detectSecrets) {
      try {
        const found = secretsIn(r, agent.redactor, agent.options.llm.captureContent);
        const where = (sample: string) => ({ logger: r.model ?? r.responseModel ?? r.provider, level: null, operation: inTrace ? store!.trace.name : null, traceId: inTrace ? store!.trace.traceId : null, sample });
        if (found.prompt) agent.reportSecrets(found.prompt.rules, 'llm-prompt', where(found.prompt.sample));
        if (found.response) agent.reportSecrets(found.response.rules, 'llm-response', where(found.response.sample));
      } catch (e) { agent.debug('llm secret scan failed', e); }
    }
    try {
      agent.transport?.push('llm', {
        ts: started, durationMs, traceId: inTrace ? store!.trace.traceId : null, spanId: span?.id ?? null, operation: inTrace ? store!.trace.name : null,
        provider: r.provider, api: r.api, model: r.model, responseModel: r.responseModel, stream: r.stream,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, reasoningTokens: r.reasoningTokens,
        estimated: r.estimated, finishReason: r.finishReason, toolCalls: r.toolCalls, ttftMs: r.ttftMs, status: r.status, error: r.error,
        userId: inTrace ? store!.trace.userId : null, tenantId: inTrace ? store!.trace.tenantId : null,
      });
    } catch (e) { agent.debug('llm record failed', e); }
  };
  const call = () => orig.call(self, input, init).then(async (res: Response) => {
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
  return span && store ? als.run({ trace: store.trace, span }, call) : call();
}

export { kTrace };
