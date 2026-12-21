// Framework adapters (0.32.0): what a package like @obzerver/next needs from the SDK, and nothing else, so the SDK can
// change inside without breaking it (the same idea as PluginApi). Not for apps.
import type { IncomingMessage } from 'node:http';
import obzerver from './index';
import { currentTrace, startSpan } from './context';
import type { ObzerverOptions } from './options';
import type { SpanKind } from './protocol';

/** The request a framework hook runs in. A framework names it by its route or, for requests that aren't a route
 *  (a server action), by an operation with its own method word. */
export interface AdapterRequest { route: string | null; method: string; operationId: string | null; traceId: string }

/** A step the adapter started inside the current request. */
export interface AdapterStep { fail(err?: unknown): void; finish(): void }

export interface FrameworkAdapter {
  /** Starts the SDK (once); false when it is turned off. */
  init(options?: ObzerverOptions): boolean;
  /** The request the code runs in, or null. */
  current(): AdapterRequest | null;
  /** A step of the current request (middleware, a render), or null outside one. */
  step(name: string, kind: SpanKind, attrs?: Record<string, unknown>): AdapterStep | null;
  /** Names a request from what only the framework knows, before the SDK's own naming. */
  onRequestName(fn: (request: AdapterRequest, req: IncomingMessage) => void): void;
  /** The framework, shown on Services (`nextjs@16.5.3`). */
  framework(name: string): void;
  /** An error the framework caught: recorded on the request it happened in, or on its own outside one. */
  error(err: unknown, request?: AdapterRequest | null): void;
}

export const adapter: FrameworkAdapter = {
  init(options = {}) { obzerver.init(options); return !!obzerver.agent; },
  current: () => currentTrace(),
  step: (name, kind, attrs) => startSpan(name, kind, attrs),
  onRequestName(fn) { const a = obzerver.agent; if (a && !a.httpNamers.includes(fn as never)) a.httpNamers.push(fn as never); },
  framework(name) { obzerver.agent?.frameworks.add(name); },
  error(err, request) {
    const a = obzerver.agent;
    if (a && request) a.recordRequestError(request as never, err);
    else obzerver.captureError(err);
  },
};
