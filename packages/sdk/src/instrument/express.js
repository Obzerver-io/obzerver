'use strict';
const { als, Span } = require('../context');
const { kTrace } = require('./http');

const kWrapped = Symbol.for('tracebeam.express.wrapped');
const kDone = Symbol.for('tracebeam.express.done');
const SKIP_NAMES = new Set(['query', 'expressInit']);
const METHODS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all'];

function cleanName(fn) {
  const n = (fn && fn.name) || '';
  return n.replace(/^bound /, '');
}

/**
 * Wrap one middleware/handler so it records a span, captures the route template
 * and any error passed to next() or thrown. Arity is preserved exactly because
 * Express decides error-handler vs normal handler from fn.length.
 */
function wrapHandler(agent, fn, info, handlesPromises) {
  if (typeof fn !== 'function' || fn[kWrapped] || fn.handle || fn.stack || fn.set) return fn;
  const name = cleanName(fn);
  if (SKIP_NAMES.has(name)) return fn;

  const invoke = function (self, args, req, res, next) {
    const trace = req && req[kTrace];
    if (!trace || trace.finished || typeof next !== 'function') return fn.apply(self, typeof next === 'function' ? [...args, next] : args);
    if (info.route && req.route && typeof req.route.path === 'string') {
      trace.route = `${req.baseUrl || ''}${req.route.path}` || '/';
    }
    const spanName = name || (info.isHandler ? `${info.method.toUpperCase()} ${trace.route || info.path || ''} handler` : 'anonymous middleware');
    const span = new Span(trace, spanName, info.isHandler ? 'handler' : 'middleware', trace.root.id, info.errorHandler ? { errorHandler: true } : undefined);
    let ended = false;
    const end = (err) => {
      if (ended) return;
      ended = true;
      if (err) span.fail(err);
      span.finish();
    };
    trace.openSpans.push(end);
    const wrappedNext = function (err) {
      const isErr = err && err !== 'route' && err !== 'router';
      if (isErr) agent.recordRequestError(trace, err);
      end(isErr ? err : null);
      return als.run({ trace, span: trace.root }, () => next.apply(this, arguments));
    };
    return als.run({ trace, span }, () => {
      let out;
      try {
        out = fn.apply(self, [...args, wrappedNext]);
      } catch (e) {
        agent.recordRequestError(trace, e);
        end(e);
        throw e;
      }
      if (out && typeof out.then === 'function') {
        out.then(
          () => { if (res.headersSent || res.writableEnded) end(); },
          (e) => {
            agent.recordRequestError(trace, e);
            end(e);
            // Express 4 does not handle rejected promises: keep the original
            // unhandled-rejection behaviour instead of silently swallowing it.
            if (!handlesPromises) Promise.reject(e);
          },
        );
      }
      return out;
    });
  };

  let w;
  if (fn.length === 4) {
    w = function (err, req, res, next) { return invoke(this, [err, req, res], req, res, next); };
  } else {
    w = function (req, res, next) { return invoke(this, [req, res], req, res, next); };
  }
  Object.defineProperty(w, 'name', { value: name || 'anonymous' });
  w[kWrapped] = true;
  return w;
}

function wrapArgs(agent, args, info, handlesPromises) {
  const flat = Array.prototype.flat.call(Array.from(args), Infinity);
  const fns = flat.filter((a) => typeof a === 'function');
  const last = fns[fns.length - 1];
  return flat.map((a) => {
    if (typeof a !== 'function') return a;
    // On a route, everything before the final function is route-level middleware.
    const isHandler = info.route && a === last;
    return wrapHandler(agent, a, { ...info, isHandler, errorHandler: a.length === 4 }, handlesPromises);
  });
}

function instrumentExpress(agent, express) {
  if (!express || express[kDone]) return express;
  let major = 4;
  try { major = Number(require(require.resolve('express/package.json', { paths: [agent.cwd] })).version.split('.')[0]) || 4; } catch { /* default */ }
  if (express.Router && express.Router.prototype && typeof express.Router.prototype.use === 'function') major = Math.max(major, 5);
  const handlesPromises = major >= 5;

  const RouterProto = express.Router && typeof express.Router.prototype?.use === 'function'
    ? express.Router.prototype
    : express.Router;
  if (RouterProto && typeof RouterProto.use === 'function') {
    const origUse = RouterProto.use;
    RouterProto.use = function () {
      let path;
      if (typeof arguments[0] === 'string' || arguments[0] instanceof RegExp) path = String(arguments[0]);
      return origUse.apply(this, wrapArgs(agent, arguments, { route: false, path }, handlesPromises));
    };
  }

  const RouteProto = express.Route && express.Route.prototype;
  if (RouteProto) {
    for (const m of METHODS) {
      const orig = RouteProto[m];
      if (typeof orig !== 'function') continue;
      RouteProto[m] = function () {
        return orig.apply(this, wrapArgs(agent, arguments, { route: true, method: m === 'all' ? 'ALL' : m, path: this.path }, handlesPromises));
      };
    }
  }
  express[kDone] = true;
  agent.frameworks.add(`express@${major}`);
  return express;
}

module.exports = { instrumentExpress };
