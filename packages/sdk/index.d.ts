import type { IncomingMessage } from 'node:http';

declare namespace tracebeam {
  export type IgnoreRule = string | RegExp | { method?: string; path: string | RegExp } | ((req: IncomingMessage) => boolean);

  export interface TracebeamOptions {
    /** Ingest key from the dashboard. Default: TRACEBEAM_KEY */
    appKey?: string;
    /** Collector URL. Default: TRACEBEAM_ENDPOINT or http://localhost:4319 */
    endpoint?: string;
    /** Identifies the application. Default: TRACEBEAM_SERVICE or package.json name */
    serviceId?: string;
    /** Release identifier; enables the Releases view. Default: TRACEBEAM_VERSION, GIT_SHA or package.json version */
    serviceVersion?: string | null;
    environment?: string;
    instanceId?: string;
    /** false records and sends nothing. Default: TRACEBEAM_ENABLED !== 'false' */
    enabled?: boolean;
    debug?: boolean;
    /** Fraction of executions that keep their full span waterfall (failed and slow ones always do). Default 1 */
    tracesSampleRate?: number;
    /** ms between sends. Default 5000 */
    flushInterval?: number;
    maxTracesPerBatch?: number;
    /** ms between CPU/memory/event-loop samples. Default 15000 */
    runtimeMetricsInterval?: number;
    /** Forward console output correlated to the active trace. Default true */
    forwardLogs?: boolean;
    /** Collapse repeated sibling spans. Default { threshold: 20, keepSlowest: 3 } */
    spanCollapse?: false | { threshold?: number; keepSlowest?: number };
    /** Source lines attached to in-app stack frames. */
    sourceContext?: false | { linesOfContext?: number; maxFrames?: number };
    redaction?: false | { enabled?: boolean; useDefaultPatterns?: boolean; keys?: string[]; patterns?: RegExp[]; replacement?: string };
    http?: {
      ignore?: IgnoreRule[];
      /** Return an opaque user id for the Users view. Receives the Express req or Fastify request. */
      getUserId?: (req: any) => string | number | null | undefined;
      capture?: false | { headers?: string[]; body?: boolean | { maxBytes?: number }; slowerThanMs?: number };
    };
    instrument?: Partial<Record<'http' | 'fetch' | 'express' | 'fastify' | 'pg' | 'mysql2' | 'ioredis' | 'console', boolean>>;
  }

  export interface SpanHandle {
    end(error?: unknown): void;
    setAttr(key: string, value: unknown): SpanHandle;
    addTags(tags: Record<string, unknown>): SpanHandle;
    fail(error: unknown): SpanHandle;
  }

  export interface JobOptions<A extends any[]> {
    queue?: string;
    meta?: (...args: A) => { name?: string; queue?: string; attempt?: number; queueWait?: number | null };
  }

  export interface Tracebeam {
    /** Start the SDK. Call before requiring express/fastify/pg/ioredis. Idempotent. */
    init(options?: TracebeamOptions): Tracebeam;
    readonly agent: unknown;
    /** Run fn inside a named span (promise-aware). */
    span<T>(name: string, fn: () => T, attrs?: Record<string, unknown>): T;
    startSpan(name: string, attrs?: Record<string, unknown>): SpanHandle;
    wrap<F extends (...args: any[]) => any>(name: string, fn: F, kind?: string): F;
    /** Every method becomes a `ClassName.method` span (Functions view). */
    instrument<T>(target: T, name?: string): T;
    tag(key: string, value: unknown): void;
    tag(tags: Record<string, unknown>): void;
    setUser(id: string | number | null): void;
    captureError(error: unknown, extra?: { handled?: boolean; operation?: string }): void;
    log(level: 'debug' | 'info' | 'warn' | 'error', message: string, attrs?: Record<string, unknown>): void;
    currentTraceId(): string | null;
    job<A extends any[], R>(name: string, fn: (...args: A) => R, opts?: JobOptions<A>): (...args: A) => R;
    cron<A extends any[], R>(name: string, fn: (...args: A) => R): (...args: A) => R;
    /** new Worker('emails', tracebeam.bullmq(processor)) */
    bullmq<J, R>(processor: (job: J, ...rest: any[]) => R, opts?: { name?: string; queue?: string }): (job: J, ...rest: any[]) => R;
    metrics: {
      counter(name: string, labels?: Record<string, string>): { inc(value?: number): void };
      gauge(name: string, labels?: Record<string, string>): { set(value: number): void };
      summary(name: string, labels?: Record<string, string>): { observe(value: number): void };
    };
    express<T>(expressModule?: T): T;
    /** Fastify plugin (not encapsulated): await app.register(tracebeam.fastify) */
    fastify: (instance: any, opts: any, done: (err?: Error) => void) => void;
    /** Spread into pino() or Fastify's logger options. */
    pino(): { mixin(): Record<string, unknown>; hooks: { logMethod(args: any[], method: (...a: any[]) => void, level: number): void } };
    flush(): Promise<void>;
  }

}

declare const tracebeam: tracebeam.Tracebeam & { default: tracebeam.Tracebeam };
export = tracebeam;
