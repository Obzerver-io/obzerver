'use strict';
const http = require('node:http');
const https = require('node:https');
const { als, runSpan, startSpan, traceparentFor } = require('../context');

const kTrace = Symbol.for('tracebeam.trace');
const kPatched = Symbol.for('tracebeam.patched');

/**
 * Every incoming request on any http/https server gets its own trace and async
 * context. Frameworks (Express, Fastify) only enrich it with route templates,
 * handler spans and errors, so plain `http.createServer` apps are traced too.
 */
function patchServers(agent) {
  for (const Server of [http.Server, https.Server]) {
    const proto = Server.prototype;
    if (Object.prototype.hasOwnProperty.call(proto, 'emit') && proto.emit[kPatched]) continue;
    const orig = proto.emit;
    const emit = function (event, req, res) {
      if (event !== 'request' || !req || !res || req[kTrace] !== undefined) return orig.apply(this, arguments);
      let trace = null;
      try { trace = agent.startHttp(req, res); } catch (e) { agent.debug('startHttp failed', e); }
      req[kTrace] = trace;
      if (!trace) return orig.apply(this, arguments);
      return als.run({ trace, span: trace.root }, () => orig.apply(this, arguments));
    };
    emit[kPatched] = true;
    proto.emit = emit;
  }
}

function describeClientRequest(req) {
  let host = req.host || (typeof req.getHeader === 'function' && req.getHeader('host')) || 'unknown';
  host = String(host).replace(/:(80|443)$/, '');
  const path = String(req.path || '/').split('?')[0];
  return { host, path, method: req.method || 'GET', protocol: req.protocol || 'http:' };
}

function wrapRequestFn(agent, mod, name) {
  const orig = mod[name];
  if (!orig || orig[kPatched]) return;
  const wrapped = function () {
    const store = als.getStore();
    if (!store || !store.trace || store.trace.finished) return orig.apply(this, arguments);
    // Skip the SDK's own traffic (it uses the unpatched request anyway, belt and braces).
    for (const a of arguments) {
      if (a && typeof a === 'object' && a.headers && (a.headers['x-tracebeam-internal'] || a.headers['X-Tracebeam-Internal'])) return orig.apply(this, arguments);
    }
    const span = startSpan('http', 'http');
    let req;
    try {
      req = orig.apply(this, arguments);
    } catch (e) {
      if (span) span.fail(e).finish();
      throw e;
    }
    if (!span) return req;
    try {
      const d = describeClientRequest(req);
      span.name = `${d.method} ${d.host}`;
      span.attrs = { host: d.host, url: `${d.protocol}//${d.host}${agent.redactor.string(d.path)}`, method: d.method };
      if (!req.headersSent && typeof req.setHeader === 'function' && !req.getHeader('traceparent')) {
        req.setHeader('traceparent', traceparentFor(store.trace, span));
      }
    } catch { /* headers may already be flushed */ }
    req.once('response', (res) => {
      span.attrs.status = res.statusCode;
      if (res.statusCode >= 500) span.fail(`HTTP ${res.statusCode}`);
      const done = () => span.finish();
      res.once('end', done);
      res.once('close', done);
      res.once('error', done);
    });
    req.once('error', (e) => span.fail(e).finish());
    req.once('close', () => setImmediate(() => span.finish()));
    return req;
  };
  wrapped[kPatched] = true;
  mod[name] = wrapped;
}

function patchClients(agent) {
  wrapRequestFn(agent, http, 'request');
  wrapRequestFn(agent, https, 'request');
  // http.get calls the module-internal request, so wrap it explicitly.
  for (const mod of [http, https]) {
    if (mod.get[kPatched]) continue;
    const get = function () { const r = mod.request.apply(this, arguments); r.end(); return r; };
    get[kPatched] = true;
    mod.get = get;
  }
}

function patchFetch(agent) {
  const orig = globalThis.fetch;
  if (typeof orig !== 'function' || orig[kPatched]) return;
  const wrapped = function fetch(input, init) {
    const store = als.getStore();
    if (!store || !store.trace || store.trace.finished) return orig.apply(this, arguments);
    let url;
    let method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
    try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url); } catch { return orig.apply(this, arguments); }
    method = String(method).toUpperCase();
    const host = url.host;
    return runSpan(`${method} ${host}`, 'http', () => {
      const span = als.getStore().span;
      span.attrs = { host, url: `${url.protocol}//${host}${agent.redactor.string(url.pathname)}`, method };
      const headers = new Headers((init && init.headers) || (input && typeof input === 'object' && input.headers) || undefined);
      if (!headers.has('traceparent')) headers.set('traceparent', traceparentFor(store.trace, span));
      return orig.call(this, input, { ...(init || {}), headers }).then((res) => {
        span.attrs.status = res.status;
        if (res.status >= 500) span.fail(`HTTP ${res.status}`);
        return res;
      });
    });
  };
  wrapped[kPatched] = true;
  globalThis.fetch = wrapped;
}

module.exports = { patchServers, patchClients, patchFetch, kTrace };
