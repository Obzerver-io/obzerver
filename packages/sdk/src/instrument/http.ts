import * as http from 'node:http';
import * as https from 'node:https';
import * as dc from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import { als, runSpan, startSpan, traceparentFor, type Span } from '../context';
import { kTrace, type AgentHooks, type TracedRequest } from '../agent-types';
import { normalizeSql, summarizeSql, insideDbSpan } from './db';
import { neonQueryOf } from './drivers';
import { fetchHooks } from '../plugins';
import { postgrestCall, postgrestCode, postgrestRows } from './supabase';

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
      span.attrs = { host: d.host, url: `${d.protocol}//${d.host}${agent.redact.traces.text(d.path)}`, method: d.method };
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

/** Set while a call made through the patched fetch is under way, so the undici channel doesn't record it again. */
const seen = new AsyncLocalStorage<true>();

export function patchFetch(agent: AgentHooks): void {
  const native = globalThis.fetch as typeof fetch & Patchable;
  if (typeof native !== 'function' || native[kPatched]) return;
  const orig = function (this: unknown, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    return als.getStore() ? seen.run(true, () => native.call(this, input, init)) : native.call(this, input, init);
  };
  const wrapped = function fetch(this: unknown, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const store = als.getStore();
    let url: URL;
    try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url); } catch { return orig.call(this, input, init); }
    const method = String(init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
    // 0.24.0: plugins see each fetch first (the LLM plugin takes LLM calls, inside a trace or not).
    if (fetchHooks.length) {
      const next = () => orig.call(this, input, init);
      for (const hook of fetchHooks) {
        let out: Promise<Response> | undefined;
        try { out = hook({ url, method, input, init, next }); } catch (e) { agent.debug('fetch hook failed', e); }
        if (out) return out;
      }
    }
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
    const headersOf = () => new Headers(init?.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined));
    // Supabase: a table read or write, recorded as the query it is.
    const rest = agent.options.instrument.supabase && url.pathname.includes('/rest/v1/') ? postgrestCall(method, url.pathname, url.search, headersOf().get('prefer')) : null;
    if (rest) {
      return runSpan(rest.name, 'db', () => {
        const span = als.getStore()!.span!;
        return orig.call(this, input, init).then(async (res: Response) => {
          span.attrs.status = res.status;
          const rows = postgrestRows(res.headers.get('content-range'));
          if (rows !== undefined) span.attrs.rows = rows;
          if (!res.ok) {
            let code = postgrestCode(res.headers.get('proxy-status'));
            let message: string | undefined;
            try { const j = await res.clone().json() as { code?: string; message?: string }; code = j?.code || code; message = j?.message; } catch { /* no JSON body */ }
            failRest(span, res.status, code, message);
          }
          return res;
        });
      }, { system: 'supabase', statement: rest.statement, table: rest.table, host });
    }
    return runSpan(`${method} ${host}`, 'http', () => {
      const span = als.getStore()!.span!;
      span.attrs = { host, url: `${url.protocol}//${host}${agent.redact.traces.text(url.pathname)}`, method };
      const headers = headersOf();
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

function failRest(span: Span, status: number, code: string | null, message?: string): void {
  if (code) span.attrs.code = code;
  span.fail([code, message].filter(Boolean).join(': ') || `HTTP ${status}`);
}

/** What undici publishes about a request (Node's own fetch is undici). */
interface UndiciRequest { origin?: string | URL; path?: string; method?: string; headers?: unknown; addHeader?(k: string, v: string): unknown }

/** Request headers as undici keeps them: `[k, v, …]` (6 and later) or `"k: v\r\n…"` (5). */
function sentHeader(headers: unknown, name: string): string | null {
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
    return null;
  }
  return typeof headers === 'string' ? new RegExp(`^${name}: ?(.*)$`, 'im').exec(headers)?.[1]?.trim() ?? null : null;
}

/** Response headers: a flat list of Buffers. */
function receivedHeader(headers: unknown, name: string): string | null {
  if (!Array.isArray(headers)) return null;
  for (let i = 0; i + 1 < headers.length; i += 2) if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
  return null;
}

let undiciSubscribed = false;
/**
 * Calls the patched fetch never sees: a client that kept its own reference to `fetch` before Obzerver started
 * (supabase-js does, in createClient()), and the `undici` package. undici announces every request it sends on a
 * diagnostics channel, in the context of the request that made it.
 */
export function subscribeUndici(agent: AgentHooks): void {
  if (undiciSubscribed) return;
  undiciSubscribed = true;
  const spans = new WeakMap<object, { span: Span; rest: boolean }>();
  dc.subscribe('undici:request:create', (msg) => {
    try {
      const store = als.getStore();
      if (!store || store.trace.finished || seen.getStore() || insideDbSpan()) return;
      const open = store.span;
      if (open && open.end === null && open.kind === 'llm') return; // the LLM call this request is
      const req = (msg as { request: UndiciRequest }).request;
      if (sentHeader(req.headers, 'x-obzerver-internal')) return;
      const url = new URL(String(req.path || '/'), String(req.origin));
      const method = String(req.method || 'GET').toUpperCase();
      const rest = agent.options.instrument.supabase ? postgrestCall(method, url.pathname, url.search, sentHeader(req.headers, 'prefer')) : null;
      const span = rest
        ? startSpan(rest.name, 'db', { system: 'supabase', statement: rest.statement, table: rest.table, host: url.host })
        : startSpan(`${method} ${url.host}`, 'http', { host: url.host, url: `${url.protocol}//${url.host}${agent.redact.traces.text(url.pathname)}`, method });
      if (!span) return;
      spans.set(req, { span, rest: !!rest });
      if (!rest && !sentHeader(req.headers, 'traceparent')) req.addHeader?.('traceparent', traceparentFor(store.trace, span));
    } catch (e) { agent.debug('undici request not recorded', e); }
  });
  dc.subscribe('undici:request:headers', (msg) => {
    const { request, response } = msg as { request: object; response: { statusCode: number; headers: unknown } };
    const s = spans.get(request);
    if (!s) return;
    const status = response.statusCode;
    s.span.attrs.status = status;
    if (s.rest) {
      const rows = postgrestRows(receivedHeader(response.headers, 'content-range'));
      if (rows !== undefined) s.span.attrs.rows = rows;
      if (status >= 400) failRest(s.span, status, postgrestCode(receivedHeader(response.headers, 'proxy-status')));
    } else if (status >= 500) s.span.fail(`HTTP ${status}`);
    s.span.finish();
  });
  dc.subscribe('undici:request:error', (msg) => {
    const { request, error } = msg as { request: object; error: unknown };
    const s = spans.get(request);
    if (s && s.span.end === null) s.span.fail(error).finish();
  });
}

export { kTrace };
