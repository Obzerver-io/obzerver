import { als, Span, isThenable } from '../context';
import { kTrace, type AgentHooks, type TracedRequest } from '../agent-types';

const kWrapped = Symbol.for('obzerver.express.wrapped');
const kDone = Symbol.for('obzerver.express.done');
const SKIP_NAMES = new Set(['query', 'expressInit']);
const METHODS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all'] as const;

type Next = (err?: unknown) => void;
type AnyFn = ((...a: any[]) => unknown) & { [kWrapped]?: boolean; handle?: unknown; stack?: unknown; set?: unknown };

interface ExpressReq extends TracedRequest { route?: { path?: unknown }; baseUrl?: string }
interface ExpressRes { headersSent: boolean; writableEnded: boolean }

interface WrapInfo {
  route: boolean;
  isHandler?: boolean;
  method?: string;
  path?: string;
  errorHandler?: boolean;
}

interface ExpressModule {
  Router?: AnyFn & { prototype?: Record<string, unknown> } & Record<string, unknown>;
  Route?: { prototype: Record<string, unknown> };
  [kDone]?: boolean;
}

const cleanName = (fn: AnyFn): string => (fn.name || '').replace(/^bound /, '');

/**
 * Wrap one middleware/handler so it records a span, captures the route template
 * and any error passed to next() or thrown. Arity is preserved exactly because
 * Express decides error-handler vs normal handler from fn.length.
 */
function wrapHandler(agent: AgentHooks, fn: AnyFn, info: WrapInfo, handlesPromises: boolean): AnyFn {
  if (fn[kWrapped] || fn.handle || fn.stack || fn.set) return fn;
  const name = cleanName(fn);
  if (SKIP_NAMES.has(name)) return fn;

  const invoke = (self: unknown, args: unknown[], req: ExpressReq, res: ExpressRes, next: Next): unknown => {
    const trace = req && req[kTrace];
    if (!trace || trace.finished || typeof next !== 'function') return fn.apply(self, typeof next === 'function' ? [...args, next] : args);
    if (info.route && req.route && typeof req.route.path === 'string') trace.route = `${req.baseUrl || ''}${req.route.path}` || '/';
    const spanName = name || (info.isHandler ? `${(info.method || '').toUpperCase()} ${trace.route || info.path || ''} handler` : 'anonymous middleware');
    const span = new Span(trace, spanName, info.isHandler ? 'handler' : 'middleware', trace.root.id, info.errorHandler ? { errorHandler: true } : undefined);
    let ended = false;
    const end = (err?: unknown): void => {
      if (ended) return;
      ended = true;
      if (err) span.fail(err);
      span.finish();
    };
    trace.openSpans.push(end);
    // Until it calls next(), this layer may be the one answering (0.32.3: a 404 it sends is the app's, not "no route").
    trace.answering.add(span);
    const wrappedNext: Next = function (this: unknown, err?: unknown) {
      trace.answering.delete(span);
      const isErr = !!err && err !== 'route' && err !== 'router';
      if (isErr) agent.recordRequestError(trace, err);
      end(isErr ? err : null);
      // eslint-disable-next-line prefer-rest-params
      const a = arguments as unknown as unknown[];
      return als.run({ trace, span: trace.root }, () => next.apply(this, a as [unknown?]));
    };
    return als.run({ trace, span }, () => {
      let out: unknown;
      try {
        out = fn.apply(self, [...args, wrappedNext]);
      } catch (e) {
        trace.answering.delete(span);
        agent.recordRequestError(trace, e);
        end(e);
        throw e;
      }
      if (isThenable(out)) {
        out.then(
          () => { if (res.headersSent || res.writableEnded) end(); },
          (e: unknown) => {
            agent.recordRequestError(trace, e);
            end(e);
            // Express 4 does not handle rejected promises: keep the original
            // unhandled-rejection behaviour instead of silently swallowing it.
            if (!handlesPromises) void Promise.reject(e);
          },
        );
      }
      return out;
    });
  };

  const w: AnyFn = fn.length === 4
    ? function (this: unknown, err: unknown, req: ExpressReq, res: ExpressRes, next: Next) { return invoke(this, [err, req, res], req, res, next); }
    : function (this: unknown, req: ExpressReq, res: ExpressRes, next: Next) { return invoke(this, [req, res], req, res, next); };
  Object.defineProperty(w, 'name', { value: name || 'anonymous' });
  w[kWrapped] = true;
  return w;
}

function wrapArgs(agent: AgentHooks, args: ArrayLike<unknown>, info: WrapInfo, handlesPromises: boolean): unknown[] {
  const flat = (Array.from(args) as unknown[]).flat(Infinity);
  const fns = flat.filter((a): a is AnyFn => typeof a === 'function');
  const last = fns[fns.length - 1];
  return flat.map((a) => {
    if (typeof a !== 'function') return a;
    // On a route, everything before the final function is route-level middleware.
    const fn = a as AnyFn;
    return wrapHandler(agent, fn, { ...info, isHandler: info.route && fn === last, errorHandler: fn.length === 4 }, handlesPromises);
  });
}

function expressMajor(agent: AgentHooks, express: ExpressModule): number {
  let major = 4;
  try {
    const pkgPath = require.resolve('express/package.json', { paths: [agent.cwd] });
    major = Number((require(pkgPath) as { version: string }).version.split('.')[0]) || 4;
  } catch { /* default */ }
  if (typeof express.Router?.prototype?.use === 'function') major = Math.max(major, 5);
  return major;
}

/** Instrument the express module (idempotent): every Router and Route created from it. */
export function instrumentExpress(agent: AgentHooks, express: unknown): void {
  const ex = express as ExpressModule;
  if (!ex || ex[kDone]) return;
  const major = expressMajor(agent, ex);
  const handlesPromises = major >= 5;

  const RouterProto = (typeof ex.Router?.prototype?.use === 'function' ? ex.Router.prototype : ex.Router) as Record<string, unknown> | undefined;
  if (RouterProto && typeof RouterProto.use === 'function') {
    const origUse = RouterProto.use as AnyFn;
    RouterProto.use = function (this: unknown, ...args: unknown[]) {
      const first = args[0];
      const p = typeof first === 'string' || first instanceof RegExp ? String(first) : undefined;
      return origUse.apply(this, wrapArgs(agent, args, { route: false, path: p }, handlesPromises));
    };
  }

  const RouteProto = ex.Route?.prototype;
  if (RouteProto) {
    for (const m of METHODS) {
      const orig = RouteProto[m];
      if (typeof orig !== 'function') continue;
      RouteProto[m] = function (this: { path?: string }, ...args: unknown[]) {
        return (orig as AnyFn).apply(this, wrapArgs(agent, args, { route: true, method: m === 'all' ? 'ALL' : m, path: this.path }, handlesPromises));
      };
    }
  }
  ex[kDone] = true;
  agent.frameworks.add(`express@${major}`);
}
