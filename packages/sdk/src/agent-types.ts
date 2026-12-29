import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Trace } from './context';
import type { Redactor } from './redact';
import type { Transport } from './transport';
import type { ResolvedOptions } from './options';

/** What instrumentation modules need from the agent (keeps imports acyclic). */
export interface AgentHooks {
  readonly cwd: string;
  readonly options: ResolvedOptions;
  readonly redactor: Redactor;
  readonly scrubber: import('./scrub').Scrubber;
  readonly redact: import('./redaction').SignalScrubbers;
  readonly redacted: import('./redaction').RedactionCounts;
  readonly frameworks: Set<string>;
  readonly transport: Transport | null;
  inLog: boolean;
  inflight: number;
  startHttp(req: IncomingMessage, res: ServerResponse): Trace | null;
  recordRequestError(trace: Trace, err: unknown): void;
  recordLog(level: string, message: string, logger: string | null, attrs?: Record<string, unknown>, err?: Error): void;
  captureError(err: unknown, extra?: { handled?: boolean; operation?: string; standalone?: boolean }): void;
  currentTraceId(): string | null;
  startRpc(path: string, traceparent: unknown): Trace | null;
  finishRpc(trace: Trace, f: { code: number; err?: unknown; type: 'unary' | 'serverStream' | 'clientStream' | 'bidi'; messagesIn?: number; messagesOut?: number; request?: unknown }): void;
  /** A secret was found (and masked) in an LLM prompt or response (0.23.2). */
  reportSecrets(rules: Set<string>, source: 'llm-prompt' | 'llm-response', where: { logger: string | null; level: string | null; operation: string | null; traceId: string | null; sample: string; frame?: import('./protocol').StackFrame | null }): void;
  debug(...args: unknown[]): void;
}

/** Symbol stored on the raw IncomingMessage pointing at its Trace (null = ignored). */
export const kTrace: unique symbol = Symbol.for('obzerver.trace') as never;

export type TracedRequest = IncomingMessage & { [kTrace]?: Trace | null };
