'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const dc = require('node:diagnostics_channel');

// transport must load before http is patched so the SDK keeps raw references.
const { Transport } = require('./transport');
const ctx = require('./context');
const { createRedactor } = require('./redact');
const { buildError, statusOf } = require('./errors');
const { patchServers, patchClients, patchFetch, kTrace } = require('./instrument/http');
const { instrumentExpress } = require('./instrument/express');
const { instrumentFastify, fastifyPlugin } = require('./instrument/fastify');
const { patchPg, patchMysql2, patchIoredis } = require('./instrument/db');
const { patchConsole, pinoOptions } = require('./instrument/console');
const { RuntimeSampler, Metrics } = require('./runtime');

const SDK_VERSION = require('../package.json').version;
const { als, Trace, Span } = ctx;

const DEFAULT_CAPTURE_HEADERS = ['user-agent', 'content-type', 'accept', 'referer', 'x-request-id', 'content-length', 'origin'];

function readPackage(cwd) {
  try { return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')); } catch { return {}; }
}

function matchIgnore(rule, method, p, req) {
  if (typeof rule === 'string') return rule === p;
  if (rule instanceof RegExp) return rule.test(p);
  if (typeof rule === 'function') return !!rule(req);
  if (rule && typeof rule === 'object') {
    if (rule.method && String(rule.method).toUpperCase() !== method) return false;
    return matchIgnore(rule.path, method, p, req);
  }
  return false;
}

/** /orders/123/items/9f1c... -> /orders/:id/items/:id (only when no framework route is known) */
function normalizePath(p) {
  return p.split('/').map((seg) => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^[A-Za-z0-9_-]{20,}$/.test(seg)) return ':id';
    return seg;
  }).join('/') || '/';
}

class Agent {
  constructor(options = {}) {
    const env = process.env;
    this.cwd = options.cwd || process.cwd();
    const pkg = readPackage(this.cwd);
    this.options = {
      enabled: options.enabled ?? env.TRACEBEAM_ENABLED !== 'false',
      appKey: options.appKey || env.TRACEBEAM_KEY || env.TRACEBEAM_APP_KEY || '',
      endpoint: options.endpoint || env.TRACEBEAM_ENDPOINT || 'http://localhost:4319',
      serviceId: options.serviceId || env.TRACEBEAM_SERVICE || pkg.name || path.basename(this.cwd),
      serviceVersion: options.serviceVersion || env.TRACEBEAM_VERSION || env.GIT_SHA || env.SOURCE_VERSION || pkg.version || null,
      environment: options.environment || env.TRACEBEAM_ENV || env.NODE_ENV || 'development',
      instanceId: options.instanceId || `${os.hostname()}:${process.pid}`,
      debug: options.debug ?? env.TRACEBEAM_DEBUG === 'true',
      tracesSampleRate: options.tracesSampleRate ?? (env.TRACEBEAM_SAMPLE_RATE ? Number(env.TRACEBEAM_SAMPLE_RATE) : 1),
      flushInterval: options.flushInterval ?? 5000,
      maxTracesPerBatch: options.maxTracesPerBatch ?? 1000,
      runtimeMetricsInterval: options.runtimeMetricsInterval ?? 15000,
      forwardLogs: options.forwardLogs ?? env.TRACEBEAM_FORWARD_LOGS !== 'false',
      spanCollapse: options.spanCollapse === false ? false : { threshold: 20, keepSlowest: 3, ...(options.spanCollapse || {}) },
      sourceContext: options.sourceContext ?? { linesOfContext: 5, maxFrames: 5 },
      http: {
        ignore: ['/favicon.ico'],
        getUserId: null,
        ...(options.http || {}),
        capture: options.http && options.http.capture === false ? false : {
          headers: [], body: false, slowerThanMs: 2000, ...((options.http && options.http.capture) || {}),
        },
      },
      instrument: {
        http: true, fetch: true, express: true, fastify: true, pg: true, mysql2: true, ioredis: true, console: true,
        ...(options.instrument || {}),
      },
    };
    this.redactor = createRedactor(options.redaction);
    this.frameworks = new Set();
    this.inflight = 0;
    this.inLog = false;
    this.patched = new Set();
    this.transport = null;
  }

  log(...args) { process.stderr.write(`[tracebeam] ${args.join(' ')}\n`); }
  debug(...args) { if (this.options.debug) this.log(...args.map((a) => (a instanceof Error ? a.stack : String(a)))); }

  start() {
    const o = this.options;
    if (!o.enabled) { this.debug('disabled'); return this; }
    this.transport = new Transport({ ...o }, (m) => this.log(m));
    this.transport.meta = {
      sdk: { name: '@tracebeam/node', version: SDK_VERSION },
      service: { id: o.serviceId, version: o.serviceVersion, instance: o.instanceId, environment: o.environment, node: process.version, host: os.hostname(), pid: process.pid },
    };
    this.loadSpool();
    if (o.instrument.http) { patchServers(this); patchClients(this); }
    if (o.instrument.fetch) patchFetch(this);
    if (o.forwardLogs && o.instrument.console) patchConsole(this);
    this.hookModules();
    this.runtime = new RuntimeSampler(this, o.runtimeMetricsInterval);
    this.metrics = new Metrics(this, 10000);
    this.installProcessHooks();
    Object.defineProperty(this.transport.meta.service, 'frameworks', { get: () => [...this.frameworks], enumerable: true });
    this.debug(`started service=${o.serviceId} version=${o.serviceVersion} endpoint=${o.endpoint}`);
    if (!o.appKey) this.log('no TRACEBEAM_KEY set; sending without a key (accepted only by an open collector).');
    return this;
  }

  // ---------------------------------------------------------------- modules
  applyPatch(name, exportsObj) {
    if (!exportsObj || this.patched.has(exportsObj)) return exportsObj;
    const ins = this.options.instrument;
    try {
      if (name === 'express' && ins.express) instrumentExpress(this, exportsObj);
      else if (name === 'pg' && ins.pg) patchPg(exportsObj) && this.frameworks.add('pg');
      else if (name === 'mysql2' && ins.mysql2) patchMysql2(exportsObj) && this.frameworks.add('mysql2');
      else if (name === 'ioredis' && ins.ioredis) patchIoredis(exportsObj) && this.frameworks.add('ioredis');
      this.patched.add(exportsObj);
    } catch (e) { this.debug(`failed to instrument ${name}`, e); }
    return exportsObj;
  }

  hookModules() {
    const names = ['express', 'pg', 'mysql2', 'ioredis'];
    // Already loaded, or declared by the app: patch the shared copy now so a
    // later ESM `import` (which reuses the CommonJS cache) gets it too.
    const pkg = readPackage(this.cwd);
    const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
    for (const n of names) {
      try {
        const resolved = require.resolve(n, { paths: [this.cwd] });
        if (require.cache[resolved] || declared.has(n)) this.applyPatch(n, require(resolved));
      } catch { /* not installed */ }
    }
    // Anything required later (nested node_modules, lazy requires).
    const agent = this;
    const origLoad = Module._load;
    if (!origLoad.__tracebeam) {
      Module._load = function (request) {
        const out = origLoad.apply(this, arguments);
        if (names.includes(request)) agent.applyPatch(request, out);
        return out;
      };
      Module._load.__tracebeam = true;
    }
    // Fastify announces every instance it creates on a diagnostics channel (v4.?+/v5).
    if (this.options.instrument.fastify) {
      dc.subscribe('fastify.initialization', (msg) => { if (msg && msg.fastify) instrumentFastify(this, msg.fastify); });
    }
  }

  // ---------------------------------------------------------------- http
  startHttp(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const rawPath = String(req.url || '/').split('?')[0];
    if (req.headers['x-tracebeam-internal']) return null;
    for (const rule of this.options.http.ignore || []) if (matchIgnore(rule, method, rawPath, req)) return null;
    const remote = ctx.parseTraceparent(req.headers.traceparent);
    const sampled = remote ? remote.sampled : Math.random() < this.options.tracesSampleRate;
    const trace = new Trace({ kind: 'http', name: method, traceId: remote && remote.traceId, parentSpanId: remote && remote.parentSpanId, sampled });
    trace.method = method;
    trace.path = rawPath;
    trace.route = null;
    trace.openSpans = [];
    this.inflight++;
    const done = () => this.finishHttp(trace, req, res);
    res.once('finish', done);
    res.once('close', done);
    return trace;
  }

  recordRequestError(trace, err) {
    if (!trace || !err) return;
    if (trace.errors.some((e) => e.raw === err)) return;
    trace.errors.push({ raw: err, at: ctx.nowMs() });
  }

  finishHttp(trace, req, res) {
    if (trace.finished) return;
    trace.finished = true;
    this.inflight = Math.max(0, this.inflight - 1);
    try {
      for (const end of trace.openSpans) end();
      trace.root.finish();
      const aborted = !res.writableFinished && !res.finished;
      const status = aborted ? 499 : res.statusCode;
      const route = trace.route || (status === 404 ? null : normalizePath(trace.path));
      trace.name = `${trace.method} ${route || '(unmatched)'}`;
      const fwReq = trace.frameworkRequest || req;
      let userId = trace.userId;
      try {
        if (!userId && this.options.http.getUserId) userId = this.options.http.getUserId(fwReq);
        if (!userId && fwReq.user) userId = fwReq.user.id ?? fwReq.user.sub ?? fwReq.user.userId ?? null;
      } catch { /* user hook failed */ }
      const unhandled = status >= 500;
      const duration = trace.root.duration;
      const errorEvents = trace.errors.map((e) => this.makeErrorEvent(e.raw, trace, { status, unhandled: unhandled && (statusOf(e.raw) === undefined || statusOf(e.raw) >= 500), route: trace.name }));
      const cap = this.options.http.capture;
      let capture;
      if (cap && (unhandled || errorEvents.length || duration >= cap.slowerThanMs)) {
        const headers = {};
        for (const h of [...DEFAULT_CAPTURE_HEADERS, ...(cap.headers || [])]) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
        capture = { headers: this.redactor.value(headers), reason: unhandled ? 'failed' : errorEvents.length ? 'error' : 'slow' };
        const q = String(req.url || '').split('?')[1];
        if (q) capture.query = this.redactor.string(q).slice(0, 2000);
        if (cap.body) {
          const body = fwReq.body ?? req.body;
          if (body !== undefined) {
            const max = (cap.body && cap.body.maxBytes) || 4096;
            const s = typeof body === 'string' ? body : JSON.stringify(this.redactor.value(body));
            capture.body = s.length > max ? `${s.slice(0, max)}…` : s;
          }
        }
      }
      this.emitTrace(trace, {
        method: trace.method, route: route || '(unmatched)', path: this.redactor.string(trace.path), status,
        userId: userId != null ? String(userId) : null, unhandled, capture, errorEvents,
        slow: cap && duration >= cap.slowerThanMs,
      });
    } catch (e) { this.debug('finishHttp failed', e); }
  }

  makeErrorEvent(err, trace, { status, unhandled, route }) {
    const ev = buildError(err, { cwd: this.cwd, redactor: this.redactor, sourceOptions: this.options.sourceContext, handled: !unhandled });
    ev.handled = !unhandled;
    ev.httpStatus = status ?? null;
    ev.traceId = trace ? trace.traceId : null;
    ev.operation = route || (trace && trace.name) || null;
    ev.kind = trace ? trace.kind : 'process';
    ev.userId = trace && trace.userId ? String(trace.userId) : null;
    return ev;
  }

  // ---------------------------------------------------------------- serialization
  serializeSpans(trace) {
    const t0 = trace.root.start;
    const tEnd = trace.root.end ?? ctx.nowMs();
    const spans = trace.spans.map((s) => {
      if (s.end === null) { s.end = tEnd; s.attrs.incomplete = true; }
      return s;
    });
    // Self time = own duration minus the union of child intervals.
    const children = new Map();
    for (const s of spans) {
      if (!s.parentId) continue;
      if (!children.has(s.parentId)) children.set(s.parentId, []);
      children.get(s.parentId).push(s);
    }
    const selfOf = (s) => {
      const kids = (children.get(s.id) || []).map((c) => [Math.max(c.start, s.start), Math.min(c.end, s.end)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
      let covered = 0; let curS = -1; let curE = -1;
      for (const [a, b] of kids) {
        if (a > curE) { if (curE > curS) covered += curE - curS; curS = a; curE = b; } else curE = Math.max(curE, b);
      }
      if (curE > curS) covered += curE - curS;
      return Math.max(0, (s.end - s.start) - covered);
    };
    let out = spans.map((s) => ({
      id: s.id, parentId: s.parentId, name: s.name, kind: s.kind,
      start: +(s.start - t0).toFixed(3), duration: +(s.end - s.start).toFixed(3), self: +selfOf(s).toFixed(3),
      attrs: Object.keys(s.attrs).length ? s.attrs : undefined, error: s.error || undefined,
    }));
    const sc = this.options.spanCollapse;
    if (sc) {
      const groups = new Map();
      for (const s of out) {
        const k = `${s.parentId}|${s.name}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      }
      const drop = new Set();
      const extra = [];
      for (const list of groups.values()) {
        if (list.length <= sc.threshold) continue;
        const sorted = [...list].sort((a, b) => b.duration - a.duration);
        const rest = sorted.slice(sc.keepSlowest).filter((s) => !(children.get(s.id) || []).length);
        if (rest.length < 2) continue;
        for (const s of rest) drop.add(s.id);
        const start = Math.min(...rest.map((s) => s.start));
        const end = Math.max(...rest.map((s) => s.start + s.duration));
        extra.push({
          id: `${rest[0].id}c`, parentId: rest[0].parentId, name: rest[0].name, kind: rest[0].kind, start, duration: +(end - start).toFixed(3),
          self: +rest.reduce((n, s) => n + s.self, 0).toFixed(3), count: rest.length,
          attrs: { ...(rest[0].attrs || {}), collapsed: rest.length, totalMs: +rest.reduce((n, s) => n + s.duration, 0).toFixed(3) },
          error: rest.find((s) => s.error)?.error,
        });
      }
      if (drop.size) out = out.filter((s) => !drop.has(s.id)).concat(extra).sort((a, b) => a.start - b.start);
    }
    return out.slice(0, 2000);
  }

  emitTrace(trace, fields) {
    if (!this.transport) return;
    const duration = trace.root.duration;
    const failed = fields.unhandled || fields.failed;
    const keepSpans = trace.sampled || failed || fields.errorEvents.length || fields.slow;
    const firstErr = fields.errorEvents.find((e) => !e.handled) || fields.errorEvents[0];
    for (const ev of fields.errorEvents) this.transport.push('errors', { ...ev, ts: Math.round(trace.start), service: undefined });
    this.transport.push('traces', {
      traceId: trace.traceId,
      spanId: trace.root.id,
      parentSpanId: trace.parentSpanId,
      kind: trace.kind,
      name: trace.name,
      method: fields.method || null,
      route: fields.route || null,
      path: fields.path || null,
      status: fields.status ?? null,
      ts: Math.round(trace.start),
      duration: +duration.toFixed(3),
      userId: fields.userId || (trace.userId ? String(trace.userId) : null),
      failed: !!failed,
      errorClass: firstErr ? firstErr.class : null,
      fingerprint: firstErr ? firstErr.fingerprint : null,
      errorMessage: firstErr ? firstErr.message.slice(0, 300) : (fields.failMessage || null),
      tags: Object.keys(trace.tags).length ? this.redactor.value(trace.tags) : undefined,
      capture: fields.capture,
      queue: fields.queue || null,
      queueWait: fields.queueWait ?? null,
      attempt: fields.attempt ?? null,
      sampled: !!keepSpans,
      spans: keepSpans ? this.serializeSpans(trace) : undefined,
    });
  }

  // ---------------------------------------------------------------- jobs
  job(name, fn, opts = {}) {
    const agent = this;
    if (typeof name === 'function') { opts = fn || {}; fn = name; name = fn.name || 'job'; }
    return function tracebeamJob(...args) {
      if (!agent.transport) return fn.apply(this, args);
      const meta = typeof opts.meta === 'function' ? (opts.meta(...args) || {}) : {};
      const trace = new Trace({ kind: 'job', name: meta.name || name, sampled: Math.random() < agent.options.tracesSampleRate });
      trace.openSpans = [];
      const finish = (err) => {
        if (trace.finished) return;
        trace.finished = true;
        for (const end of trace.openSpans) end();
        if (err) trace.root.fail(err);
        trace.root.finish();
        const errorEvents = err ? [agent.makeErrorEvent(err, trace, { unhandled: true, route: trace.name })] : [];
        agent.emitTrace(trace, {
          route: trace.name, status: err ? 500 : 200, failed: !!err, errorEvents, failMessage: err ? String(err.message || err) : null,
          queue: meta.queue || opts.queue || 'default', queueWait: meta.queueWait ?? null, attempt: meta.attempt ?? 1,
          slow: false,
        });
      };
      return als.run({ trace, span: trace.root }, () => {
        let out;
        try { out = fn.apply(this, args); } catch (e) { finish(e); throw e; }
        if (out && typeof out.then === 'function') return out.then((v) => { finish(); return v; }, (e) => { finish(e); throw e; });
        finish();
        return out;
      });
    };
  }

  // ---------------------------------------------------------------- logs, errors, misc
  currentTraceId() { const t = ctx.currentTrace(); return t ? t.traceId : null; }

  recordLog(level, message, logger, attrs) {
    if (!this.transport || !this.options.forwardLogs) return;
    const store = als.getStore();
    const t = store && store.trace;
    if (t) t.logs++;
    this.transport.push('logs', {
      ts: Date.now(), level, message: this.redactor.string(String(message)).slice(0, 8000), logger: logger || null,
      traceId: t ? t.traceId : null, spanId: store && store.span ? store.span.id : null,
      attrs: attrs ? this.redactor.value(attrs) : undefined,
    });
  }

  captureError(err, extra = {}) {
    if (!this.transport || !err) return;
    const t = ctx.currentTrace();
    if (t && !t.finished && !extra.standalone) {
      // Handled inside a request: record as a handled error event on the trace.
      const ev = this.makeErrorEvent(err, t, { unhandled: false, route: t.name });
      ev.handled = extra.handled ?? true;
      this.transport.push('errors', { ...ev, ts: Date.now() });
      const span = ctx.currentSpan();
      if (span) span.attrs.error = ev.message.slice(0, 200);
      return;
    }
    const ev = this.makeErrorEvent(err, null, { unhandled: extra.handled === undefined ? true : !extra.handled, route: extra.operation || null });
    this.transport.push('errors', { ...ev, ts: Date.now() });
  }

  installProcessHooks() {
    process.on('uncaughtExceptionMonitor', (err) => {
      try {
        this.captureError(err, { standalone: true, handled: false, operation: 'uncaughtException' });
        this.writeSpool();
      } catch { /* ignore */ }
    });
    const onSignal = (sig) => {
      const exit = () => { if (process.listenerCount(sig) === 0) process.kill(process.pid, sig); };
      Promise.race([this.shutdown(), new Promise((r) => setTimeout(r, 2000).unref())]).finally(exit);
    };
    for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => onSignal(sig));
    process.once('beforeExit', () => { this.shutdown(); });
  }

  spoolFile() { return path.join(os.tmpdir(), `tracebeam-spool-${String(this.options.serviceId).replace(/[^\w.-]/g, '_')}.json`); }

  writeSpool() {
    try { fs.writeFileSync(this.spoolFile(), JSON.stringify(this.transport.q)); } catch { /* ignore */ }
  }

  loadSpool() {
    try {
      const f = this.spoolFile();
      if (!fs.existsSync(f)) return;
      const q = JSON.parse(fs.readFileSync(f, 'utf8'));
      fs.unlinkSync(f);
      for (const k of Object.keys(this.transport.q)) for (const it of q[k] || []) this.transport.push(k, it);
      this.debug('recovered spooled telemetry from previous crash');
    } catch { /* ignore */ }
  }

  async shutdown() {
    if (!this.transport) return;
    if (this.runtime) this.runtime.sample();
    if (this.metrics) this.metrics.flush();
    await this.transport.flush();
  }
}

// ------------------------------------------------------------------ public API
let agent = null;
const get = () => agent;

function init(options = {}) {
  if (agent) return api;
  agent = new Agent(options).start();
  return api;
}

const noopSpan = { end() {}, setAttr() { return noopSpan; }, addTags() { return noopSpan; }, fail() { return noopSpan; } };

function wrapMethods(target, prefix, kind) {
  const seen = new Set();
  let proto = target;
  while (proto && proto !== Object.prototype && proto !== Function.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor' || seen.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc || typeof desc.value !== 'function' || desc.value.__tracebeam) continue;
      seen.add(key);
      const fn = desc.value;
      const name = `${prefix}.${key}`;
      const w = function () { return ctx.runSpan(name, kind, fn, { class: prefix, method: key }, this, arguments); };
      Object.defineProperty(w, 'name', { value: key });
      Object.defineProperty(w, 'length', { value: fn.length });
      w.__tracebeam = true;
      Object.defineProperty(proto, key, { ...desc, value: w });
    }
    proto = Object.getPrototypeOf(proto);
  }
}

const api = {
  init,
  get agent() { return agent; },
  /** Run fn inside a named span. Returns fn's result (promise-aware). */
  span(name, fn, attrs) { return ctx.runSpan(name, 'custom', fn, attrs); },
  /** Start a span manually; call .end() when done. */
  startSpan(name, attrs) {
    const s = ctx.startSpan(name, 'custom', attrs);
    if (!s) return noopSpan;
    const h = { end: (err) => { if (err) s.fail(err); s.finish(); }, setAttr: (k, v) => { s.setAttr(k, v); return h; }, addTags: (t) => { s.addTags(t); return h; }, fail: (e) => { s.fail(e); return h; } };
    return h;
  },
  /** Wrap a function so every call is a span. */
  wrap(name, fn, kind = 'function') {
    const w = function () { return ctx.runSpan(name, kind, fn, undefined, this, arguments); };
    Object.defineProperty(w, 'length', { value: fn.length });
    return w;
  },
  /**
   * Instrument every method of a class (or object) so calls show up as
   * `ClassName.method` spans with own time vs total time in the Functions view.
   */
  instrument(target, name) {
    if (typeof target === 'function' && target.prototype) {
      wrapMethods(target.prototype, name || target.name, 'function');
      return target;
    }
    if (target && typeof target === 'object') {
      wrapMethods(target, name || (target.constructor && target.constructor.name) || 'object', 'function');
    }
    return target;
  },
  /** Tag the active span and trace. */
  tag(key, value) {
    const s = als.getStore();
    if (!s) return;
    if (typeof key === 'object') { Object.assign(s.trace.tags, key); return; }
    s.trace.tags[key] = value;
  },
  setUser(id) { const t = ctx.currentTrace(); if (t) t.userId = id == null ? null : String(id); },
  captureError(err, extra) { if (agent) agent.captureError(err, extra); },
  log(level, message, attrs) { if (agent) agent.recordLog(level, message, 'app', attrs); },
  currentTraceId() { return agent ? agent.currentTraceId() : null; },
  /** Wrap a background job function. */
  job(name, fn, opts) { return agent ? agent.job(name, fn, opts) : (typeof name === 'function' ? name : fn); },
  /** Wrap a cron/interval task. */
  cron(name, fn) { return api.job(name, fn, { queue: 'cron' }); },
  /** Wrap a BullMQ processor: new Worker('emails', tracebeam.bullmq(processor)) */
  bullmq(processor, opts = {}) {
    return api.job(opts.name || processor.name || 'job', processor, {
      meta: (job) => ({
        name: job && job.name,
        queue: (job && job.queueName) || opts.queue,
        attempt: job ? (job.attemptsMade || 0) + 1 : 1,
        queueWait: job && job.timestamp ? Math.max(0, (job.processedOn || Date.now()) - job.timestamp) : null,
      }),
    });
  },
  metrics: {
    counter: (name, labels) => (agent && agent.metrics ? agent.metrics.counter(name, labels) : { inc() {} }),
    gauge: (name, labels) => (agent && agent.metrics ? agent.metrics.gauge(name, labels) : { set() {} }),
    summary: (name, labels) => (agent && agent.metrics ? agent.metrics.summary(name, labels) : { observe() {} }),
  },
  /** Explicit Express instrumentation, if you load express before init(). */
  express(expressModule) { if (agent) instrumentExpress(agent, expressModule || require(require.resolve('express', { paths: [agent.cwd] }))); return expressModule; },
  /** Fastify plugin: await app.register(tracebeam.fastify) */
  fastify: fastifyPlugin(get),
  /** Options for pino(): pino({ ...tracebeam.pino() }) */
  pino: () => pinoOptions(get),
  flush() { return agent ? agent.shutdown() : Promise.resolve(); },
  kTrace,
  Span,
};

module.exports = api;
module.exports.default = api;
