// Framework adapters (0.32.0): what a package like @obzerver/next needs from the SDK, and nothing else, so the SDK can
// change inside without breaking it (the same idea as PluginApi). Not for apps.
import type { IncomingMessage, ServerResponse } from 'node:http';
import obzerver from './index';
import { currentTrace, startSpan, runSpan, Span, type Trace } from './context';
import type { ObzerverOptions } from './options';
import type { SpanKind } from './protocol';

/** The request a framework hook runs in. A framework names it by its route or, for requests that aren't a route
 *  (a server action), by an operation with its own method word. */
export interface AdapterRequest { route: string | null; method: string; operationId: string | null; traceId: string; /** 0.32.2: its response was sent */ readonly finished?: boolean; /** 0.32.2: its headers went out (the body may still stream) */ readonly response?: { headersSent: boolean } | null }

/** A step the adapter started inside the current request. */
export interface AdapterStep {
  fail(err?: unknown): void;
  finish(): void;
  /** 0.32.2: attributes learned while it ran (a cache hit or miss). */
  set(attrs: Record<string, unknown>): void;
  /** 0.32.2: keep it, but as a moment with no length (a cache lookup whose time is inside the fetch that followed). */
  instant(): void;
  /** 0.32.2: not worth keeping after all. */
  drop(): void;
  /** 0.32.2: finishes it and takes in the steps that started while it ran beside it (the queries and fetches of a
   *  render the framework started without making it the current step), so its own time is its own. */
  finishAdopting(): void;
}

export interface FrameworkAdapter {
  /** Starts the SDK (once); false when it is turned off. */
  init(options?: ObzerverOptions): boolean;
  /** The request the code runs in, or null. */
  current(): AdapterRequest | null;
  /** A step of the current request (middleware, a render), or null outside one. */
  step(name: string, kind: SpanKind, attrs?: Record<string, unknown>): AdapterStep | null;
  /** 0.32.2: runs fn as a step of the current request, so what fn does (queries, fetches) lands inside it. */
  run<T>(name: string, kind: SpanKind, fn: () => T, attrs?: Record<string, unknown>): T;
  /** 0.32.2: runs fn as a job of its own (work a framework does outside any request, like a page regenerated in the background). */
  job<T>(name: string, fn: () => T, queue?: string): T;
  /** 0.32.2: a moment with no length on a request, also once it has ended (from onRequestName): what the framework did
   *  with it, like a page served from its cache. */
  mark(request: AdapterRequest, name: string, kind: SpanKind, attrs?: Record<string, unknown>): void;
  /** Names a request from what only the framework knows, before the SDK's own naming (and, 0.32.2, with its response). */
  onRequestName(fn: (request: AdapterRequest, req: IncomingMessage, res: ServerResponse) => void): void;
  /** The framework, shown on Services (`nextjs@16.5.3`). */
  framework(name: string): void;
  /** An error the framework caught: recorded on the request it happened in, or on its own outside one. */
  error(err: unknown, request?: AdapterRequest | null): void;
}

export const adapter: FrameworkAdapter = {
  init(options = {}) { obzerver.init(options); return !!obzerver.agent; },
  current: () => currentTrace(),
  step(name, kind, attrs) {
    const s = startSpan(name, kind, attrs);
    if (!s) return null;
    return {
      fail: (err) => { s.fail(err); },
      finish: () => { s.finish(); },
      set: (a) => { s.addTags(a); },
      instant: () => { s.end = s.start; },
      finishAdopting: () => {
        s.finish();
        for (const x of s.trace?.spans ?? []) {
          if (x !== s && x.parentId === s.parentId && x.start >= s.start && x.start <= s.end!) (x as { parentId: string | null }).parentId = s.id;
        }
      },
      drop: () => { const t = s.trace; if (!t) return; const i = t.spans.indexOf(s); if (i >= 0) t.spans.splice(i, 1); },
    };
  },
  mark(request, name, kind, attrs) {
    const t = request as unknown as Trace;
    if (!t?.root || !Array.isArray(t.spans)) return;
    const s = new Span(t, name, kind, t.root.id, attrs);
    s.start = s.end = t.root.start;
  },
  run: (name, kind, fn, attrs) => runSpan(name, kind, fn, attrs),
  job: (name, fn, queue) => (obzerver.job(name, fn, queue ? { queue } : undefined) as () => ReturnType<typeof fn>)(),
  onRequestName(fn) { const a = obzerver.agent; if (a && !a.httpNamers.includes(fn as never)) a.httpNamers.push(fn as never); },
  framework(name) { obzerver.agent?.frameworks.add(name); },
  error(err, request) {
    const a = obzerver.agent;
    if (a && request) a.recordRequestError(request as never, err);
    else obzerver.captureError(err);
  },
};
