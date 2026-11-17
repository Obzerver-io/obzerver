import type { IncomingMessage } from 'node:http';
import type { RedactionOptions } from './redact';
import type { SourceContextOptions } from './errors';

export type IgnoreRule = string | RegExp | { method?: string; path: string | RegExp } | ((req: IncomingMessage) => boolean);

export interface CaptureOptions {
  /** Extra request headers to record on failed or slow requests (an allow-list is always recorded). */
  headers?: string[];
  /** Record the parsed request body (redacted). Off by default. */
  body?: boolean | { maxBytes?: number };
  /** Also capture requests slower than this. Default 2000 */
  slowerThanMs?: number;
}

export interface HttpOptions {
  ignore?: IgnoreRule[];
  /** Return an opaque user id for the Users view. Receives the Express req or Fastify request. */
  getUserId?: ((req: any) => string | number | null | undefined) | null;
  capture?: false | CaptureOptions;
}

export type InstrumentationName = 'http' | 'fetch' | 'express' | 'fastify' | 'pg' | 'mysql2' | 'ioredis' | 'console' | 'bullmq' | 'nodeCron' | 'cron';

export interface ObzerverOptions {
  /** Ingest key from the dashboard. Default: OBZERVER_KEY */
  appKey?: string;
  /** Collector URL. Default: OBZERVER_ENDPOINT or http://localhost:4319 */
  endpoint?: string;
  /** Identifies the application. Default: OBZERVER_SERVICE or package.json name */
  serviceId?: string;
  /** Release identifier; enables the Releases view. Default: OBZERVER_VERSION, GIT_SHA or package.json version */
  serviceVersion?: string | null;
  environment?: string;
  instanceId?: string;
  /** false records and sends nothing. Default: OBZERVER_ENABLED !== 'false' */
  enabled?: boolean;
  debug?: boolean;
  /** Fraction of executions that keep their full waterfall (failed and slow ones always do). Default 1 */
  tracesSampleRate?: number;
  /**
   * Set to true to record OPTIONS requests (CORS preflights). They are skipped by default so
   * they don't flood Requests and skew latency. Default: OBZERVER_TRACE_PREFLIGHTS === 'true'
   */
  tracePreflights?: boolean;
  /** ms between sends. Default 5000 */
  flushInterval?: number;
  maxTracesPerBatch?: number;
  /** ms between runtime samples. Default 15000 */
  runtimeMetricsInterval?: number;
  /** Forward console output correlated to the active trace. Default true */
  forwardLogs?: boolean;
  /** Collapse repeated sibling spans. Default { threshold: 20, keepSlowest: 3 } */
  spanCollapse?: false | { threshold?: number; keepSlowest?: number };
  /** Source lines attached to in-app stack frames. */
  sourceContext?: false | SourceContextOptions;
  redaction?: false | RedactionOptions;
  http?: HttpOptions;
  instrument?: Partial<Record<InstrumentationName, boolean>>;
  /** Directory used to resolve the app's package.json and modules. Default process.cwd() */
  cwd?: string;
}

/** Options after defaults are applied. */
export interface ResolvedOptions {
  enabled: boolean;
  appKey: string;
  endpoint: string;
  serviceId: string;
  serviceVersion: string | null;
  environment: string;
  instanceId: string;
  debug: boolean;
  tracesSampleRate: number;
  tracePreflights: boolean;
  flushInterval: number;
  maxTracesPerBatch: number;
  runtimeMetricsInterval: number;
  forwardLogs: boolean;
  spanCollapse: false | { threshold: number; keepSlowest: number };
  sourceContext: false | SourceContextOptions;
  http: { ignore: IgnoreRule[]; getUserId: HttpOptions['getUserId']; capture: false | Required<Pick<CaptureOptions, 'headers' | 'slowerThanMs'>> & { body: CaptureOptions['body'] } };
  instrument: Record<InstrumentationName, boolean>;
}
