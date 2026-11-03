import { als, Span, isThenable } from '../context';
import { kTrace, type AgentHooks, type TracedRequest } from '../agent-types';

const kDone = Symbol.for('tracebeam.fastify.done');
const kWrapped = Symbol.for('tracebeam.fastify.wrapped');

type Handler = ((this: unknown, request: FastifyRequestLike, reply: unknown) => unknown) & { [kWrapped]?: boolean };

interface FastifyRequestLike {
  raw: TracedRequest;
  routeOptions?: { url?: string };
  routerPath?: string;
  user?: Record<string, unknown>;
  body?: unknown;
}

interface RouteOptionsLike { method: string | string[]; url: string; handler: Handler }

type Done = (err?: Error) => void;

/** The subset of a Fastify instance this module touches. */
export interface FastifyLike {
  version?: string;
  addHook(name: 'onRoute', fn: (opts: RouteOptionsLike) => void): unknown;
  addHook(name: 'onRequest', fn: (req: FastifyRequestLike, reply: unknown, done: Done) => void): unknown;
  addHook(name: 'onError', fn: (req: FastifyRequestLike, reply: unknown, err: unknown, done: Done) => void): unknown;
  [kDone]?: boolean;
}

function wrapRouteHandler(handler: Handler, routeOpts: RouteOptionsLike): Handler {
  if (typeof handler !== 'function' || handler[kWrapped]) return handler;
  const method = Array.isArray(routeOpts.method) ? routeOpts.method.join('|') : routeOpts.method;
  const name = (handler.name || '').replace(/^bound /, '');
  const spanName = name && name !== 'handler' && name !== 'anonymous' ? name : `${method} ${routeOpts.url} handler`;
  const w: Handler = function (this: unknown, request, reply) {
    const trace = request.raw && request.raw[kTrace];
    if (!trace || trace.finished) return handler.call(this, request, reply);
    // Everything before the handler: hooks, body parsing, validation.
    const pre = new Span(trace, 'hooks & validation', 'middleware', trace.root.id);
    pre.start = trace.root.start;
    pre.finish();
    if (pre.duration < 0.2) trace.spans.splice(trace.spans.indexOf(pre), 1);
    const span = new Span(trace, spanName, 'handler', trace.root.id);
    let ended = false;
    const end = (err?: unknown): void => { if (ended) return; ended = true; if (err) span.fail(err); span.finish(); };
    trace.openSpans.push(end);
    return als.run({ trace, span }, () => {
      let out: unknown;
      try {
        out = handler.call(this, request, reply);
      } catch (e) {
        end(e);
        throw e;
      }
      if (isThenable(out)) return Promise.resolve(out).then((v) => { end(); return v; }, (e: unknown) => { end(e); throw e; });
      return out;
    });
  };
  w[kWrapped] = true;
  return w;
}

/** Instrument one Fastify instance (idempotent). */
export function instrumentFastify(agent: AgentHooks, fastify: unknown): void {
  const f = fastify as FastifyLike;
  if (!f || f[kDone] || typeof f.addHook !== 'function') return;
  f[kDone] = true;
  agent.frameworks.add(`fastify@${(f.version || '').split('.')[0] || '?'}`);

  f.addHook('onRoute', (routeOpts) => {
    routeOpts.handler = wrapRouteHandler(routeOpts.handler, routeOpts);
  });

  f.addHook('onRequest', (request, _reply, done) => {
    const trace = request.raw && request.raw[kTrace];
    if (trace) {
      const url = request.routeOptions?.url || request.routerPath;
      if (url) trace.route = url;
      trace.frameworkRequest = request;
    }
    done();
  });

  f.addHook('onError', (request, _reply, error, done) => {
    const trace = request.raw && request.raw[kTrace];
    if (trace) agent.recordRequestError(trace, error);
    done();
  });
}

export type FastifyPlugin = ((instance: unknown, opts: unknown, done: Done) => void) & Record<symbol, unknown>;

/** Fastify plugin form: `app.register(tracebeam.fastify)` (not encapsulated). */
export function fastifyPlugin(agentGetter: () => AgentHooks | null): FastifyPlugin {
  const plugin = function tracebeamFastify(instance: unknown, _opts: unknown, done: Done): void {
    const agent = agentGetter();
    if (agent) instrumentFastify(agent, instance);
    done();
  } as FastifyPlugin;
  plugin[Symbol.for('skip-override')] = true;
  plugin[Symbol.for('fastify.display-name')] = 'tracebeam';
  plugin[Symbol.for('plugin-meta')] = { name: 'tracebeam', fastify: '>=4' };
  return plugin;
}
