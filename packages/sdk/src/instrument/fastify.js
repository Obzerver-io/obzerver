'use strict';
const { als, Span } = require('../context');
const { kTrace } = require('./http');

const kDone = Symbol.for('tracebeam.fastify.done');
const kWrapped = Symbol.for('tracebeam.fastify.wrapped');

function cleanName(fn) {
  const n = (fn && fn.name) || '';
  return n.replace(/^bound /, '');
}

function wrapRouteHandler(agent, handler, routeOpts) {
  if (typeof handler !== 'function' || handler[kWrapped]) return handler;
  const method = Array.isArray(routeOpts.method) ? routeOpts.method.join('|') : routeOpts.method;
  const name = cleanName(handler);
  const spanName = name && name !== 'handler' && name !== 'anonymous' ? name : `${method} ${routeOpts.url} handler`;
  const w = function (request, reply) {
    const trace = request.raw && request.raw[kTrace];
    if (!trace || trace.finished) return handler.apply(this, arguments);
    // Everything before the handler: hooks, body parsing, validation.
    const pre = new Span(trace, 'hooks & validation', 'middleware', trace.root.id);
    pre.start = trace.root.start;
    pre.finish();
    if (pre.duration < 0.2) trace.spans.splice(trace.spans.indexOf(pre), 1);
    const span = new Span(trace, spanName, 'handler', trace.root.id);
    let ended = false;
    const end = (err) => { if (ended) return; ended = true; if (err) span.fail(err); span.finish(); };
    trace.openSpans.push(end);
    return als.run({ trace, span }, () => {
      let out;
      try {
        out = handler.apply(this, arguments);
      } catch (e) {
        end(e);
        throw e;
      }
      if (out && typeof out.then === 'function') {
        return out.then((v) => { end(); return v; }, (e) => { end(e); throw e; });
      }
      return out;
    });
  };
  w[kWrapped] = true;
  return w;
}

/** Instrument one Fastify instance (idempotent). Usable as a plugin too. */
function instrumentFastify(agent, fastify) {
  if (!fastify || fastify[kDone] || typeof fastify.addHook !== 'function') return;
  fastify[kDone] = true;
  agent.frameworks.add(`fastify@${(fastify.version || '').split('.')[0] || '?'}`);

  fastify.addHook('onRoute', (routeOpts) => {
    routeOpts.handler = wrapRouteHandler(agent, routeOpts.handler, routeOpts);
  });

  fastify.addHook('onRequest', (request, reply, done) => {
    const trace = request.raw && request.raw[kTrace];
    if (trace) {
      const url = (request.routeOptions && request.routeOptions.url) || request.routerPath || (reply.context && reply.context.config && reply.context.config.url);
      if (url) trace.route = url;
      trace.frameworkRequest = request;
    }
    done();
  });

  fastify.addHook('onError', (request, reply, error, done) => {
    const trace = request.raw && request.raw[kTrace];
    if (trace) agent.recordRequestError(trace, error);
    done();
  });
}

/** Fastify plugin form: `app.register(tracebeam.fastify)` (not encapsulated). */
function fastifyPlugin(agentGetter) {
  const plugin = function tracebeamFastify(fastify, _opts, done) {
    const agent = agentGetter();
    if (agent) instrumentFastify(agent, fastify);
    done();
  };
  plugin[Symbol.for('skip-override')] = true;
  plugin[Symbol.for('fastify.display-name')] = 'tracebeam';
  plugin[Symbol.for('plugin-meta')] = { name: 'tracebeam', fastify: '>=4' };
  return plugin;
}

module.exports = { instrumentFastify, fastifyPlugin };
