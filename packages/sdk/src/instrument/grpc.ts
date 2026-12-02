/**
 * @grpc/grpc-js, with no setup.
 *
 * Server: every method an app registers (addService) runs as its own trace, named GRPC package.Service/Method,
 * for all four call styles. The status code is the one the call ended with: the callback's error, an 'error' emitted
 * on a stream, or CANCELLED when the client went away. Messages each way are counted; a traceparent in the
 * call's metadata continues the caller's trace.
 *
 * Client: every call (all four styles) is an outbound span to the channel's target, ended by the call's final status,
 * with a traceparent added to its metadata so the server's trace joins this one.
 */
import { als, startSpan, traceparentFor, type Trace } from '../context';
import type { AgentHooks } from '../agent-types';
import { GRPC_CODES, grpcHttpStatus } from '../grpc-codes';

const kPatched = Symbol.for('obzerver.grpc.patched');
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };
type CallType = 'unary' | 'serverStream' | 'clientStream' | 'bidi';
const UNKNOWN = 2;
const CANCELLED = 1;

const codeOf = (err: unknown): number => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'number' && c >= 0 && c <= 16 ? c : UNKNOWN;
};
const firstMeta = (call: any, key: string): unknown => {
  try { return call?.metadata?.get?.(key)?.[0]; } catch { return undefined; }
};

/** Wrap one registered server method so it runs as a trace and reports how it ended. */
function wrapHandler(agent: AgentHooks, path: string, type: CallType, handler: AnyFn): AnyFn {
  const wrapped: AnyFn = function (this: unknown, call: any, callback?: AnyFn) {
    let trace: Trace | null = null;
    try { trace = agent.startRpc(path, firstMeta(call, 'traceparent')); } catch { trace = null; }
    if (!trace) return handler.call(this, call, callback);
    const t = trace;
    let messagesIn = type === 'unary' || type === 'serverStream' ? 1 : 0;
    let messagesOut = 0;
    let done = false;
    const end = (code: number, err?: unknown) => {
      if (done) return;
      done = true;
      agent.finishRpc(t, { code, err, type, messagesIn, messagesOut, request: type === 'unary' || type === 'serverStream' ? call?.request : undefined });
    };
    try {
      call?.once?.('cancelled', () => end(CANCELLED));
      if (type === 'clientStream' || type === 'bidi') {
        const push = call.push;
        if (typeof push === 'function') call.push = function (chunk: unknown, ...rest: unknown[]) { if (chunk !== null) messagesIn++; return push.call(this, chunk, ...rest); };
      }
      if (type === 'serverStream' || type === 'bidi') {
        const write = call.write;
        if (typeof write === 'function') call.write = function (...args: unknown[]) { messagesOut++; return write.apply(this, args); };
        // grpc-js sends an 'error' emitted on the stream as the call's status, then ends it.
        let failure: unknown = null;
        call.on('error', (e: unknown) => { failure = e; });
        call.once('finish', () => end(failure ? codeOf(failure) : 0, failure ?? undefined));
      }
    } catch { /* never break the call */ }
    let cb = callback;
    if (typeof callback === 'function' && (type === 'unary' || type === 'clientStream')) {
      cb = function (this: unknown, err: unknown, ...rest: unknown[]) {
        if (!err) messagesOut++;
        end(err ? codeOf(err) : 0, err || undefined);
        return callback.call(this, err, ...rest);
      };
    }
    return als.run({ trace: t, span: t.root }, () => {
      try {
        return handler.call(this, call, cb);
      } catch (e) {
        end(codeOf(e), e);
        throw e;
      }
    });
  };
  wrapped[kPatched] = true;
  return wrapped;
}

/** The host:port a client talks to, from the channel's target (dns:host:port, ipv4:..., unix:...). */
function targetOf(client: any): string {
  try {
    const t = String(client.getChannel().getTarget());
    return t.replace(/^(dns|ipv4|ipv6|unix|xds):(\/\/[^/]*\/)?/, '').replace(/^\/+/, '') || 'grpc';
  } catch { return 'grpc'; }
}

/**
 * A client interceptor for one call: a span to the client's target, opened when the call starts (in the caller's
 * context), traceparent added to its metadata, ended by the call's final status.
 */
function tracingInterceptor(agent: AgentHooks, InterceptingCall: any, client: unknown): AnyFn {
  return function obzerverGrpcClient(options: any, nextCall: AnyFn) {
    const store = als.getStore();
    const path = String(options?.method_definition?.path ?? '');
    const host = targetOf(client);
    const span = store ? startSpan(`GRPC ${host}`, 'http', { host, url: path, method: 'GRPC', rpc: 'grpc' }) : null;
    return new InterceptingCall(nextCall(options), {
      start(metadata: any, _listener: unknown, next: AnyFn) {
        if (span && store) {
          try { if (!metadata.get('traceparent')?.length) metadata.set('traceparent', traceparentFor(store.trace, span)); } catch { /* keep going */ }
        }
        next(metadata, {
          onReceiveStatus(status: { code?: number; details?: string }, nextStatus: AnyFn) {
            if (span) {
              try {
                const code = typeof status?.code === 'number' ? status.code : UNKNOWN;
                span.attrs.rpcCode = code;
                span.attrs.status = grpcHttpStatus(code);
                if (grpcHttpStatus(code) >= 500) span.fail(`gRPC ${GRPC_CODES[code] ?? code}${status?.details ? `: ${status.details}` : ''}`);
              } catch { /* keep going */ }
              span.finish();
            }
            nextStatus(status);
          },
        });
      },
    });
  };
}

/** The client's own interceptors and providers (kept under private symbols; the first two arrays its constructor sets). */
function clientInterceptors(client: object): { interceptors: unknown[]; providers: unknown[] } {
  const arrays = Object.getOwnPropertySymbols(client).map((k) => (client as Record<symbol, unknown>)[k]).filter(Array.isArray) as unknown[][];
  return { interceptors: arrays[0] ?? [], providers: arrays[1] ?? [] };
}

/**
 * grpc-js's generated clients call its request functions as captured at load time, but those look up the call's
 * options through the client each time: that's where the interceptor goes in. A call's own interceptors replace the
 * client's, so the client's are carried along; with interceptor providers in play the call is left as it is.
 */
function withInterceptor(agent: AgentHooks, InterceptingCall: unknown, client: object, out: { options?: any }): void {
  if (!als.getStore()) return;
  const opts = (out.options = { ...(out.options || {}) });
  if (opts.interceptor_providers?.length) return;
  let base: unknown[] = opts.interceptors?.length ? opts.interceptors : [];
  if (!base.length) {
    const own = clientInterceptors(client);
    if (own.providers.length) return;
    base = own.interceptors;
  }
  opts.interceptors = [tracingInterceptor(agent, InterceptingCall, client), ...base];
}

export function patchGrpc(grpc: unknown, agent: AgentHooks): boolean {
  const mod = grpc as { Server?: { prototype?: Record<string, AnyFn> }; Client?: { prototype?: Record<string, AnyFn> } };
  const server = mod?.Server?.prototype;
  const client = mod?.Client?.prototype;
  if (!server || typeof server.register !== 'function') return false;
  if (server.register[kPatched]) return true;

  const register = server.register;
  server.register = function (this: unknown, name: string, handler: AnyFn, serialize: unknown, deserialize: unknown, type: CallType) {
    const h = typeof handler === 'function' && !handler[kPatched] ? wrapHandler(agent, String(name), type, handler) : handler;
    return register.call(this, name, h, serialize, deserialize, type);
  };
  server.register[kPatched] = true;

  const InterceptingCall = (grpc as { InterceptingCall?: unknown }).InterceptingCall;
  if (client && InterceptingCall) {
    for (const name of ['checkOptionalUnaryResponseArguments', 'checkMetadataAndOptions']) {
      const orig = client[name];
      if (typeof orig !== 'function' || orig[kPatched]) continue;
      const wrapped: AnyFn = function (this: object, ...args: unknown[]) {
        const out = orig.apply(this, args);
        try { if (out && typeof out === 'object') withInterceptor(agent, InterceptingCall, this, out); } catch { /* the call goes on untraced */ }
        return out;
      };
      wrapped[kPatched] = true;
      client[name] = wrapped;
    }
  }
  return true;
}
