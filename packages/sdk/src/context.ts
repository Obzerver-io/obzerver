import { AsyncLocalStorage } from 'node:async_hooks';
import * as crypto from 'node:crypto';
import type { SpanKind } from './protocol';

export interface ErrorRecord { raw: unknown; at: number }

export interface Store { trace: Trace; span: Span | null }

export const als = new AsyncLocalStorage<Store>();

const hex = (bytes: number): string => crypto.randomBytes(bytes).toString('hex');
export const newTraceId = (): string => hex(16);
export const newSpanId = (): string => hex(8);
export const nowMs = (): number => performance.timeOrigin + performance.now();

export class Span {
  readonly id = newSpanId();
  start = nowMs();
  end: number | null = null;
  error: string | null = null;
  attrs: Record<string, unknown>;

  constructor(
    readonly trace: Trace | null,
    public name: string,
    public kind: SpanKind = 'function',
    readonly parentId: string | null = null,
    attrs?: Record<string, unknown>,
  ) {
    this.attrs = attrs ?? {};
    // Past the cap a span still times and runs its callback, but isn't kept: a loop over a list a client
    // sent can't make the agent hold unbounded memory. The trace counts what it didn't keep.
    if (trace) { if (trace.spans.length < Trace.maxSpans) trace.spans.push(this); else trace.unrecorded++; }
  }

  setAttr(k: string, v: unknown): this { this.attrs[k] = v; return this; }
  addTags(tags: Record<string, unknown>): this { Object.assign(this.attrs, tags); return this; }
  fail(err?: unknown): this {
    const e = err as { message?: unknown } | undefined;
    this.error = err ? String(e && e.message !== undefined ? e.message : err).slice(0, 500) : 'error';
    return this;
  }
  finish(): this { if (this.end === null) this.end = nowMs(); return this; }
  get duration(): number { return (this.end ?? nowMs()) - this.start; }
}

export interface TraceInit {
  kind: 'http' | 'job';
  name: string;
  traceId?: string | null;
  parentSpanId?: string | null;
  sampled?: boolean;
}

/** One request or job run, with all the spans recorded inside it. */
export class Trace {
  readonly traceId: string;
  readonly parentSpanId: string | null;
  readonly kind: 'http' | 'job';
  name: string;
  /** Most spans one trace records (`maxSpans`); set from the options at start-up. */
  static maxSpans = 10000;
  readonly spans: Span[] = [];
  /** Spans past `maxSpans`, not recorded. */
  unrecorded = 0;
  /** 0.25.1: errors the app captured (handled) while the run was open; tail sampling keeps such runs. */
  handledErrors = 0;
  /** A name the application chose for this request (`setOperationId`), in place of its route. */
  operationId: string | null = null;
  readonly tags: Record<string, unknown> = {};
  readonly errors: ErrorRecord[] = [];
  /** The last error the request logged: what a 5xx answered without a thrown error is reported as. */
  loggedError: ErrorRecord | null = null;
  /** Closers for spans that end when the request ends (Express middleware, handlers). */
  readonly openSpans: Array<(err?: unknown) => void> = [];
  logs = 0;
  userId: string | null = null;
  tenantId: string | null = null;
  readonly sampled: boolean;
  finished = false;
  /** Created by an auto-instrumentation (BullMQ, cron) rather than a manual job() wrapper. */
  autoJob = false;
  readonly root: Span;
  // HTTP-only fields, filled by the server/framework instrumentation.
  method = '';
  path = '';
  route: string | null = null;
  /** The framework's own request object (Fastify), used for user id and body capture. */
  frameworkRequest: { user?: Record<string, unknown>; body?: unknown; params?: Record<string, unknown> } | null = null;
  /** 0.32.2: the response of an HTTP trace, so a framework can tell work after it was sent from the request's own. */
  response: { headersSent: boolean } | null = null;
  /** 0.32.3: Express layers that ran and haven't passed the request on (next()): one left when the response ends answered it. */
  readonly answering = new Set<Span>();
  /** Set when the request ran a GraphQL operation. */
  graphql: import('./protocol').GraphqlInfo | null = null;
  /** 0.32.7: set when tRPC answered the request: the procedures it called. */
  trpc: import('./instrument/trpc').TrpcRequest | null = null;

  constructor(init: TraceInit) {
    this.traceId = init.traceId || newTraceId();
    this.parentSpanId = init.parentSpanId || null;
    this.kind = init.kind;
    this.name = init.name;
    this.sampled = init.sampled !== false;
    this.root = new Span(this, init.name, init.kind === 'job' ? 'job' : 'request', null);
  }

  get start(): number { return this.root.start; }
}

export const current = (): Store | null => als.getStore() ?? null;
export const currentTrace = (): Trace | null => als.getStore()?.trace ?? null;
export const currentSpan = (): Span | null => als.getStore()?.span ?? null;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  !!v && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';

/**
 * Run fn as a child span of the active span. Promise-aware: the span ends when
 * the returned promise settles. Errors are recorded and rethrown.
 */
export function runSpan<T>(name: string, kind: SpanKind, fn: (...a: any[]) => T, attrs?: Record<string, unknown>, thisArg?: unknown, args?: ArrayLike<unknown>): T {
  const store = als.getStore();
  const argv = args ? Array.from(args) : [];
  if (!store || store.trace.finished) return fn.apply(thisArg, argv);
  const span = new Span(store.trace, name, kind, store.span ? store.span.id : null, attrs);
  return als.run({ trace: store.trace, span }, () => {
    let out: T;
    try {
      out = fn.apply(thisArg, argv);
    } catch (err) {
      span.fail(err).finish();
      throw err;
    }
    if (isThenable(out)) {
      return (out as unknown as Promise<unknown>).then(
        (v) => { span.finish(); return v; },
        (err: unknown) => { span.fail(err).finish(); throw err; },
      ) as unknown as T;
    }
    span.finish();
    return out;
  });
}

/** Where a span would go if one were started now: kept to record a span later, once its length is known. */
export interface SpanPlace { trace: Trace; parentId: string | null }
export function spanPlace(): SpanPlace | null {
  const store = als.getStore();
  return !store || store.trace.finished ? null : { trace: store.trace, parentId: store.span ? store.span.id : null };
}

/** Record a span that already happened, at the place captured when it began. */
export function recordSpan(at: SpanPlace, name: string, kind: SpanKind, start: number, end: number, attrs?: Record<string, unknown>): Span | null {
  if (at.trace.finished) return null;
  const s = new Span(at.trace, name, kind, at.parentId, attrs);
  s.start = start;
  s.end = end;
  return s;
}

/** Start a span manually (caller must finish it). Does not change the active context. */
export function startSpan(name: string, kind: SpanKind, attrs?: Record<string, unknown>): Span | null {
  const store = als.getStore();
  if (!store || store.trace.finished) return null;
  return new Span(store.trace, name, kind, store.span ? store.span.id : null, attrs);
}

export interface RemoteParent { traceId: string; parentSpanId: string; sampled: boolean }

export function parseTraceparent(h: unknown): RemoteParent | null {
  if (typeof h !== 'string') return null;
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(h.trim());
  if (!m || /^0+$/.test(m[1])) return null;
  return { traceId: m[1].toLowerCase(), parentSpanId: m[2].toLowerCase(), sampled: (parseInt(m[3], 16) & 1) === 1 };
}

export function traceparentFor(trace: Trace, span: Span | null): string {
  return `00-${trace.traceId}-${span ? span.id : trace.root.id}-${trace.sampled ? '01' : '00'}`;
}

export { isThenable };
