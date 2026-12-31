// Wire format between @obzerver/node and @obzerver/server (POST /v1/ingest, gzip JSON).

export interface StackFrame {
  fn: string;
  file: string;
  rel: string;
  line: number;
  col: number;
  inApp: boolean;
  context?: { start: number; lines: string[] };
}

export interface WireSpan {
  id: string;
  parentId: string | null;
  name: string;
  kind: SpanKind;
  /** ms offset from the trace start */
  start: number;
  duration: number;
  /** duration minus the union of child intervals */
  self: number;
  /** >1 when repeated sibling spans were collapsed into one */
  count?: number;
  attrs?: Record<string, unknown>;
  error?: string;
}

/** 'pool': time spent waiting for a free database connection (a pool at its size, or opening a new connection). */
export type SpanKind = 'request' | 'job' | 'middleware' | 'handler' | 'function' | 'custom' | 'db' | 'orm' | 'http' | 'graphql' | 'resolver' | 'pool' | 'llm' | 'agent' | 'tool' | 'trpc';

/** A GraphQL request: the operation it ran and what came back. */
/** A gRPC call: its service and method, call style, status code and messages each way. */
export interface RpcInfo {
  system: 'grpc';
  service: string;
  method: string;
  type: 'unary' | 'serverStream' | 'clientStream' | 'bidi';
  code: number;
  messagesIn?: number;
  messagesOut?: number;
}

export interface GraphqlInfo {
  type: 'query' | 'mutation' | 'subscription';
  /** The operation's name; null for an anonymous operation (it is then named by its root fields). */
  operation: string | null;
  /** Root fields the operation selects. */
  fields: string[];
  /** The query text, when captured (comments and whitespace removed, cut to 4 KB). */
  document?: string;
  /** Errors in the result from resolvers that threw: these fail the request even when HTTP says 200. */
  errors: number;
  /** Errors the client caused (bad input, unauthenticated, not found): handled, like a 4xx. */
  clientErrors: number;
  /** Operations in a batched request. */
  batch?: number;
}

export interface CaptureData {
  reason: 'failed' | 'error' | 'slow';
  headers?: Record<string, unknown>;
  query?: string;
  body?: string;
}

/** What an HTTP request carried, recorded on every request (`http.requestDetails`). Redacted in the process. */
export interface RequestInfo {
  /** Route parameters: `{ id: '42' }` for `/products/:id`. */
  params?: Record<string, string>;
  /** The query string, without the `?`. */
  query?: string;
  /** The body's keys and value types, without values: `{ code: string, items: [{ id: number }] }`. */
  bodyShape?: string;
  /** The full body, only with `http.capture.body: 'always'`. */
  body?: string;
}

export interface WireTrace {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  kind: 'http' | 'job';
  name: string;
  method: string | null;
  route: string | null;
  path: string | null;
  status: number | null;
  ts: number;
  duration: number;
  userId: string | null;
  /** The tenant (organization, account) the user acted for. Without it the dashboard groups users by email domain. */
  tenantId?: string | null;
  failed: boolean;
  errorClass: string | null;
  fingerprint: string | null;
  errorMessage: string | null;
  tags?: Record<string, unknown>;
  capture?: CaptureData;
  request?: RequestInfo;
  /** The spans were left out by `skipSpans`, not by sampling. */
  spansSkipped?: boolean;
  /** 0.25.1: why a run the head sampler passed over kept its spans (tail sampling). */
  keptBy?: 'failed' | 'error' | 'slow' | 'expensive' | 'rule';
  queue: string | null;
  queueWait: number | null;
  attempt: number | null;
  sampled: boolean;
  spans?: WireSpan[];
  /** Set for GraphQL requests: method is then QUERY, MUTATION or SUBSCRIPTION and route the operation. */
  graphql?: GraphqlInfo;
  /** Set when the request was a gRPC call: its method is GRPC and its status the HTTP equivalent of `rpc.code`. */
  rpc?: RpcInfo;
  /** 0.33.1: only on a sign-in, a probe or suspicious input. Taken off before the request is stored. */
  security?: WireSecurity;
}

/** What the SDK sends with a request that matched one of the rules in attacks.ts (never with any other request). */
export interface WireSecurity {
  /** The caller's address, for the security event only: the server never stores it with the request. */
  client?: string | null;
  /** The account a sign-in was for, as a pseudonym. */
  account?: string | null;
  signIn?: 'failed' | 'ok';
  /** What was probed for ("Environment file"). */
  probe?: string;
  /** A private file was asked for and something other than a web page came back. */
  served?: boolean;
  injection?: Injection;
}
export interface Injection { rule: string; where: string; sample: string }

export interface WireError {
  ts: number;
  class: string;
  message: string;
  stack: string;
  frames: StackFrame[];
  fingerprint: string;
  status: number | null;
  handled: boolean;
  code: string | null;
  httpStatus?: number | null;
  traceId?: string | null;
  operation?: string | null;
  kind?: string;
  userId?: string | null;
  tenantId?: string | null;
  version?: string | null;
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface WireLog {
  ts: number;
  level: LogLevel | string;
  message: string;
  logger: string | null;
  traceId: string | null;
  spanId: string | null;
  attrs?: Record<string, unknown>;
}

export interface WireRuntime {
  ts: number;
  cpu: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  elDelayP50: number;
  elDelayP99: number;
  elDelayMax: number;
  elu: number;
  gcCount: number;
  gcMs: number;
  handles: number | null;
  inflight: number;
  /** CPU time spent in user code / the kernel during the sample interval, ms (0.8.2+). */
  cpuUser?: number;
  cpuSystem?: number;
  /** Wall-clock length of the sample interval, ms. */
  intervalMs?: number;
  /** Logical CPUs the process may use, and the container's CPU quota in cores when one is set. */
  cores?: number;
  cpuLimit?: number | null;
  /** V8's heap size limit, and the container's memory limit when one is set (bytes). */
  heapLimit?: number;
  memLimit?: number | null;
  /** .NET (over OpenTelemetry): work items waiting for a thread pool thread, and the pool's threads. */
  threadPoolQueue?: number;
  threadPoolThreads?: number;
  /** The runtime: 'node' (the default) or 'dotnet'. */
  platform?: 'node' | 'dotnet';
}

export type MetricType = 'counter' | 'gauge' | 'summary';

export interface WireMetric {
  ts: number;
  name: string;
  type: MetricType;
  labels: Record<string, string>;
  value: number;
  count: number;
  sum?: number;
  min?: number | null;
  max?: number | null;
  /** Gauges: how series combine (`additive`, `ratio`, `peak`). */
  kind?: 'additive' | 'ratio' | 'peak';
}

/** A database server and its version, as the driver learned it while connecting. */
export interface WireDatabase {
  /** As on db spans: postgres, mysql, mssql. */
  system: string;
  /** When the system's name isn't the product: MariaDB (system mysql). */
  product?: string;
  host?: string;
  db?: string;
  /** The version's numbers: 16.4, 8.0.36, 16.0.4135. */
  version: string;
  /** What the server said, with its build details. */
  detail?: string;
}

export interface ServiceInfo {
  id: string;
  version: string | null;
  instance: string;
  environment?: string;
  node?: string;
  host?: string;
  pid?: number;
  frameworks?: string[];
  /** The database servers it talks to and their versions (0.21.4). */
  databases?: WireDatabase[];
}

export interface WireSecret {
  ts: number;
  /** Where it was about to leak: a log line, an error message, or (0.23.2) a prompt sent to an LLM or its response. */
  source: 'log' | 'error' | 'llm-prompt' | 'llm-response';
  rule: string;
  logger: string | null;
  level: string | null;
  /** The route or job running at the time, when there was one. */
  operation: string | null;
  traceId: string | null;
  /** The text as stored, with the secret already replaced. */
  sample: string;
  /** Occurrences folded into this report (the SDK reports each place at most once a minute). */
  count: number;
  /**
   * 0.26.4: the line of the app's own code that wrote it (the log call, the throw, the LLM call), with its source
   * lines (redacted), so the leak can be fixed where it is. Null when no frame of the app's own code was on the stack.
   */
  frame?: StackFrame | null;
}

export interface IngestPayload {
  sdk?: { name: string; version: string };
  service: ServiceInfo;
  /** 0.32.9: the same for every send of one batch, so the collector stores it once (a retry after a timeout). */
  batchId?: string;
  sentAt?: number;
  dropped?: number;
  traces?: WireTrace[];
  errors?: WireError[];
  logs?: WireLog[];
  /** Secrets that were found (and redacted) in logs or error messages: which rule and where, never the value. */
  secrets?: WireSecret[];
  runtime?: WireRuntime[];
  metrics?: WireMetric[];
  /** 0.23.0: every LLM call, sampled or not (no content): what it used, so cost is counted exactly. */
  llm?: WireLlmCall[];
  /** 0.25.4: what the SDK took out before sending, by signal and kind (counts only). */
  redactions?: WireRedaction[];
  /** 0.33.2: the packages this process has loaded: after it started, when it loads more, and once an hour. */
  packages?: WirePackages[];
}

/** What a process runs on and has loaded: names and versions only. */
export interface WirePackages {
  ts: number;
  /** Of the list: the same for every instance that loaded the same packages. */
  hash: string;
  node: string;
  platform: string;
  /** On Bun, its version: `node` is then only the version Bun claims for compatibility. */
  bun?: string;
  /** False when this Node.js version doesn't show the packages loaded with import (before 22.15). */
  imports?: false;
  /** Name, version, and the package that loaded it ('' = the app itself). */
  list: Array<[string, string, string]>;
}

/** One LLM call's usage. The server prices it. */
export interface WireLlmCall {
  ts: number; durationMs: number;
  traceId: string | null; spanId: string | null;
  /** The route or job it ran in, when it ran in one. */
  operation: string | null;
  provider: string; api: string; model: string | null; responseModel: string | null; stream: boolean;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null; reasoningTokens: number | null;
  /** Counted from the text: the provider didn't report usage (a stream without it). */
  estimated: boolean;
  finishReason: string | null; toolCalls: number; ttftMs: number | null; status: number | null; error: string | null;
  /** 0.23.2: who it was for: the request's user and tenant (setUser / setTenant), when known. */
  userId?: string | null; tenantId?: string | null;
  /** 0.24.1: the provider's service tier, and Anthropic's one-hour cache writes (part of cacheWriteTokens). */
  serviceTier?: string | null; cacheWrite1hTokens?: number | null;
}

export type QueueKind = 'traces' | 'errors' | 'logs' | 'runtime' | 'metrics' | 'secrets' | 'llm' | 'redactions' | 'packages';

export interface QueueItems {
  traces: WireTrace;
  errors: WireError;
  logs: WireLog;
  runtime: WireRuntime;
  metrics: WireMetric;
  secrets: WireSecret;
  llm: WireLlmCall;
  redactions: WireRedaction;
  packages: WirePackages;
}

/** 0.25.4: how many values were taken out of a signal, by kind (email, secret…), since the last batch. Never values. */
export interface WireRedaction { ts: number; signal: 'logs' | 'traces' | 'sql' | 'llm'; kind: string; count: number }
