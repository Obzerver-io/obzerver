import type { IncomingMessage } from 'node:http';
import type { RedactionOptions } from './redact';
import type { SourceContextOptions } from './errors';
import type { ObzerverPlugin } from './plugins';

export type IgnoreRule = string | RegExp | { method?: string; path: string | RegExp } | ((req: IncomingMessage) => boolean);

/** What `skipSpans` is told about a finished request. */
export interface SkipSpansInfo { statusCode: number | null; duration: number; method: string | null; route: string | null; errorClass: string | null }

export interface CaptureOptions {
  /** Extra request headers to record on failed or slow requests (an allow-list is always recorded). */
  headers?: string[];
  /** Record the parsed request body (redacted): `true` on failed or slow requests, `'always'` on every request. Off by default. */
  body?: boolean | 'always' | { maxBytes?: number; always?: boolean };
  /** Also capture requests slower than this. Default 2000 */
  slowerThanMs?: number;
}

export interface HttpOptions {
  ignore?: IgnoreRule[];
  /** Return an opaque user id for the Users view. Receives the Express req or Fastify request. */
  getUserId?: ((req: any) => string | number | null | undefined) | null;
  /** Return the tenant (organization, account, workspace) the request belongs to. Receives the Express req or Fastify request.
   * Without it, `req.user.tenantId`, `tenant_id`, `orgId` or `organizationId` is used when present. */
  getTenantId?: ((req: any) => string | number | null | undefined) | null;
  capture?: false | CaptureOptions;
  /** On every request, record its route params, query string and the body's shape (keys and types, no values). Default true. */
  requestDetails?: boolean;
  /** 0.32.3: false keeps only the query string's shape on every request (`page=number&q=string` instead of
   *  `page=2&q=lamp`; a JSON value such as tRPC's input as its keys and types), for apps whose query strings carry
   *  emails, tokens or user input. Captured requests (`capture`) keep the values either way, redacted. Default true. */
  queryValues?: boolean;
}

export type InstrumentationName = 'http' | 'fetch' | 'express' | 'fastify' | 'pg' | 'mysql2' | 'ioredis' | 'console' | 'bullmq' | 'nodeCron' | 'cron' | 'graphql' | 'pino' | 'winston' | 'grpc' | 'mongodb' | 'prisma' | 'postgres' | 'betterSqlite3' | 'libsql' | 'neon' | 'planetscale' | 'mssql' | 'pools' | 'llm' | 'trpc' | 'supabase';

export interface GraphqlOptions {
  /** Send the operation's query text (comments and whitespace removed, variables never sent). Default true */
  captureDocument?: boolean;
  /** A span for every resolver the schema defines. Default true */
  resolverSpans?: boolean;
}

/** What `tailSampling.keep` sees about a run that has just ended. */
export interface TailRun {
  kind: 'http' | 'job'; name: string; route: string | null; status: number | null; durationMs: number; failed: boolean;
  /** LLM calls made in the run, and their input + output tokens. */
  llmCalls: number; llmTokens: number;
}
export interface TailSamplingOptions {
  slowMs?: number; slowJobMs?: number; expensiveTokens?: number;
  /** Your own rule, asked for runs the built-in ones didn't keep: true keeps the run's spans. */
  keep?: (run: TailRun) => boolean;
}

/** 0.33.1: what is sent for the Security page. */
export interface SecurityOptions {
  /** The caller's address on failed sign-ins, probes and suspicious input (never on other requests). Default true. */
  clientAddress?: boolean;
  /** Whose X-Forwarded-For to believe. Default: proxies on private networks. A list adds addresses or CIDRs (a CDN's);
   *  true believes any; false uses the connection's address only. */
  trustProxy?: boolean | string[];
  /** Sign-in routes with names of their own, as `POST /enter` or `/enter`. The usual ones are recognized. */
  signInRoutes?: string[];
}

export interface ObzerverOptions {
  /** 0.33.1: the Security page's addresses, trusted proxies and sign-in routes. */
  security?: SecurityOptions;
  /** Ingest key from the dashboard. Default: OBZERVER_KEY */
  appKey?: string;
  /** Collector URL. Default: OBZERVER_ENDPOINT or http://localhost:4319 */
  endpoint?: string;
  /** Identifies the application. Default: OBZERVER_SERVICE or package.json name */
  serviceId?: string;
  /**
   * Release identifier (a version, a commit, anything up to 50 characters); powers the Releases view.
   * When unset it is inferred at startup from the first of: OBZERVER_VERSION, package.json `version`, a
   * CI/platform commit (GITHUB_SHA, VERCEL_GIT_COMMIT_SHA, …), the commit checked out in .git, then a container
   * revision (K_REVISION, …). `false` reports none.
   */
  serviceVersion?: string | false | null;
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
  /**
   * Classes exported from files matching these globs (relative to the working directory) get every
   * method recorded as a span in the Services view, with no instrument() call. node_modules never matches.
   * Default: ['**\/*.service.{ts,mts,cts,js,mjs,cjs}', '**\/*.repository.{ts,mts,cts,js,mjs,cjs}'].
   * `false` turns it off. Env: OBZERVER_AUTO_INSTRUMENT (comma-separated globs, or "false").
   */
  autoInstrument?: string[] | false;
  /** ms between sends. Default 5000 */
  flushInterval?: number;
  maxTracesPerBatch?: number;
  /** ms between runtime samples. Default 15000 */
  runtimeMetricsInterval?: number;
  /** Forward console output correlated to the active trace. Default true */
  forwardLogs?: boolean;
  /** Collapse repeated sibling spans. Default { threshold: 20, keepSlowest: 3 } */
  spanCollapse?: false | { threshold?: number; keepSlowest?: number };
  /** Most spans one request or job records; past it they run untraced and the trace says how many. Default 10000. */
  maxSpans?: number;
  /**
   * Send these requests without their spans: the request, its status, duration, user and error are still reported,
   * the waterfall under it isn't. Status codes (`[400, 401, 403, 404]`) or a function. Jobs always keep their spans.
   */
  skipSpans?: number[] | ((info: SkipSpansInfo) => boolean);
  /**
   * Tail sampling (0.25.1, on by default): whether a run keeps its spans is decided when it ends, so the runs worth
   * looking at are never sampled away. Kept whatever `tracesSampleRate` says: every failed run (5xx, unhandled error,
   * failed job) and every run that recorded an error, requests slower than `slowMs` (default `http.capture.slowerThanMs`,
   * 2000), jobs slower than `slowJobMs` (default 30000), runs whose LLM calls used `expensiveTokens` tokens or more
   * (default 50000), and runs your `keep` function says to keep. The rest are kept at `tracesSampleRate`. Every run is
   * still counted (requests, errors, durations, LLM usage); sampling only decides which keep their waterfall.
   * `false`: only the sampled ones keep their spans.
   */
  tailSampling?: false | TailSamplingOptions;
  /** Source lines attached to in-app stack frames. */
  sourceContext?: false | SourceContextOptions;
  redaction?: false | RedactionOptions;
  http?: HttpOptions;
  /** GraphQL operations (Apollo Server, Mercurius, graphql-yoga, graphql-http, …). */
  graphql?: GraphqlOptions;
  instrument?: Partial<Record<InstrumentationName, boolean>>;
  /**
   * LLM calls, recorded by @obzerver/plugin-llm (install it; 0.25.0) from OpenAI, Anthropic, Google GenAI, the Vercel AI SDK and OpenAI-compatible APIs. Tokens and
   * timing are always recorded; the conversation (prompts, responses, tool calls) is sent with sampled traces unless
   * `captureContent` is false, with secrets masked and at most `maxContentChars` (default 32000) per call.
   * `detectSecrets` (default true, 0.23.2) reports secrets found in prompts sent to a provider, and in its responses,
   * to Secrets, whether or not the conversation is captured; the text itself is never sent unmasked.
   * `scrub` (0.25.1, on by default): personal data is taken out of prompts, responses, tool arguments and results
   * before they leave the app, each replaced by its kind ([EMAIL], [PHONE], [CARD], [IBAN], [SSN], [IP]), on top of the
   * secret masking. `{ pii: ['email', 'card'] }` takes out only those, `patterns` adds your own, `false` turns it off
   * (or OBZERVER_LLM_SCRUB=off). Only how many of each kind were taken out is sent.
   */
  llm?: { captureContent?: boolean; maxContentChars?: number; detectSecrets?: boolean; scrub?: import('./scrub').ScrubOptions | false };
  /**
   * Plugins (0.24.0): optional capture shipped as its own package. Installed `@obzerver/plugin-*` packages load on
   * their own; list a plugin here to pass it options (`plugins: [llm({ captureContent: false })]`). `false` loads no
   * installed plugin at all.
   */
  plugins?: ObzerverPlugin[] | false;
  /**
   * 0.33.2: tell the server which packages (name and version) this process has loaded, so it can list the ones with known
   * vulnerabilities. Default true; `false` or OBZERVER_PACKAGES=off sends none. Private packages are never sent.
   */
  packages?: boolean;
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
  /** Where serviceVersion came from. */
  release: import('./release').Release;
  environment: string;
  instanceId: string;
  debug: boolean;
  tracesSampleRate: number;
  tracePreflights: boolean;
  autoInstrument: string[] | false;
  flushInterval: number;
  maxTracesPerBatch: number;
  runtimeMetricsInterval: number;
  forwardLogs: boolean;
  spanCollapse: false | { threshold: number; keepSlowest: number };
  maxSpans: number;
  skipSpans: number[] | ((info: SkipSpansInfo) => boolean) | null;
  tailSampling: false | { slowMs: number; slowJobMs: number; expensiveTokens: number; keep: TailSamplingOptions['keep'] | null };
  sourceContext: false | SourceContextOptions;
  http: { ignore: IgnoreRule[]; getUserId: HttpOptions['getUserId']; getTenantId: HttpOptions['getTenantId']; requestDetails: boolean; queryValues: boolean; capture: false | Required<Pick<CaptureOptions, 'headers' | 'slowerThanMs'>> & { body: CaptureOptions['body'] } };
  security: { clientAddress: boolean; trustProxy: boolean | string[] | undefined; signInRoutes: string[] };
  graphql: Required<GraphqlOptions>;
  instrument: Record<InstrumentationName, boolean>;
  llm: { captureContent: boolean; maxContentChars: number; detectSecrets: boolean; scrub: import('./scrub').ScrubOptions | false };
  plugins: ObzerverPlugin[] | false | undefined;
  packages: boolean;
}
