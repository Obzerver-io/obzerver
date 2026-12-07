import { Agent, type JobOptions } from './agent';
import * as ctx from './context';
import { instrumentExpress } from './instrument/express';
import { fastifyPlugin, type FastifyPlugin } from './instrument/fastify';
import { pinoOptions, type PinoOptions } from './instrument/console';
import { wrapMethods } from './instrument/classes';
import type { Counter, Gauge, GaugeOptions, Summary } from './runtime';
import type { ObzerverOptions } from './options';
import type { SpanKind } from './protocol';

export type { ObzerverOptions, IgnoreRule, CaptureOptions, HttpOptions, InstrumentationName, TailRun, TailSamplingOptions } from './options';
export type { JobOptions, JobMeta } from './agent';
export type { Counter, Gauge, GaugeKind, GaugeOptions, Summary } from './runtime';
export type { PinoOptions } from './instrument/console';
export type * from './protocol';
export type { ObzerverPlugin, PluginApi, PluginSpan, PluginTrace, FetchCall, FetchHook } from './plugins';
export type { Redactor } from './redact';
export type { Scrubber, ScrubOptions, ScrubFound, PiiKind } from './scrub';
export type { SignalRedaction, RedactionSignal } from './redaction';

export interface SpanHandle {
  end(error?: unknown): void;
  setAttr(key: string, value: unknown): SpanHandle;
  addTags(tags: Record<string, unknown>): SpanHandle;
  fail(error: unknown): SpanHandle;
}

export interface Obzerver {
  /** Start the SDK. Call before express/fastify/pg/ioredis are loaded. Idempotent. */
  init(options?: ObzerverOptions): Obzerver;
  readonly agent: Agent | null;
  /** Run fn inside a named span (promise-aware). */
  span<T>(name: string, fn: () => T, attrs?: Record<string, unknown>): T;
  startSpan(name: string, attrs?: Record<string, unknown>): SpanHandle;
  wrap<F extends (...args: any[]) => any>(name: string, fn: F, kind?: SpanKind): F;
  /** Every method becomes a `ClassName.method` span (Functions view). */
  instrument<T>(target: T, name?: string): T;
  tag(key: string | Record<string, unknown>, value?: unknown): void;
  setUser(id: string | number | null): void;
  /** The tenant (organization, account, workspace) of the current request or job. */
  setTenant(id: string | number | null): void;
  /**
   * Group this request under a name of your own instead of its route ("/rpc/orders.list"); the method stays in front.
   * Use stable, bounded names, never a raw client value: a process keeps at most 100 different ones, and a request
   * named past that keeps its route. Outside a request, does nothing.
   */
  setOperationId(name: string): void;
  captureError(error: unknown, extra?: { handled?: boolean; operation?: string }): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, attrs?: Record<string, unknown>): void;
  currentTraceId(): string | null;
  job<A extends unknown[], R>(name: string, fn: (...args: A) => R, opts?: JobOptions<A>): (...args: A) => R;
  cron<A extends unknown[], R>(name: string, fn: (...args: A) => R): (...args: A) => R;
  /** Manual BullMQ wrapper. Not needed with BullMQ 3+, whose workers are instrumented automatically. */
  bullmq<J extends BullJobLike, R>(processor: (job: J, ...rest: any[]) => R, opts?: { name?: string; queue?: string }): (job: J, ...rest: any[]) => R;
  metrics: {
    counter(name: string, labels?: Record<string, string>): Counter;
    /** `kind` says how series and instances combine: `additive` (sum), `ratio` (average), `peak` (max). */
    gauge(name: string, labels?: Record<string, string>, opts?: GaugeOptions): Gauge;
    summary(name: string, labels?: Record<string, string>): Summary;
  };
  /** Explicit Express instrumentation (normally automatic). */
  express<T>(expressModule: T): T;
  /** Fastify plugin (not encapsulated): await app.register(obzerver.fastify) */
  fastify: FastifyPlugin;
  /** Spread into pino() or Fastify's logger options. */
  pino(): PinoOptions;
  flush(): Promise<void>;
}

export interface BullJobLike { name?: string; queueName?: string; attemptsMade?: number; timestamp?: number; processedOn?: number }

let agent: Agent | null = null;
const getAgent = (): Agent | null => agent;

const noopSpan: SpanHandle = { end() {}, setAttr: () => noopSpan, addTags: () => noopSpan, fail: () => noopSpan };
const noop = { inc() {}, set() {}, observe() {} };

/** Custom operation names seen by this process (`setOperationId`), at most 100. */
const operationIds = new Set<string>();

const obzerver: Obzerver = {
  init(options = {}) {
    if (!agent) agent = new Agent(options).start();
    return obzerver;
  },
  get agent() { return agent; },
  span(name, fn, attrs) { return ctx.runSpan(name, 'custom', fn, attrs); },
  startSpan(name, attrs) {
    const s = ctx.startSpan(name, 'custom', attrs);
    if (!s) return noopSpan;
    const h: SpanHandle = {
      end: (err) => { if (err) s.fail(err); s.finish(); },
      setAttr: (k, v) => { s.setAttr(k, v); return h; },
      addTags: (t) => { s.addTags(t); return h; },
      fail: (e) => { s.fail(e); return h; },
    };
    return h;
  },
  wrap(name, fn, kind = 'function') {
    const w = function (this: unknown, ...args: unknown[]) { return ctx.runSpan(name, kind, fn, undefined, this, args); };
    Object.defineProperty(w, 'length', { value: fn.length });
    return w as typeof fn;
  },
  instrument(target, name) {
    if (typeof target === 'function' && target.prototype) wrapMethods(target.prototype as object, name || target.name);
    else if (target && typeof target === 'object') wrapMethods(target, name || target.constructor?.name || 'object');
    return target;
  },
  tag(key, value) {
    const s = ctx.current();
    if (!s) return;
    if (typeof key === 'object') Object.assign(s.trace.tags, key);
    else s.trace.tags[key] = value;
  },
  setUser(id) { const t = ctx.currentTrace(); if (t) t.userId = id == null ? null : String(id); },
  setTenant(id) { const t = ctx.currentTrace(); if (t) t.tenantId = id == null ? null : String(id); },
  setOperationId(name) {
    const t = ctx.currentTrace();
    if (!t || t.kind !== 'http' || typeof name !== 'string' || !name.trim()) return;
    const n = name.trim().slice(0, 255);
    if (!operationIds.has(n)) { if (operationIds.size >= 100) return; operationIds.add(n); }
    t.operationId = n;
  },
  captureError(err, extra) { agent?.captureError(err, extra); },
  log(level, message, attrs) { agent?.recordLog(level, message, 'app', attrs); },
  currentTraceId() { return agent ? agent.currentTraceId() : null; },
  job(name, fn, opts) { return agent ? agent.job(name, fn, opts) : fn; },
  cron(name, fn) { return obzerver.job(name, fn, { queue: 'cron' }); },
  bullmq(processor, opts = {}) {
    return obzerver.job(opts.name || processor.name || 'job', processor, {
      meta: (job) => ({
        name: job?.name,
        queue: job?.queueName || opts.queue,
        attempt: job ? (job.attemptsMade || 0) + 1 : 1,
        queueWait: job?.timestamp ? Math.max(0, (job.processedOn || Date.now()) - job.timestamp) : null,
      }),
    });
  },
  metrics: {
    counter: (name, labels) => agent?.metrics?.counter(name, labels) ?? noop,
    gauge: (name, labels, opts) => agent?.metrics?.gauge(name, labels, opts) ?? noop,
    summary: (name, labels) => agent?.metrics?.summary(name, labels) ?? noop,
  },
  express(expressModule) { if (agent) instrumentExpress(agent, expressModule); return expressModule; },
  fastify: fastifyPlugin(getAgent),
  pino: () => pinoOptions(getAgent),
  flush() { return agent ? agent.shutdown() : Promise.resolve(); },
};

// CommonJS consumers get the API object itself (`require('@obzerver/node').init()`),
// ESM consumers can use the default export or named functions.
export default obzerver;
export const { init, span, startSpan, wrap, instrument, tag, setUser, setTenant, setOperationId, captureError, log, currentTraceId, job, cron, bullmq, metrics, fastify, pino, flush } = obzerver;
export { Agent };
