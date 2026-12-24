// 0.32.7: tRPC 10 and 11. Every adapter (Express, Fastify, the fetch adapter Next.js route handlers use, the
// standalone server) answers through one function, resolveResponse (resolveHTTPResponse in tRPC 10). Wrapping it gives, for each request, the router
// (whose procedures are then timed one by one) and tRPC's own error callback, with no setup in the app.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { als, nowMs, Span, type Trace } from '../context';

type Json = Record<string, any>;
type AnyFn = (...a: any[]) => any;

export type TrpcType = 'query' | 'mutation' | 'subscription';

/** One procedure a request called: its own span, and the tRPC error it ended with. */
export interface TrpcCall {
  type: TrpcType | 'unknown';
  path: string;
  span: Span | null;
  start: number;
  end: number | null;
  /** tRPC's error code (BAD_REQUEST, NOT_FOUND, INTERNAL_SERVER_ERROR…), null when it succeeded. */
  code: string | null;
  /** What was thrown: the app's own error when tRPC wrapped it (its stack points at the app's code). */
  error: unknown;
}

export interface TrpcRequest { calls: TrpcCall[] }

/** HTTP statuses tRPC answers each error code with (its getHTTPStatusCodeFromError). */
const STATUS: Record<string, number> = {
  PARSE_ERROR: 400, BAD_REQUEST: 400, UNAUTHORIZED: 401, PAYMENT_REQUIRED: 402, FORBIDDEN: 403, NOT_FOUND: 404,
  METHOD_NOT_SUPPORTED: 405, TIMEOUT: 408, CONFLICT: 409, PRECONDITION_FAILED: 412, PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415, UNPROCESSABLE_CONTENT: 422, TOO_MANY_REQUESTS: 429, CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_SERVER_ERROR: 500, NOT_IMPLEMENTED: 501, BAD_GATEWAY: 502, SERVICE_UNAVAILABLE: 503, GATEWAY_TIMEOUT: 504,
};
export const trpcStatus = (code: string | null): number => (code ? STATUS[code] ?? 500 : 200);

const trpcOf = (trace: Trace): TrpcRequest | null => (trace as Trace & { trpc?: TrpcRequest | null }).trpc ?? null;

/** tRPC's error code, and the error behind it: TRPCError wraps what a procedure threw in `cause`. */
function describe(err: unknown): { code: string; error: unknown } {
  const e = err as Json | null;
  const isTrpc = !!e && typeof e === 'object' && (e.name === 'TRPCError' || (typeof e.code === 'string' && e.code in STATUS));
  const code = isTrpc ? String(e!.code) : 'INTERNAL_SERVER_ERROR';
  const cause = isTrpc ? e!.cause : null;
  return { code, error: cause instanceof Error ? cause : err };
}

const WRAPPED = new WeakSet<AnyFn>();
const SCANNED = new WeakMap<object, number>();

/** Time each procedure of a router (its flat record of procedures by path, and those its lazy routers load later). */
function wrapRouter(router: Json | undefined): void {
  const def = router?._def as Json | undefined;
  const procs = def?.procedures as Record<string, AnyFn> | undefined;
  if (!procs || typeof procs !== 'object') return;
  const keys = Object.keys(procs);
  if (SCANNED.get(procs) === keys.length) return;
  for (const k of keys) {
    const fn = procs[k];
    if (typeof fn !== 'function' || WRAPPED.has(fn)) continue;
    const w = wrapProcedure(fn, k);
    try { procs[k] = w; } catch { /* a frozen record: leave it */ }
  }
  SCANNED.set(procs, keys.length);
  // Lazy routers (v11) add their procedures to the record when first called.
  const lazy = def!.lazy as Record<string, Json> | undefined;
  if (lazy) for (const l of Object.values(lazy)) {
    if (!l || typeof l.load !== 'function' || WRAPPED.has(l.load)) continue;
    const load = l.load as AnyFn;
    const w = async function (this: unknown, ...a: unknown[]) { const out = await load.apply(this, a); wrapRouter(router); return out; };
    WRAPPED.add(w);
    try { l.load = w; } catch { /* leave it */ }
  }
}

function wrapProcedure(fn: AnyFn, key: string): AnyFn {
  const w = function (this: unknown, opts: Json) {
    const store = als.getStore();
    if (!store || store.trace.finished) return fn.call(this, opts);
    const trace = store.trace;
    const type = (opts?.type ?? (fn as AnyFn & { _def?: Json })._def?.type ?? 'query') as TrpcType;
    const procedure = String(opts?.path ?? key);
    const span = new Span(trace, `${type.toUpperCase()} ${procedure}`, 'trpc', store.span ? store.span.id : null, { type, procedure });
    const req = trpcOf(trace);
    const call: TrpcCall | null = req ? { type, path: procedure, span, start: span.start, end: null, code: null, error: null } : null;
    if (call) req!.calls.push(call);
    const done = () => { span.finish(); if (call) call.end = span.end; };
    const failed = (e: unknown) => {
      const d = describe(e);
      if (call) { call.code = d.code; call.error = d.error; }
      // A client error (bad input, not found, unauthorized) is the procedure answering, not failing.
      if (trpcStatus(d.code) >= 500) span.fail(d.error);
      span.setAttr('code', d.code);
      done();
    };
    return als.run({ trace, span }, () => {
      let out: unknown;
      try { out = fn.call(this, opts); } catch (e) { failed(e); throw e; }
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
        return (out as Promise<unknown>).then((v) => { done(); return v; }, (e: unknown) => { failed(e); throw e; });
      }
      done();
      return out;
    });
  };
  // A procedure is a function with its definition on it (`_def`): the wrapper carries the same properties.
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(fn))) {
    if (k === 'length' || k === 'name' || k === 'prototype') continue;
    try { Object.defineProperty(w, k, d); } catch { /* skip */ }
  }
  WRAPPED.add(w);
  return w;
}

/** tRPC's onError: the error of a call that never reached its procedure (an unknown path, a bad batch) too. */
function noteError(req: TrpcRequest, e: Json): void {
  const p = typeof e?.path === 'string' ? e.path : null;
  const d = describe(e?.error);
  // The same procedure can run twice in one batch: the first one without an error yet.
  const call = req.calls.find((c) => c.path === p && !c.code) ?? req.calls.find((c) => c.path === p);
  if (call) { if (!call.code) { call.code = d.code; call.error = d.error; } return; }
  const t = nowMs();
  req.calls.push({ type: (['query', 'mutation', 'subscription'].includes(e?.type) ? e.type : 'unknown') as TrpcCall['type'], path: p ?? '(unknown)', span: null, start: t, end: t, code: d.code, error: d.error });
}

function wrapResolveResponse(original: AnyFn): AnyFn {
  const w = function (this: unknown, opts: Json) {
    const store = als.getStore();
    if (!store || store.trace.finished || store.trace.kind !== 'http' || !opts || typeof opts !== 'object' || !opts.router) return original.call(this, opts);
    const trace = store.trace as Trace & { trpc?: TrpcRequest | null };
    const req = trace.trpc ?? (trace.trpc = { calls: [] });
    try { wrapRouter(opts.router); } catch { /* time nothing, still answer */ }
    const onError = opts.onError as AnyFn | undefined;
    const next = { ...opts, onError(this: unknown, e: Json) { try { noteError(req, e); } catch { /* keep going */ } return onError?.call(this, e); } };
    return original.call(this, next);
  };
  (w as AnyFn & { __obzerver?: boolean }).__obzerver = true;
  return w;
}

/** Replace a loaded chunk's exports (getters) with a plain copy whose listed functions are wrapped. */
function swapExports(file: string, wrap: Record<string, (fn: AnyFn) => AnyFn>): boolean {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require(file);
  const mod = require.cache[file];
  const exp = mod?.exports as Json | undefined;
  if (!mod || !exp) return false;
  if (exp.__obzerver) return true;
  const names = Object.keys(wrap).filter((k) => typeof exp[k] === 'function');
  if (!names.length) return false;
  // tRPC 10 assigns its exports plainly: wrap them in place, so files that already took the module see them too.
  const writable = names.every((k) => { const d = Object.getOwnPropertyDescriptor(exp, k); return !!d && 'value' in d && d.writable; });
  if (writable) { for (const k of names) exp[k] = wrap[k](exp[k]); Object.defineProperty(exp, '__obzerver', { value: true }); return true; }
  const copy: Json = {};
  for (const k of Object.keys(exp)) copy[k] = exp[k];
  for (const k of names) copy[k] = wrap[k](exp[k]);
  copy.__obzerver = true;
  mod.exports = copy;
  return true;
}

/** t.router(): every procedure of a router is timed from the start, so calls made on the server (createCaller, a
 *  server component calling a procedure) are steps too, not only calls that came in over HTTP. */
const wrapRouterFactory = (factory: AnyFn): AnyFn => function (this: unknown, ...a: unknown[]) {
  const create = factory.apply(this, a) as AnyFn;
  return function (this: unknown, ...b: unknown[]) { const router = create.apply(this, b); try { wrapRouter(router); } catch { /* keep the router */ } return router; };
};
/** createCallerFactory()(router): a router merged or built elsewhere is timed when a caller is made for it. */
const wrapCallerFactory = (factory: AnyFn): AnyFn => function (this: unknown, ...a: unknown[]) {
  const inner = factory.apply(this, a) as AnyFn;
  return function (this: unknown, router: Json, ...b: unknown[]) { try { wrapRouter(router); } catch { /* keep going */ } return inner.call(this, router, ...b); };
};

/**
 * Patch the copy of @trpc/server whose entry is `entry` (dist/index.cjs), before the entry itself loads: its parts
 * reach each other through shared chunks whose exports are getters, so a chunk's cached exports are replaced with a
 * plain copy carrying the wrapped functions, and every file loaded after this gets them. resolveResponse (every
 * adapter answers through it) gives each request its router and tRPC's error callback; the router factories time
 * procedures however they are called.
 */
export function patchTrpc(entry: string): boolean {
  const dist = path.dirname(entry);
  let files: string[];
  try { files = fs.readdirSync(dist); } catch { return false; }
  let ok = false;
  for (const f of files) {
    const file = path.join(dist, f);
    try {
      if (/^resolveResponse-[\w-]+\.c?js$/.test(f)) ok = swapExports(file, { resolveResponse: wrapResolveResponse }) || ok;
      else if (/^asyncGeneratorDelegate-[\w-]+\.c?js$/.test(f)) swapExports(file, { createRouterFactory: wrapRouterFactory, createCallerFactory: wrapCallerFactory });
      // tRPC 10: the same parts under other names.
      else if (/^resolveHTTPResponse-[\w-]+\.js$/.test(f)) ok = swapExports(file, { resolveHTTPResponse: wrapResolveResponse }) || ok;
      else if (/^config-[\w-]+\.js$/.test(f)) swapExports(file, { createRouterFactory: wrapRouterFactory, createCallerFactory: wrapCallerFactory });
    } catch { /* another build: skip */ }
  }
  return ok;
}
