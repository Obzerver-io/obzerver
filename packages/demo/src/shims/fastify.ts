// Enough of Fastify for the Obzerver server to run in the browser: routes with :params, hooks
// (async or with a `done` callback), encapsulated register(), inject(), and hijacked replies
// streamed as Server-Sent Events. Requests come from the Mock Service Worker handler.

type Hook = (req: Req, reply: Reply, ...rest: any[]) => any;
type Handler = (req: Req, reply: Reply) => any;
type HookName = 'onRequest' | 'preParsing' | 'preValidation' | 'preHandler' | 'onSend' | 'onResponse' | 'onClose' | 'onError';

interface Route { method: string; re: RegExp; keys: string[]; handler: Handler; scope: Scope }

export interface Req {
  method: string; url: string; headers: Record<string, string>; query: Record<string, string | string[]>;
  params: Record<string, string>; body: unknown; ip: string; ips: string[]; protocol: string; hostname: string;
  raw: { on: () => void; headers: Record<string, string> }; routeOptions: { url: string }; [k: string]: unknown;
}

export interface InjectResult {
  statusCode: number; headers: Record<string, string>; body: string; payload: string;
  /** Set when the handler hijacked the reply (Server-Sent Events). */
  stream: ReadableStream<Uint8Array> | null;
  json<T = unknown>(): T;
}

class Reply {
  statusCode = 200;
  sent = false;
  hijacked = false;
  private _headers: Record<string, string> = {};
  payload: string | null = null;
  private resolve!: () => void;
  readonly done = new Promise<void>((r) => { this.resolve = r; });
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  stream: ReadableStream<Uint8Array> | null = null;
  private closeHandlers: (() => void)[] = [];

  readonly raw = {
    writableEnded: false,
    headersSent: false,
    on: (ev: string, fn: () => void) => { if (ev === 'close') this.closeHandlers.push(fn); return this.raw; },
    setHeader: (k: string, v: string) => { this._headers[k.toLowerCase()] = String(v); },
    writeHead: (code: number, headers: Record<string, string> = {}) => {
      this.statusCode = code;
      for (const [k, v] of Object.entries(headers)) this._headers[k.toLowerCase()] = String(v);
      this.raw.headersSent = true;
      this.openStream();
    },
    write: (chunk: string | Uint8Array) => {
      this.openStream();
      try { this.controller!.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk); } catch { /* reader gone */ }
      return true;
    },
    end: (chunk?: string) => {
      if (chunk) this.raw.write(chunk);
      this.raw.writableEnded = true;
      try { this.controller?.close(); } catch { /* closed */ }
    },
  };

  private openStream() {
    if (this.stream) return;
    this.stream = new ReadableStream<Uint8Array>({
      start: (c) => { this.controller = c; },
      cancel: () => { this.raw.writableEnded = true; for (const f of this.closeHandlers) f(); },
    });
    this.sent = true;
    this.resolve();
  }

  code(n: number) { this.statusCode = n; return this; }
  status(n: number) { return this.code(n); }
  header(k: string, v: string | number) { this._headers[k.toLowerCase()] = String(v); return this; }
  headers(h: Record<string, string>) { for (const [k, v] of Object.entries(h)) this.header(k, v); return this; }
  getHeader(k: string) { return this._headers[k.toLowerCase()]; }
  getHeaders() { return { ...this._headers }; }
  type(t: string) { return this.header('content-type', t); }
  redirect(a: string | number, b?: string) { const [code, url] = typeof a === 'number' ? [a, b!] : [302, a]; return this.code(code).header('location', url).send(''); }
  hijack() { this.hijacked = true; return this; }
  send(payload?: unknown) {
    if (this.sent) return this;
    if (payload === undefined || payload === null) this.payload = '';
    else if (typeof payload === 'string') { this.payload = payload; this._headers['content-type'] ??= 'text/plain; charset=utf-8'; }
    else if (payload instanceof Uint8Array) { this.payload = new TextDecoder().decode(payload); }
    else { this.payload = JSON.stringify(payload); this._headers['content-type'] ??= 'application/json; charset=utf-8'; }
    this.sent = true;
    this.resolve();
    return this;
  }
  sendFile() { return this.code(404).send({ error: 'not found' }); }
  allHeaders() { return this._headers; }
}

class Scope {
  readonly hooks: Partial<Record<HookName, Hook[]>> = {};
  readonly parent: Scope | null;
  constructor(parent: Scope | null) { this.parent = parent; }
  chain(name: HookName): Hook[] { return [...(this.parent?.chain(name) ?? []), ...(this.hooks[name] ?? [])]; }
}

/** Runs a hook in either style: async, or with a `done` callback as its last argument. */
function runHook(fn: Hook, req: Req, reply: Reply, extra: unknown[] = []): Promise<unknown> {
  const arity = 2 + extra.length;
  if (fn.length > arity) {
    return new Promise((resolve, reject) => {
      try {
        const r = fn(req, reply, ...extra, (err?: Error, v?: unknown) => (err ? reject(err) : resolve(v)));
        if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(resolve, reject);
        else if (reply.sent) resolve(undefined);
      } catch (e) { reject(e); }
    });
  }
  return Promise.resolve(fn(req, reply, ...extra));
}

class App {
  readonly routes: Route[];
  readonly root: App;
  private notFound: Handler | null = null;
  readonly scope: Scope;
  constructor(scope: Scope, root?: App, routes?: Route[]) {
    this.scope = scope;
    this.routes = routes ?? [];
    this.root = root ?? this;
  }

  private add(method: string, path: string, a: Handler | object, b?: Handler) {
    const handler = (typeof a === 'function' ? a : b) as Handler;
    const keys: string[] = [];
    const re = new RegExp(`^${path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\/\*$/, '/(?<wild>.*)').replace(/:([A-Za-z0-9_]+)/g, (_m, k: string) => { keys.push(k); return '([^/]+)'; })}$`);
    this.routes.push({ method, re, keys, handler, scope: this.scope });
    return this;
  }
  get(p: string, a: Handler | object, b?: Handler) { this.add('GET', p, a, b); return this.add('HEAD', p, a, b); }
  post(p: string, a: Handler | object, b?: Handler) { return this.add('POST', p, a, b); }
  put(p: string, a: Handler | object, b?: Handler) { return this.add('PUT', p, a, b); }
  patch(p: string, a: Handler | object, b?: Handler) { return this.add('PATCH', p, a, b); }
  delete(p: string, a: Handler | object, b?: Handler) { return this.add('DELETE', p, a, b); }
  addHook(name: HookName, fn: Hook) { (this.scope.hooks[name] ??= []).push(fn); return this; }
  async register(plugin: (scope: App, opts: unknown) => unknown, opts?: unknown) {
    const child = new App(new Scope(this.scope), this.root, this.routes);
    await plugin(child, opts ?? {});
    return this;
  }
  addContentTypeParser() { return this; }
  setNotFoundHandler(fn: Handler) { this.root.notFound = fn; return this; }
  setErrorHandler() { return this; }
  decorate(k: string, v: unknown) { (this as any)[k] = v; return this; }
  decorateRequest() { return this; }
  decorateReply() { return this; }
  async ready() { return this; }
  async listen() { return 'browser'; }
  async close() { for (const h of this.scope.chain('onClose')) await h(this as never, undefined as never); }
  get log() { return { info: () => {}, warn: () => {}, error: (...a: unknown[]) => console.error(...a), debug: () => {} }; }

  /** Handle one request, like Fastify's light-my-request. */
  async inject(o: { method?: string; url: string; headers?: Record<string, string>; payload?: unknown; body?: unknown }): Promise<InjectResult> {
    const method = (o.method || 'GET').toUpperCase();
    const url = new URL(o.url, 'http://obzerver.demo');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers || {})) headers[k.toLowerCase()] = String(v);
    const query: Record<string, string | string[]> = {};
    for (const [k, v] of url.searchParams) { const cur = query[k]; query[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v]; }
    let body = o.payload ?? o.body;
    if (typeof body === 'string' && body && (headers['content-type'] || '').includes('json')) { try { body = JSON.parse(body); } catch { /* keep text */ } }
    const req: Req = {
      method, url: url.pathname + url.search, headers, query, params: {}, body: body === '' ? undefined : body,
      ip: '127.0.0.1', ips: ['127.0.0.1'], protocol: 'https', hostname: url.host, raw: { on: () => {}, headers }, routeOptions: { url: url.pathname },
    };
    const reply = new Reply();
    const route = this.routes.find((r) => r.method === method && r.re.test(url.pathname));
    try {
      if (!route) {
        if (this.root.notFound) await runHook(this.root.notFound as Hook, req, reply);
        else reply.code(404).send({ error: 'not found', message: `Route ${method}:${url.pathname} not found` });
      } else {
        const m = route.re.exec(url.pathname)!;
        route.keys.forEach((k, i) => { req.params[k] = decodeURIComponent(m[i + 1]); });
        if (m.groups?.wild !== undefined) req.params['*'] = m.groups.wild;
        req.routeOptions = { url: url.pathname };
        await this.run(route, req, reply);
      }
    } catch (e) {
      const err = e as Error & { statusCode?: number };
      if (!reply.sent) reply.code(err.statusCode ?? 500).send({ error: err.message || 'Internal Server Error', statusCode: err.statusCode ?? 500 });
    }
    await reply.done;
    const payload = reply.payload ?? '';
    return {
      statusCode: reply.statusCode, headers: reply.allHeaders(), body: payload, payload,
      stream: reply.stream, json: <T>() => JSON.parse(payload) as T,
    };
  }

  private async run(route: Route, req: Req, reply: Reply) {
    for (const h of route.scope.chain('onRequest')) { await runHook(h, req, reply); if (reply.sent) return; }
    for (const h of route.scope.chain('preParsing')) { await runHook(h, req, reply, [null]); if (reply.sent) return; }
    for (const h of [...route.scope.chain('preValidation'), ...route.scope.chain('preHandler')]) { await runHook(h, req, reply); if (reply.sent) return; }
    // A hijacked reply (Server-Sent Events) streams while the handler is still running.
    const p = Promise.resolve().then(() => route.handler(req, reply));
    await Promise.race([p, reply.done]);
    if (reply.hijacked || reply.stream) { p.catch((e: Error) => { reply.raw.write(`data: ${JSON.stringify({ type: 'error', message: e.message })}\n\n`); reply.raw.end(); }); return; }
    const out = await p;
    if (!reply.sent) reply.send(out);
  }
}

export type FastifyInstance = App;
export type FastifyRequest = Req;
export type FastifyReply = Reply;

export default function Fastify(_opts?: unknown): App {
  return new App(new Scope(null));
}
