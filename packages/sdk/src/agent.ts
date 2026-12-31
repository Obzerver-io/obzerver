import { normalizePii, type Scrubber, type ScrubFound } from './scrub';
import { pseudonymSecret, pseudonymToken } from './pseudonym';
import { injectionOf, isSignIn, probeOf, signInFailed, signInOk, type WireSecurity } from './attacks';
import { clientAddressReader } from './client-address';
import { signalScrubbers, RedactionCounts, type SignalScrubbers, type RedactionSignal } from './redaction';
import { subscribePostgresJs, patchPostgresJs, patchBetterSqlite3, patchLibsql, patchPlanetscale } from './instrument/drivers';
import { installPrisma } from './instrument/prisma';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dc from 'node:diagnostics_channel';
import type { IncomingMessage, ServerResponse } from 'node:http';
// transport must load before http is patched so the SDK keeps raw references.
import { Transport } from './transport';
import { als, Trace, Span, nowMs, parseTraceparent, currentTrace, currentSpan, isThenable } from './context';
import { createRedactor, type Redactor } from './redact';
import { buildError, loggedError, statusOf, callSite, firstAppFrame } from './errors';
import { patchServers, patchClients, patchFetch, subscribeUndici } from './instrument/http';
import { loadPlugins, fetchHooks, llmHint, moduleHooks } from './plugins';
import { instrumentExpress } from './instrument/express';
import { instrumentFastify } from './instrument/fastify';
import { patchPg, patchMysql2, patchIoredis } from './instrument/db';
import { patchPino, patchWinston } from './instrument/loggers';
import { patchGrpc } from './instrument/grpc';
import { patchMongo } from './instrument/mongo';
import { patchPgPool, patchMysql2Pool } from './instrument/pools';
import { patchTedious, patchMssqlPool } from './instrument/mssql';
import { databases } from './instrument/dbservers';
import { patchConsole } from './instrument/console';
import { patchBullmq, patchNodeCron, patchCron } from './instrument/jobs';
import { patchGraphql, operationFromBody, operationLabel, CLIENT_ERRORS } from './instrument/graphql';
import { patchTrpc, trpcStatus, type TrpcCall } from './instrument/trpc';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PackageReporter } from './packages';
import { RuntimeSampler, Metrics } from './runtime';
import type { AgentHooks } from './agent-types';
import type { CaptureData, QueueKind, WireError, WireSpan, RpcInfo, StackFrame } from './protocol';
import { GRPC_CODES, grpcHttpStatus } from './grpc-codes';
import type { IgnoreRule, ResolvedOptions, ObzerverOptions } from './options';
import { inferRelease } from './release';
import { fileMatcher } from './glob';
import { instrumentExports, autoInstrumentSuffix, AUTO_INSTRUMENT_HOOK } from './instrument/classes';

export const SDK_VERSION: string = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;

/** Files whose exported classes are instrumented automatically (NestJS-style names). */
export const DEFAULT_AUTO_INSTRUMENT = ['**/*.service.{ts,mts,cts,js,mjs,cjs}', '**/*.repository.{ts,mts,cts,js,mjs,cjs}'] as const;

/**
 * A value's shape without its values: `{ code: string, items: [{ id: number }] }`. Arrays show their elements' shapes
 * (merged, up to three kinds); objects up to 30 keys; nesting up to 5 levels; at most 2000 characters.
 */
export function shapeOf(v: unknown, depth = 0, indent = ''): string {
  if (v === null) return 'null';
  if (Buffer.isBuffer(v)) return `binary (${v.length} bytes)`;
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    if (depth >= 5) return '[…]';
    const kinds = [...new Set(v.slice(0, 5).map((x) => shapeOf(x, depth + 1, indent)))];
    return `[${kinds.slice(0, 3).join(' | ')}${kinds.length > 3 ? ' | …' : ''}]`;
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v as object);
    if (!keys.length) return '{}';
    if (depth >= 5) return '{…}';
    const inner = `${indent}  `;
    const lines = keys.slice(0, 30).map((k) => `${inner}${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${shapeOf((v as Record<string, unknown>)[k], depth + 1, inner)}`);
    if (keys.length > 30) lines.push(`${inner}… ${keys.length - 30} more`);
    const out = `{\n${lines.join(',\n')}\n${indent}}`;
    return depth === 0 && out.length > 2000 ? `${out.slice(0, 2000)}…` : out;
  }
  if (typeof v === 'string') return depth === 0 ? `string (${v.length} characters)` : 'string';
  return typeof v;
}

const DEFAULT_CAPTURE_HEADERS = ['user-agent', 'content-type', 'accept', 'referer', 'x-request-id', 'content-length', 'origin'];
const MODULE_NAMES = ['express', 'pg', 'mysql2', 'ioredis', 'bullmq', 'node-cron', 'cron', 'graphql', 'pino', 'winston', '@grpc/grpc-js', 'mongodb', 'postgres', 'better-sqlite3', '@libsql/client', '@neondatabase/serverless', '@planetscale/database', 'tedious', 'mssql', '@trpc/server'] as const;
/** Packages that ship separate ESM builds: ESM imports are routed to the patched CommonJS copy. */
// Packages whose ESM imports are routed through the resolve hook so they get patched
// (dual packages would otherwise load an unpatched ESM copy, and CJS-only ones can
// bypass Module._load when imported from ESM).
const DUAL_PACKAGES = new Set<string>(['bullmq', 'node-cron', 'cron', 'pino', 'winston', '@grpc/grpc-js', 'mongodb', 'postgres', 'better-sqlite3', '@libsql/client', '@neondatabase/serverless', '@planetscale/database', 'tedious', 'mssql']);
type ModuleName = typeof MODULE_NAMES[number];
/** @trpc/server and its subpaths, also under the hashed alias Turbopack gives packages it leaves out of the bundle. */
const TRPC_SPECIFIER = /^(@trpc\/server(?:-[0-9a-f]{8,})?)(?:\/|$)/;
/** Packages whose patch needs the path of the file that was loaded (to reach files next to it, or to tell builds apart). */
const NEEDS_FILE = new Set<string>(['graphql', 'pino', 'postgres', '@libsql/client', 'tedious', '@trpc/server']);
/** The `instrument` option that turns each package on or off, where it isn't the package's own name. */
const OPTION_OF: Partial<Record<ModuleName, string>> = {
  'node-cron': 'nodeCron', '@grpc/grpc-js': 'grpc', 'better-sqlite3': 'betterSqlite3', '@libsql/client': 'libsql', '@neondatabase/serverless': 'neon', '@planetscale/database': 'planetscale', tedious: 'mssql', '@trpc/server': 'trpc',
};

interface PackageJson { name?: string; version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }

function readPackage(cwd: string): PackageJson {
  try { return JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as PackageJson; } catch { return {}; }
}

function matchIgnore(rule: IgnoreRule | string | RegExp, method: string, p: string, req: IncomingMessage): boolean {
  if (typeof rule === 'string') return rule === p;
  if (rule instanceof RegExp) return rule.test(p);
  if (typeof rule === 'function') return !!rule(req);
  if (rule && typeof rule === 'object') {
    if (rule.method && String(rule.method).toUpperCase() !== method) return false;
    return matchIgnore(rule.path, method, p, req);
  }
  return false;
}

/**
 * 0.32.3. A query string's shape: each key with the kind of its value, never the value. `page=2&q=lamp` →
 * `page=number&q=string`; a JSON value (tRPC's `input`) → its keys and types, as a body's shape is.
 */
export function queryShape(q: string): string {
  let params: URLSearchParams;
  try { params = new URLSearchParams(q); } catch { return 'string'; }
  const kind = (v: string): string => {
    if (v === '') return '';
    if (/^-?\d+(\.\d+)?$/.test(v)) return 'number';
    if (v === 'true' || v === 'false') return 'boolean';
    if (/^[[{]/.test(v)) { try { return shapeOf(JSON.parse(v)).replace(/\n\s*/g, ' '); } catch { /* not JSON */ } }
    return 'string';
  };
  const out: string[] = [];
  for (const [k, v] of params) { if (out.length >= 30) break; out.push(`${encodeURIComponent(k)}=${encodeURIComponent(kind(v))}`); }
  return out.join('&');
}

/** /orders/123/items/9f1c… -> /orders/:id/items/:id (only when no framework route is known) */
export function normalizePath(p: string): string {
  return p.split('/').map((seg) => {
    if (!seg) return seg;
    if (/^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^[A-Za-z0-9_-]{20,}$/.test(seg)) return ':id';
    return seg;
  }).join('/') || '/';
}

function resolveOptions(options: ObzerverOptions, cwd: string): ResolvedOptions {
  const env = process.env;
  const pkg = readPackage(cwd);
  const release = inferRelease(options.serviceVersion, env, cwd, pkg.version);
  if ('serviceVersion' in options && options.serviceVersion !== false && !(typeof options.serviceVersion === 'string' && options.serviceVersion.trim())) {
    release.emptyOption = true;
  }
  const autoEnv = env.OBZERVER_AUTO_INSTRUMENT?.trim();
  const autoInstrument: string[] | false = options.autoInstrument !== undefined
    ? (options.autoInstrument === false ? false : [...options.autoInstrument])
    : autoEnv === 'false' ? false
    : autoEnv ? autoEnv.split(',').map((g) => g.trim()).filter(Boolean)
    : [...DEFAULT_AUTO_INSTRUMENT];
  const capture = options.http?.capture;
  return {
    enabled: options.enabled ?? env.OBZERVER_ENABLED !== 'false',
    appKey: options.appKey || env.OBZERVER_KEY || env.OBZERVER_APP_KEY || '',
    endpoint: options.endpoint || env.OBZERVER_ENDPOINT || 'http://localhost:4319',
    serviceId: options.serviceId || env.OBZERVER_SERVICE || pkg.name || path.basename(cwd),
    serviceVersion: release.version,
    release,
    environment: options.environment || env.OBZERVER_ENV || env.NODE_ENV || 'development',
    instanceId: options.instanceId || `${os.hostname()}:${process.pid}`,
    debug: options.debug ?? env.OBZERVER_DEBUG === 'true',
    tracesSampleRate: options.tracesSampleRate ?? (env.OBZERVER_SAMPLE_RATE ? Number(env.OBZERVER_SAMPLE_RATE) : 1),
    autoInstrument,
    tracePreflights: options.tracePreflights ?? env.OBZERVER_TRACE_PREFLIGHTS === 'true',
    flushInterval: options.flushInterval ?? 5000,
    maxTracesPerBatch: options.maxTracesPerBatch ?? 1000,
    runtimeMetricsInterval: options.runtimeMetricsInterval ?? 15000,
    forwardLogs: options.forwardLogs ?? env.OBZERVER_FORWARD_LOGS !== 'false',
    spanCollapse: options.spanCollapse === false ? false : { threshold: 20, keepSlowest: 3, ...(options.spanCollapse || {}) },
    maxSpans: Math.max(100, Math.floor(options.maxSpans ?? 10000)),
    skipSpans: Array.isArray(options.skipSpans) || typeof options.skipSpans === 'function' ? options.skipSpans : null,
    tailSampling: options.tailSampling === false || (options.tailSampling === undefined && /^(0|false|off|no)$/i.test(env.OBZERVER_TAIL_SAMPLING ?? '')) ? false : {
      slowMs: Math.max(0, options.tailSampling?.slowMs ?? (capture === false ? 2000 : capture?.slowerThanMs ?? 2000)),
      slowJobMs: Math.max(0, options.tailSampling?.slowJobMs ?? 30000),
      expensiveTokens: Math.max(1, options.tailSampling?.expensiveTokens ?? 50000),
      keep: typeof options.tailSampling?.keep === 'function' ? options.tailSampling.keep : null,
    },
    sourceContext: options.sourceContext ?? { linesOfContext: 5, maxFrames: 5 },
    http: {
      ignore: options.http?.ignore ?? ['/favicon.ico'],
      getUserId: options.http?.getUserId ?? null,
      getTenantId: options.http?.getTenantId ?? null,
      requestDetails: options.http?.requestDetails ?? true,
      queryValues: options.http?.queryValues ?? true,
      capture: capture === false ? false : { headers: capture?.headers ?? [], body: capture?.body ?? false, slowerThanMs: capture?.slowerThanMs ?? 2000 },
    },
    security: { clientAddress: options.security?.clientAddress ?? true, trustProxy: options.security?.trustProxy, signInRoutes: options.security?.signInRoutes ?? [] },
    graphql: { captureDocument: options.graphql?.captureDocument ?? true, resolverSpans: options.graphql?.resolverSpans ?? true },
    instrument: { http: true, fetch: true, express: true, fastify: true, pg: true, mysql2: true, ioredis: true, console: true, bullmq: true, nodeCron: true, cron: true, graphql: true, pino: true, winston: true, grpc: true, mongodb: true, prisma: true, postgres: true, betterSqlite3: true, libsql: true, neon: true, planetscale: true, mssql: true, pools: true, llm: true, trpc: true, supabase: true, ...(options.instrument || {}) },
    llm: { captureContent: options.llm?.captureContent ?? (process.env.OBZERVER_LLM_CONTENT ? !/^(0|false|off|no)$/i.test(process.env.OBZERVER_LLM_CONTENT) : true), maxContentChars: Math.max(1000, options.llm?.maxContentChars ?? 32000), detectSecrets: options.llm?.detectSecrets ?? true,
      scrub: options.llm?.scrub ?? (process.env.OBZERVER_LLM_SCRUB && /^(0|false|off|no)$/i.test(process.env.OBZERVER_LLM_SCRUB) ? false : {}) },
    plugins: options.plugins,
    packages: options.packages ?? !/^(0|false|off|no)$/i.test(process.env.OBZERVER_PACKAGES ?? ''),
  };
}

interface EmitFields {
  method?: string | null;
  route?: string | null;
  path?: string | null;
  status: number | null;
  userId?: string | null;
  tenantId?: string | null;
  unhandled?: boolean;
  failed?: boolean;
  failMessage?: string | null;
  capture?: CaptureData;
  request?: import('./protocol').RequestInfo;
  errorEvents: WireError[];
  slow: boolean;
  security?: WireSecurity;
  queue?: string | null;
  queueWait?: number | null;
  attempt?: number | null;
  graphql?: import('./protocol').GraphqlInfo;
  rpc?: RpcInfo;
}

export interface JobMeta { name?: string; queue?: string; attempt?: number; queueWait?: number | null }

type ResolveHook = (
  specifier: string,
  context: { conditions?: string[]; parentURL?: string },
  nextResolve: (specifier: string, context: { conditions?: string[]; parentURL?: string }) => unknown,
) => unknown;
interface LoadResult { format?: string | null; source?: string | ArrayBuffer | Uint8Array | null; shortCircuit?: boolean }
type LoadHook = (url: string, context: { format?: string | null; conditions?: string[] }, nextLoad: (url: string, context: { format?: string | null; conditions?: string[] }) => LoadResult) => LoadResult;
export interface JobOptions<A extends unknown[]> { queue?: string; meta?: (...args: A) => JobMeta | undefined }


/**
 * Collapse repeated siblings: when more than `threshold` spans under one parent share a name, the slowest
 * `keepSlowest` and every one that errored stay; the rest become one span carrying how many calls it stands for
 * (`count`), their summed self time, and their children, re-parented onto it. Repeats among those children collapse
 * in turn. The node spans from the first call's start to the last call's end.
 */
export function collapseSpans(spans: WireSpan[], threshold: number, keepSlowest: number): WireSpan[] {
  let out = spans;
  for (let pass = 0; pass < 6; pass++) {
    const groups = new Map<string, WireSpan[]>();
    for (const s of out) {
      if (!s.parentId || (s.count ?? 1) > 1) continue;
      const k = `${s.parentId}\u0000${s.name}`;
      let g = groups.get(k); if (!g) groups.set(k, (g = []));
      g.push(s);
    }
    const replaced = new Map<string, string>();
    const extra: WireSpan[] = [];
    for (const list of groups.values()) {
      if (list.length <= threshold) continue;
      const slowest = new Set([...list].sort((a, b) => b.duration - a.duration).slice(0, keepSlowest).map((s) => s.id));
      const rest = list.filter((s) => !slowest.has(s.id) && !s.error);
      if (rest.length < 2) continue;
      const id = `${rest[0].id}x`;
      for (const s of rest) replaced.set(s.id, id);
      const start = Math.min(...rest.map((s) => s.start));
      const end = Math.max(...rest.map((s) => s.start + s.duration));
      const total = rest.reduce((n, s) => n + s.duration, 0);
      extra.push({
        id, parentId: rest[0].parentId, name: rest[0].name, kind: rest[0].kind, start, duration: +(end - start).toFixed(3),
        self: +rest.reduce((n, s) => n + s.self, 0).toFixed(3), count: rest.length,
        attrs: { collapsed: rest.length, totalMs: +total.toFixed(3) },
      });
    }
    if (!replaced.size) break;
    out = out.filter((s) => !replaced.has(s.id))
      .map((s) => (s.parentId && replaced.has(s.parentId) ? { ...s, parentId: replaced.get(s.parentId)! } : s))
      .concat(extra).sort((a, b) => a.start - b.start);
  }
  return out;
}

export class Agent implements AgentHooks {
  readonly cwd: string;
  readonly options: ResolvedOptions;
  readonly redactor: Redactor;
  /** 0.25.1: secrets and personal data out of LLM content (and anything else a plugin scrubs). */
  readonly scrubber: Scrubber;
  /** 0.25.4: secrets and personal data out of each signal before it is sent. */
  readonly redact: SignalScrubbers;
  /** What was taken out since the last flush, for the Usage page. */
  readonly redacted = new RedactionCounts();
  readonly frameworks = new Set<string>();
  transport: Transport | null = null;
  runtime: RuntimeSampler | null = null;
  metrics: Metrics | null = null;
  /** 0.33.2: the packages this process has loaded, for the known-vulnerability check. */
  packages: PackageReporter | null = null;
  inflight = 0;
  inLog = false;
  /** Plugins loaded at start, as name@version. */
  plugins: string[] = [];
  private readonly patched = new Set<unknown>();

  constructor(options: ObzerverOptions = {}) {
    this.cwd = options.cwd || process.cwd();
    this.options = resolveOptions(options, this.cwd);
    Trace.maxSpans = this.options.maxSpans;
    this.redactor = createRedactor(options.redaction);
    // 0.25.4: one scrubber per signal (secrets and personal data), set by `redaction` and its logs/traces/sql/llm rules.
    // Pseudonyms are keyed by the ingest key (see pseudonym.ts): the server can make the same ones, nobody else can.
    const secret = this.options.appKey ? pseudonymSecret(this.options.appKey) : null;
    this.redact = signalScrubbers(options.redaction, options.llm?.scrub, /^(0|false|off|no)$/i.test(process.env.OBZERVER_REDACT_PII ?? ''),
      secret ? (kind, value) => pseudonymToken(secret, kind, value) : undefined);
    this.scrubber = this.redact.llm;
  }

  log(...args: unknown[]): void { process.stderr.write(`[obzerver] ${args.join(' ')}\n`); }
  debug(...args: unknown[]): void { if (this.options.debug) this.log(...args.map((a) => (a instanceof Error ? a.stack : String(a)))); }

  start(): this {
    const o = this.options;
    if (!o.enabled) { this.debug('disabled'); return this; }
    this.transport = new Transport(o, (m) => this.log(m));
    this.transport.beforeFlush = () => {
      const now = Date.now();
      for (const r of this.redacted.take()) this.transport!.push('redactions', { ts: now, ...r });
      this.packages?.tick((r) => this.transport?.push('packages', r));
    };
    const frameworks = this.frameworks;
    this.transport.meta = {
      sdk: { name: '@obzerver/node', version: SDK_VERSION },
      service: {
        id: o.serviceId, version: o.serviceVersion, instance: o.instanceId, environment: o.environment, node: process.version, host: os.hostname(), pid: process.pid,
        get frameworks() { return [...frameworks]; },
        get databases() { return databases(); },
      },
    };
    this.loadSpool();
    if (o.packages) {
      const app = readPackage(this.cwd);
      this.packages = new PackageReporter(Date.now(), new Set([...Object.keys(app.dependencies || {}), ...Object.keys(app.devDependencies || {})]));
      // With a CommonJS entry nothing can have been imported before this line.
      if (!require.main) this.packages.importedBefore();
    }
    if (o.instrument.http) { patchServers(this); patchClients(this); }
    // Plugins, given in options or installed (@obzerver/plugin-*), before the patches they hook into. 0.25.0: LLM capture
    // lives only in @obzerver/plugin-llm; an app with an LLM SDK but without the plugin is told once.
    const plugins = loadPlugins(this, SDK_VERSION, o.plugins, this.cwd);
    if (o.plugins !== false && o.instrument.llm && !plugins.some((p) => p.name === 'llm')) {
      const hint = llmHint(this.cwd);
      if (hint) this.log(hint);
    }
    this.plugins = plugins.map((p) => `${p.name}@${p.version}`);
    if (o.instrument.fetch || fetchHooks.length) patchFetch(this);
    if (o.instrument.fetch) subscribeUndici(this);
    if (o.forwardLogs && o.instrument.console) patchConsole(this);
    this.hookModules();
    if (o.instrument.prisma && installPrisma(() => this.frameworks.add('prisma'))) this.debug('prisma: tracing helper registered');
    if (o.instrument.postgres) subscribePostgresJs();
    this.runtime = new RuntimeSampler(this, o.runtimeMetricsInterval);
    this.metrics = new Metrics(this, 10000);
    this.installProcessHooks();
    this.debug(`started service=${o.serviceId} version=${o.serviceVersion ?? 'none'} (from ${o.release.source}${o.release.from ? ` ${o.release.from}` : ''}) endpoint=${o.endpoint}`);
    if (o.release.emptyOption) {
      this.log(`serviceVersion was passed but is empty; using ${o.serviceVersion ? `${o.serviceVersion} from ${o.release.source}` : 'no version'}. `
        + `Check where it comes from (npm_package_version is set only under npm run), or leave it out to use package.json.`);
    }
    if (!o.appKey) this.log('no OBZERVER_KEY set; sending without a key (accepted only by an open collector).');
    return this;
  }

  // ---------------------------------------------------------------- modules
  applyPatch(name: ModuleName, exportsObj: unknown, file?: string): unknown {
    if (!exportsObj || this.patched.has(exportsObj)) return exportsObj;
    const ins = this.options.instrument;
    try {
      // Connection-pool waits, before the query patches (each patch leaves the module object as it was).
      if (ins.pools && ((name === 'pg' && ins.pg) || (name === '@neondatabase/serverless' && ins.neon)) && patchPgPool(exportsObj)) this.frameworks.add('pg pool');
      if (ins.pools && name === 'mysql2' && ins.mysql2 && patchMysql2Pool(exportsObj)) this.frameworks.add('mysql2 pool');
      if (ins.pools && name === 'mssql' && ins.mssql && patchMssqlPool(exportsObj)) this.frameworks.add('mssql pool');
      if (name === 'express' && ins.express) instrumentExpress(this, exportsObj);
      else if (name === 'pg' && ins.pg && patchPg(exportsObj)) this.frameworks.add('pg');
      else if (name === 'mysql2' && ins.mysql2 && patchMysql2(exportsObj)) this.frameworks.add('mysql2');
      else if (name === 'ioredis' && ins.ioredis && patchIoredis(exportsObj)) this.frameworks.add('ioredis');
      else if (name === 'bullmq' && ins.bullmq && patchBullmq(exportsObj, this)) this.frameworks.add('bullmq');
      else if (name === 'node-cron' && ins.nodeCron && patchNodeCron(exportsObj, this)) this.frameworks.add('node-cron');
      else if (name === 'cron' && ins.cron && patchCron(exportsObj, this)) this.frameworks.add('cron');
      else if (name === 'graphql' && ins.graphql && file && patchGraphql(this, file)) this.frameworks.add('graphql');
      else if (name === 'pino' && ins.pino && this.options.forwardLogs && patchPino(exportsObj, file, this)) this.frameworks.add('pino');
      else if (name === 'winston' && ins.winston && this.options.forwardLogs && patchWinston(exportsObj, this)) this.frameworks.add('winston');
      else if (name === '@grpc/grpc-js' && ins.grpc && patchGrpc(exportsObj, this)) this.frameworks.add('grpc');
      else if (name === 'mongodb' && ins.mongodb && patchMongo(exportsObj, this)) this.frameworks.add('mongodb');
      // postgres.js 3 ships a CommonJS build to patch; 4 reports through its diagnostics channel (subscribed at start).
      else if (name === 'postgres' && ins.postgres && file && /[\\/]cjs[\\/]/.test(file) && patchPostgresJs(file)) this.frameworks.add('postgres');
      else if (name === 'better-sqlite3' && ins.betterSqlite3 && patchBetterSqlite3(exportsObj)) this.frameworks.add('better-sqlite3');
      else if (name === '@libsql/client' && ins.libsql && patchLibsql(file)) this.frameworks.add('libsql');
      else if (name === '@neondatabase/serverless' && ins.neon && patchPg(exportsObj)) this.frameworks.add('neon');
      else if (name === '@planetscale/database' && ins.planetscale && patchPlanetscale(exportsObj)) this.frameworks.add('planetscale');
      else if (name === 'tedious' && ins.mssql && patchTedious(exportsObj, file)) this.frameworks.add('tedious');
      else if (name === '@trpc/server' && ins.trpc && file && patchTrpc(file)) this.frameworks.add('trpc');
      this.patched.add(exportsObj);
    } catch (e) { this.debug(`failed to instrument ${name}`, e); }
    return exportsObj;
  }

  /** Matches app files whose exported classes are instrumented automatically (null when off). */
  autoMatch: ((file: string) => boolean) | null = null;
  private autoDone = new Set<string>();

  /** Instrument the classes a matching module exports. Safe to call more than once per file. */
  autoInstrumentModule(file: string, exports: unknown): void {
    try {
      const names = instrumentExports(exports);
      if (names.length && !this.autoDone.has(file)) {
        this.autoDone.add(file);
        this.debug(`auto-instrumented ${names.join(', ')} from ${path.relative(this.cwd, file)}`);
      }
    } catch (e) { this.debug('auto-instrument failed', file, e); }
  }

  private hookModules(): void {
    if (this.options.autoInstrument && this.options.autoInstrument.length) {
      this.autoMatch = fileMatcher(this.options.autoInstrument, this.cwd, path.relative);
      (globalThis as Record<symbol, unknown>)[AUTO_INSTRUMENT_HOOK] = (file: string, exports: unknown) => this.autoInstrumentModule(file, exports);
    }
    // Already loaded, or declared by the app: patch the shared copy now so a
    // later ESM `import` (which reuses the CommonJS cache) gets it too.
    const pkg = readPackage(this.cwd);
    const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})]);
    // 0.32.7: an app that declares @trpc/server has it patched before its entry is required (below), so its parts load
    // the patched chunks. Otherwise it's patched when first required or imported.
    if (this.options.instrument.trpc && declared.has('@trpc/server')) this.patchTrpcFrom(undefined);
    for (const n of MODULE_NAMES) {
      try {
        const resolved = require.resolve(n, { paths: [this.cwd] });
        if (require.cache[resolved] || declared.has(n)) this.applyPatch(n, require(resolved), resolved);
      } catch { /* not installed */ }
    }
    // 0.25.1: packages plugins patch (PluginApi.onModule), already loaded or declared by the app.
    for (const [n, hooks] of moduleHooks) {
      try {
        const resolved = require.resolve(n, { paths: [this.cwd] });
        if (require.cache[resolved] || declared.has(n)) { const exp = require(resolved); for (const h of hooks) h.patch(exp, resolved); }
      } catch { /* not installed */ }
    }
    this.routeEsmImports();
    // Anything required later (nested node_modules, lazy requires).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Module = require('node:module') as {
      _load: ((request: string, ...rest: unknown[]) => unknown) & { __obzerver?: boolean };
      _resolveFilename: (request: string, parent: unknown, isMain?: boolean) => string;
    };
    const origLoad = Module._load;
    if (!origLoad.__obzerver) {
      const agent = this;
      const load = function (this: unknown, request: string, ...rest: unknown[]) {
        // App files (relative or absolute paths) may hold classes to auto-instrument.
        let file: string | null = null;
        if (NEEDS_FILE.has(request) || (agent.autoMatch && (request.startsWith('.') || path.isAbsolute(request)))) {
          try { file = Module._resolveFilename(request, rest[0], rest[1] as boolean | undefined); } catch { /* let load throw */ }
        }
        // 0.32.7: an adapter (@trpc/server/adapters/express, …/fetch) takes resolveResponse when it loads: patch first.
        if (agent.options.instrument.trpc && request.startsWith('@trpc/server') && TRPC_SPECIFIER.test(request)) agent.patchTrpcFrom(rest[0], TRPC_SPECIFIER.exec(request)![1]);
        const out = origLoad.call(this, request, ...rest);
        const pluginHooks = moduleHooks.get(request);
        if (pluginHooks) {
          let f = file;
          if (!f) { try { f = Module._resolveFilename(request, rest[0], rest[1] as boolean | undefined); } catch { /* keep null */ } }
          for (const h of pluginHooks) h.patch(out, f);
        }
        if ((MODULE_NAMES as readonly string[]).includes(request)) agent.applyPatch(request as ModuleName, out, file ?? undefined);
        else if (file && agent.autoMatch!(file)) agent.autoInstrumentModule(file, out);
        return out;
      } as typeof origLoad;
      load.__obzerver = true;
      Module._load = load;
    }
    // Fastify announces every instance it creates on a diagnostics channel (v4+).
    if (this.options.instrument.fastify) {
      dc.subscribe('fastify.initialization', (msg) => {
        const f = (msg as { fastify?: unknown } | undefined)?.fastify;
        if (f) instrumentFastify(this, f);
      });
    }
  }

  /**
   * bullmq and node-cron ship separate ESM builds, so an ESM `import` would load an
   * unpatched copy. With module.registerHooks (Node 22.15+) those imports resolve to
   * the CommonJS build instead, which is the copy the SDK has patched.
   */
  private routeEsmImports(): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:module') as { registerHooks?: (hooks: { resolve?: ResolveHook; load?: LoadHook }) => unknown; createRequire: (p: string) => NodeJS.Require };
    if (typeof mod.registerHooks !== 'function') {
      if (this.autoMatch) this.debug('autoInstrument covers require() only on this Node.js version (ESM needs 22.15+)');
      return;
    }
    const wanted = [...DUAL_PACKAGES].filter((n) => this.isEnabled(n as ModuleName));
    // 0.25.1: packages plugins patch, served to import from the same CommonJS copy (with 'prefix', their subpaths too).
    const pluginExact = new Set<string>(), pluginPrefix: string[] = [];
    for (const [n, hs] of moduleHooks) {
      // 'prefix': every import from the package the module belongs to ("@scope/name" or "name").
      if (hs.some((h) => h.esm === 'prefix')) pluginPrefix.push(n.split('/').slice(0, n.startsWith('@') ? 2 : 1).join('/'));
      else if (hs.some((h) => h.esm)) pluginExact.add(n);
    }
    // 0.32.7: every @trpc/server import (the package and its adapters), so the adapters share the patched chunk.
    const trpc = this.options.instrument.trpc;
    // Turbopack imports packages kept out of the bundle under a hashed alias (@trpc/server-9d89d21a98088b71/adapters/fetch).
    const isTrpc = (s: string) => trpc && TRPC_SPECIFIER.test(s);
    const routed = (s: string) => wanted.includes(s) || pluginExact.has(s) || pluginPrefix.some((p) => s === p || s.startsWith(`${p}/`)) || isTrpc(s);
    const hooks: { resolve?: ResolveHook; load?: LoadHook } = {};
    if (wanted.length || pluginExact.size || pluginPrefix.length || trpc) {
      hooks.resolve = (specifier, context, nextResolve) => {
        if (routed(specifier) && context.conditions?.includes('import')) {
          try {
            const from = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : path.join(this.cwd, 'index.js');
            if (isTrpc(specifier)) {
              try { const f = mod.createRequire(from).resolve(TRPC_SPECIFIER.exec(specifier)![1]); if (patchTrpc(f)) this.frameworks.add('trpc'); } catch { /* not here */ }
            }
            const resolved = mod.createRequire(from).resolve(specifier);
            // Patch now if this copy was not loaded yet (e.g. a nested node_modules).
            const exp = require(resolved);
            if (wanted.includes(specifier)) this.applyPatch(specifier as ModuleName, exp, resolved);
            for (const h of moduleHooks.get(specifier) ?? []) h.patch(exp, resolved);
            return { url: pathToFileURL(resolved).href, format: 'commonjs', shortCircuit: true };
          } catch { /* fall through to the default resolution */ }
        }
        return nextResolve(specifier, context);
      };
    }
    const match = this.autoMatch;
    if (match) {
      // Append one line to matching modules that hands their classes to the SDK once they have run.
      hooks.load = (url, context, nextLoad) => {
        const result = nextLoad(url, context);
        if (!url.startsWith('file:') || result.source == null) return result;
        let file: string;
        try { file = fileURLToPath(url.split('?')[0]); } catch { return result; }
        if (!match(file)) return result;
        const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source as Uint8Array).toString('utf8');
        const suffix = autoInstrumentSuffix(source, result.format, file);
        return suffix ? { ...result, source: source + suffix } : result;
      };
    }
    // 0.33.2: imports don't show in Node's module cache, so they are noted as they resolve.
    const packages = this.packages;
    if (packages) {
      const inner = hooks.resolve;
      hooks.resolve = (specifier, context, nextResolve) => {
        const r = inner ? inner(specifier, context, nextResolve) : nextResolve(specifier, context);
        if (context.conditions?.includes('import')) packages.imported((r as { url: string }).url, context.parentURL);
        return r;
      };
    }
    if (!hooks.resolve && !hooks.load) return;
    try { mod.registerHooks(hooks); if (packages) packages.seesImports = true; } catch (e) { this.debug('registerHooks failed', e); }
  }

  /** 0.32.7: patch the copy of @trpc/server a module (or the app, with no parent) would load. */
  patchTrpcFrom(parent?: unknown, pkg = '@trpc/server'): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Module = require('node:module') as { _resolveFilename: (request: string, parent: unknown) => string };
      const file = parent ? Module._resolveFilename(pkg, parent) : require.resolve(pkg, { paths: [this.cwd] });
      // Before the package's entry loads: its parts pick up the patched chunks as they load.
      if (patchTrpc(file)) this.frameworks.add('trpc');
    } catch { /* not installed where this module looks */ }
  }

  private isEnabled(name: ModuleName): boolean {
    const ins = this.options.instrument as Record<string, boolean>;
    return ins[OPTION_OF[name] ?? name] ?? false;
  }

  // ---------------------------------------------------------------- http
  /** 0.32.0: framework adapters that name a request from what only they know (Next.js server actions). */
  readonly httpNamers: Array<(trace: Trace, req: IncomingMessage, res: ServerResponse) => void> = [];

  startHttp(req: IncomingMessage, res: ServerResponse): Trace | null {
    const method = (req.method || 'GET').toUpperCase();
    const rawPath = String(req.url || '/').split('?')[0];
    if (req.headers['x-obzerver-internal']) return null;
    if (method === 'OPTIONS' && !this.options.tracePreflights) return null;
    for (const rule of this.options.http.ignore) if (matchIgnore(rule, method, rawPath, req)) return null;
    const remote = parseTraceparent(req.headers.traceparent);
    const sampled = remote ? remote.sampled : Math.random() < this.options.tracesSampleRate;
    const trace = new Trace({ kind: 'http', name: method, traceId: remote?.traceId, parentSpanId: remote?.parentSpanId, sampled });
    trace.method = method;
    trace.path = rawPath;
    trace.response = res;
    this.inflight++;
    const done = () => this.finishHttp(trace, req, res);
    res.once('finish', done);
    res.once('close', done);
    return trace;
  }

  recordRequestError(trace: Trace, err: unknown): void {
    if (!trace || !err || trace.errors.some((e) => e.raw === err)) return;
    trace.errors.push({ raw: err, at: nowMs() });
  }

  private finishHttp(trace: Trace, req: IncomingMessage, res: ServerResponse): void {
    if (trace.finished) return;
    trace.finished = true;
    this.inflight = Math.max(0, this.inflight - 1);
    try {
      for (const end of trace.openSpans) end();
      trace.root.finish();
      const aborted = !res.writableFinished;
      const status = aborted ? 499 : res.statusCode;
      for (const name of this.httpNamers) { try { name(trace, req, res); } catch { /* an adapter failed: the usual name */ } }
      // A 404 with no route is "(unmatched)" only when nothing answered it (the framework's own not-found). A 404 the app
      // sent from a middleware mounted on a path (tRPC's NOT_FOUND, a CMS's missing page) is named by its path (0.32.3).
      const httpRoute = trace.route || (status === 404 && trace.answering.size === 0 ? null : normalizePath(trace.path));
      const fwReq = (trace.frameworkRequest || req) as { user?: Record<string, unknown>; body?: unknown; params?: Record<string, unknown> };
      // GraphQL: named after the operation (QUERY GetOrders), not the endpoint (POST /graphql).
      let gql = trace.graphql;
      if (!gql && this.options.instrument.graphql && /graphql/i.test(trace.path) && (trace.method === 'POST' || trace.method === 'GET')) {
        // Never reached execute() (a parse or validation error): name it from the request.
        const q = trace.method === 'GET' ? Object.fromEntries(new URLSearchParams(String(req.url || '').split('?')[1] || '')) : fwReq.body;
        const op = operationFromBody(q);
        // A query that didn't run failed parsing or validation, whatever status the server chose.
        if (op) gql = { ...op, errors: 0, clientErrors: status < 500 ? 1 : 0 };
      }
      // 0.32.7: tRPC: named after its procedure (QUERY user.byId), stored as a TRPC request (its own tab on Requests).
      const trpcCalls = !gql && trace.trpc ? trace.trpc.calls : [];
      const one: TrpcCall | null = trpcCalls.length === 1 ? trpcCalls[0] : null;
      const method = gql ? gql.type.toUpperCase() : trpcCalls.length ? 'TRPC' : trace.method;
      const route = trace.operationId ?? (gql ? operationLabel(gql) : one ? one.path : httpRoute);
      trace.name = one && !trace.operationId ? `${one.type === 'unknown' ? trace.method : one.type.toUpperCase()} ${one.path}` : `${method} ${route || '(unmatched)'}`;
      const gqlFailed = !!gql && gql.errors > 0;
      let userId = trace.userId;
      try {
        if (!userId && this.options.http.getUserId) userId = (this.options.http.getUserId(fwReq) ?? null) as string | null;
        if (!userId && fwReq.user) userId = (fwReq.user.id ?? fwReq.user.sub ?? fwReq.user.userId ?? null) as string | null;
      } catch { /* user hook failed */ }
      let tenantId = trace.tenantId;
      try {
        if (!tenantId && this.options.http.getTenantId) tenantId = (this.options.http.getTenantId(fwReq) ?? null) as string | null;
        const u = fwReq.user;
        if (!tenantId && u && typeof u === 'object') tenantId = (u.tenantId ?? u.tenant_id ?? u.orgId ?? u.organizationId ?? u.org_id ?? null) as string | null;
      } catch { /* tenant hook failed */ }
      if (tenantId != null) trace.tenantId = String(tenantId);
      // tRPC catches what a procedure throws: the error is the procedure's, recorded here (a 4xx code is handled).
      if (one && one.error != null && !trace.errors.some((e) => e.raw === one.error)) trace.errors.push({ raw: one.error, at: one.end ?? nowMs() });
      const unhandled = status >= 500 || gqlFailed;
      // The app answered 5xx itself, with no error thrown or captured (a client that returns `{ error }`, as supabase-js
      // does): the last error it logged says what failed.
      if (status >= 500 && !gqlFailed && !trace.errors.length && !trace.handledErrors && trace.loggedError) trace.errors.push(trace.loggedError);
      const duration = trace.root.duration;
      const errorEvents = trace.errors.map((e) => {
        const s = statusOf(e.raw);
        // A GraphQL client error (bad input, unauthenticated) is handled even when the operation failed.
        const client = (!!gql && !!e.raw && typeof e.raw === 'object' && CLIENT_ERRORS.has(e.raw)) || (!!one && e.raw === one.error && trpcStatus(one.code) < 500);
        return this.makeErrorEvent(e.raw, trace, { status, unhandled: unhandled && !client && (gqlFailed || s === undefined || s >= 500), route: trace.name });
      });
      const cap = this.options.http.capture;
      let capture: CaptureData | undefined;
      if (cap && (unhandled || errorEvents.length || duration >= cap.slowerThanMs)) {
        const headers: Record<string, unknown> = {};
        for (const h of [...DEFAULT_CAPTURE_HEADERS, ...(Array.isArray(cap.headers) ? cap.headers : [])]) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
        capture = { headers: this.tr(headers), reason: unhandled ? 'failed' : errorEvents.length ? 'error' : 'slow' };
        const q = String(req.url || '').split('?')[1];
        if (q) capture.query = this.trs(q).slice(0, 2000);
        if (cap.body) {
          const body = fwReq.body ?? (req as { body?: unknown }).body;
          if (body !== undefined) {
            const max = (typeof cap.body === 'object' && cap.body.maxBytes) || 4096;
            const s = typeof body === 'string' ? this.trs(body) : JSON.stringify(this.tr(body));
            capture.body = s.length > max ? `${s.slice(0, max)}…` : s;
          }
        }
      }
      // What the request carried, on every request: params, query and the body's shape (GraphQL has its document instead).
      let request: import('./protocol').RequestInfo | undefined;
      if (this.options.http.requestDetails) {
        request = {};
        const params = fwReq.params;
        if (params && typeof params === 'object') {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(params).slice(0, 20)) if (v != null && v !== '') out[k] = this.trs(String(v)).slice(0, 200);
          if (Object.keys(out).length) request.params = out;
        }
        const q = String(req.url || '').split('?')[1];
        // As it came (redacted), or (0.32.3, queryValues: false) only its shape, for query strings that carry personal data.
        if (q) request.query = (this.options.http.queryValues ? this.trs(q) : queryShape(q)).slice(0, 2000);
        const body = fwReq.body ?? (req as { body?: unknown }).body;
        if (!gql && body !== undefined && body !== null && !(typeof body === 'object' && !Buffer.isBuffer(body) && !Array.isArray(body) && !Object.keys(body).length)) {
          request.bodyShape = shapeOf(body);
          const always = cap && (cap.body === 'always' || (typeof cap.body === 'object' && cap.body?.always));
          if (always) {
            const max = (typeof cap.body === 'object' && cap.body?.maxBytes) || 4096;
            const s = typeof body === 'string' ? this.trs(body) : Buffer.isBuffer(body) ? `(${body.length} bytes)` : JSON.stringify(this.tr(body));
            request.body = s.length > max ? `${s.slice(0, max)}…` : s;
          }
        }
        if (!Object.keys(request).length) request = undefined;
      }
      const security = this.securityOf(req, res, trace, route, status, fwReq.body ?? (req as { body?: unknown }).body);
      // A batch (httpBatchLink) runs several procedures in one request: each is kept as its own request.
      if (trpcCalls.length > 1 && !trace.operationId) {
        this.emitTrpcBatch(trace, trpcCalls, { request, userId: userId != null ? String(userId) : null, tenantId: tenantId != null ? String(tenantId) : null, status, capture,
          query: String(req.url || '').split('?')[1] || '', body: fwReq.body ?? (req as { body?: unknown }).body, security });
        return;
      }
      this.emitTrace(trace, {
        request,
        graphql: gql ? { ...gql, document: gql.document ? this.trs(gql.document) : undefined } : undefined,
        failMessage: gqlFailed ? `${gql!.errors} GraphQL error${gql!.errors === 1 ? '' : 's'} in the response` : null,
        method, route: route ? this.trs(route) : '(unmatched)', path: this.trs(trace.path), status,
        userId: userId != null ? String(userId) : null, tenantId: tenantId != null ? String(tenantId) : null, unhandled, capture, errorEvents,
        slow: !!cap && duration >= cap.slowerThanMs, security,
      });
    } catch (e) { this.debug('finishHttp failed', e); }
  }

  /**
   * 0.33.1: a sign-in, a probe for a private file, or input written to be run: what the Security page needs, with the
   * caller's address. Undefined for every other request, so addresses of ordinary callers never leave the process.
   */
  private securityOf(req: IncomingMessage, res: ServerResponse, trace: Trace, route: string | null, status: number, body: unknown): WireSecurity | undefined {
    try {
      const o = this.options.security;
      const query = String(req.url || '').split('?')[1] ?? null;
      const out: WireSecurity = {};
      const signIn = isSignIn(trace.method, trace.path, o.signInRoutes) || (!!route && !!trace.trpc && isSignIn('TRPC', route, o.signInRoutes));
      if (signIn && signInFailed(status)) out.signIn = 'failed'; else if (signIn && signInOk(status)) out.signIn = 'ok';
      const probe = probeOf(trace.path, status);
      if (probe) {
        out.probe = probe.what;
        // An app that answers every path with its own page (a single-page app) hasn't given the file away.
        const type = String(res.getHeader('content-type') ?? '');
        if (probe.file && status >= 200 && status < 300 && !/text\/html/i.test(type)) out.served = true;
      }
      // The body only when the app chose to record bodies: what is matched is shown.
      const cap = this.options.http.capture;
      const text = cap && cap.body && body !== undefined && body !== null && !Buffer.isBuffer(body) ? (typeof body === 'string' ? body : JSON.stringify(body)).slice(0, 8192) : null;
      const inj = injectionOf({ path: trace.path, query, body: text });
      if (inj) out.injection = { ...inj, where: this.trs(inj.where), sample: this.options.http.queryValues || !inj.where.startsWith('query') ? this.trs(inj.sample) : '' };
      if (!out.signIn && !out.probe && !out.injection) return undefined;
      if (out.signIn) out.account = this.accountOf(body);
      if (o.clientAddress) out.client = (this.readClient ??= clientAddressReader(o.trustProxy))(req);
      return out;
    } catch (e) { this.debug('security check failed', e); return undefined; }
  }
  private readClient: ((req: IncomingMessage) => string | null) | null = null;

  /** The account a sign-in names, as the same pseudonym its email has everywhere else; never the name itself. */
  private accountOf(body: unknown): string | null {
    if (!body || typeof body !== 'object' || !this.options.appKey) return null;
    const b = body as Record<string, unknown>;
    const v = [b.email, b.username, b.userName, b.login, b.identifier, b.user, b.phone].find((x) => typeof x === 'string' && x.trim());
    if (typeof v !== 'string') return null;
    const name = v.trim().slice(0, 320);
    const email = name.includes('@');
    return `${email ? '[EMAIL' : '[USER'}:${pseudonymToken(pseudonymSecret(this.options.appKey), 'email', normalizePii('email', name))}]`;
  }

  makeErrorEvent(err: unknown, trace: Trace | null, { status, unhandled, route }: { status?: number | null; unhandled: boolean; route?: string | null }): WireError {
    const found = new Set<string>();
    const ev = buildError(err, { cwd: this.cwd, redactor: this.watching(found), sourceOptions: this.options.sourceContext, handled: !unhandled });
    if (found.size) this.reportSecrets(found, 'error', { logger: null, level: 'error', operation: route || trace?.name ? this.trs((route || trace?.name)!) : null, traceId: trace ? trace.traceId : null, sample: ev.message, frame: firstAppFrame(ev.frames ?? []) });
    return {
      ...ev,
      handled: !unhandled,
      httpStatus: status ?? null,
      traceId: trace ? trace.traceId : null,
      operation: route || trace?.name ? this.trs((route || trace?.name)!) : null,
      kind: trace ? trace.kind : 'process',
      userId: trace?.userId ? String(trace.userId) : null,
      tenantId: trace?.tenantId ? String(trace.tenantId) : null,
    };
  }

  // ---------------------------------------------------------------- serialization
  serializeSpans(trace: Trace): WireSpan[] {
    const t0 = trace.root.start;
    const tEnd = trace.root.end ?? nowMs();
    for (const s of trace.spans) if (s.end === null) { s.end = tEnd; s.attrs.incomplete = true; }
    const children = new Map<string, typeof trace.spans>();
    for (const s of trace.spans) {
      if (!s.parentId) continue;
      if (!children.has(s.parentId)) children.set(s.parentId, []);
      children.get(s.parentId)!.push(s);
    }
    // Self time = own duration minus the union of its descendants' intervals inside it. Descendants, not only
    // children: GraphQL runs a field's resolvers after its parent's resolver has returned, so they sit outside it.
    const descendants = (id: string): typeof trace.spans => {
      const out: typeof trace.spans = [];
      const stack = [...(children.get(id) || [])];
      while (stack.length) { const c = stack.pop()!; out.push(c); stack.push(...(children.get(c.id) || [])); }
      return out;
    };
    const selfOf = (s: typeof trace.spans[number]): number => {
      const end = s.end!;
      const kids = descendants(s.id).map((c) => [Math.max(c.start, s.start), Math.min(c.end!, end)] as const).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
      let covered = 0; let curS = -1; let curE = -1;
      for (const [a, b] of kids) {
        if (a > curE) { if (curE > curS) covered += curE - curS; curS = a; curE = b; } else curE = Math.max(curE, b);
      }
      if (curE > curS) covered += curE - curS;
      return Math.max(0, (end - s.start) - covered);
    };
    let out: WireSpan[] = trace.spans.map((s) => ({
      id: s.id, parentId: s.parentId, name: s.name, kind: s.kind,
      start: +(s.start - t0).toFixed(3), duration: +(s.end! - s.start).toFixed(3), self: +selfOf(s).toFixed(3),
      attrs: Object.keys(s.attrs).length ? this.spanAttrs(s.kind, s.attrs) : undefined, error: s.error ? this.trs(s.error) : undefined,
    }));
    const sc = this.options.spanCollapse;
    if (sc) out = collapseSpans(out, sc.threshold, sc.keepSlowest);
    // What reaches the collector is capped too; the request says how much was left out, and why.
    const root = out.find((x) => x.id === trace.root.id);
    const MAX_SENT = 2000;
    const dropped = Math.max(0, out.length - MAX_SENT);
    if (root && (trace.unrecorded || dropped)) {
      root.attrs = { ...(root.attrs || {}), ...(trace.unrecorded ? { unrecordedSpans: trace.unrecorded } : {}), ...(dropped ? { droppedSpans: dropped } : {}) };
    }
    return dropped ? out.slice(0, MAX_SENT) : out;
  }

  /** Whether `skipSpans` drops this request's spans. A function that throws keeps them (and is reported once). */
  private skipsSpans(trace: Trace, f: EmitFields, failed: boolean): boolean {
    const rule = this.options.skipSpans;
    if (!rule) return false;
    const status = f.status ?? (failed ? 500 : null);
    if (Array.isArray(rule)) return status != null && rule.includes(status);
    try {
      const firstErr = f.errorEvents.find((e) => !e.handled) || f.errorEvents[0];
      return !!rule({ statusCode: status, duration: trace.root.duration, method: f.method || null, route: f.route || null, errorClass: firstErr ? firstErr.class : null });
    } catch (e) {
      if (!this.skipSpansFailed) { this.skipSpansFailed = true; this.debug(`skipSpans threw, keeping spans: ${(e as Error).message}`); }
      return false;
    }
  }
  private skipSpansFailed = false;

  /**
   * Tail sampling (0.25.1): why a run the head sampler passed over keeps its spans anyway, or null to drop them.
   * Without tail sampling only failures and errors are kept (as before 0.25.1, minus slow requests).
   */
  private tailKeep(trace: Trace, f: EmitFields, failed: boolean): 'failed' | 'error' | 'slow' | 'expensive' | 'rule' | null {
    if (failed) return 'failed';
    if (f.errorEvents.length > 0 || trace.handledErrors > 0) return 'error';
    const ts = this.options.tailSampling;
    if (!ts) return f.slow ? 'slow' : null;
    const durationMs = trace.root.duration;
    if (durationMs >= (trace.kind === 'job' ? ts.slowJobMs : ts.slowMs)) return 'slow';
    let llmCalls = 0, llmTokens = 0;
    for (const s of trace.spans) {
      if (s.kind !== 'llm') continue;
      llmCalls++;
      llmTokens += (Number(s.attrs.inputTokens) || 0) + (Number(s.attrs.outputTokens) || 0);
    }
    if (llmTokens >= ts.expensiveTokens) return 'expensive';
    if (ts.keep) {
      try {
        if (ts.keep({ kind: trace.kind, name: trace.name, route: f.route || null, status: f.status ?? null, durationMs, failed, llmCalls, llmTokens })) return 'rule';
      } catch (e) {
        if (!this.tailKeepFailed) { this.tailKeepFailed = true; this.log(`tailSampling.keep threw, so it keeps nothing: ${(e as Error).message}`); }
      }
    }
    return null;
  }
  private tailKeepFailed = false;

  /**
   * 0.32.7: one request per procedure of a tRPC batch. Each starts when the request did and ends when its procedure
   * did (what the client waits for with httpBatchStreamLink), carries the request's shared spans (middleware, context)
   * and its own procedure's, and fails only on its own error. The first keeps the request's trace id.
   */
  private emitTrpcBatch(trace: Trace, calls: TrpcCall[], f: { request?: import('./protocol').RequestInfo; userId: string | null; tenantId: string | null; status: number; capture?: CaptureData; query: string; body: unknown; security?: WireSecurity }): void {
    // Each procedure's own input: a batch sends them keyed by position, in ?input= (queries) or the body (mutations).
    let queryInputs: Record<string, unknown> | null = null;
    try { const raw = new URLSearchParams(f.query).get('input'); if (raw) queryInputs = JSON.parse(raw) as Record<string, unknown>; } catch { /* not JSON */ }
    const bodyInputs = f.body && typeof f.body === 'object' && !Buffer.isBuffer(f.body) ? f.body as Record<string, unknown> : null;
    const requestOf = (i: number): import('./protocol').RequestInfo | undefined => {
      if (!f.request) return undefined;
      const r = { ...f.request };
      if (r.query && queryInputs && String(i) in queryInputs) {
        const q = `input=${encodeURIComponent(JSON.stringify(queryInputs[String(i)] ?? null))}`;
        r.query = (this.options.http.queryValues ? this.trs(q) : queryShape(q)).slice(0, 2000);
      }
      if (bodyInputs && String(i) in bodyInputs) {
        const mine = bodyInputs[String(i)];
        if (mine !== undefined && mine !== null) r.bodyShape = shapeOf(mine); else delete r.bodyShape;
        if (r.body !== undefined) { const s = JSON.stringify(this.tr(mine ?? null)); r.body = s.length > 4096 ? `${s.slice(0, 4096)}…` : s; }
      }
      return r;
    };
    const own = new Map<string, number>();
    const procSpans = new Set(calls.map((c) => c.span).filter((x): x is Span => !!x));
    // Which call each span belongs to: a procedure span and everything under it.
    const byId = new Map(trace.spans.map((x) => [x.id, x]));
    const callOf = (x: Span): number => {
      if (own.has(x.id)) return own.get(x.id)!;
      let i = -1;
      if (procSpans.has(x)) i = calls.findIndex((c) => c.span === x);
      else if (x.parentId && byId.has(x.parentId)) i = callOf(byId.get(x.parentId)!);
      own.set(x.id, i);
      return i;
    };
    const base = trace.path.replace(/\/[^/]*$/, '');
    calls.forEach((c, i) => {
      const t = new Trace({ kind: 'http', name: `${c.type === 'unknown' ? trace.method : c.type.toUpperCase()} ${c.path}`, traceId: i === 0 ? trace.traceId : undefined, parentSpanId: trace.parentSpanId, sampled: trace.sampled });
      t.root.start = trace.root.start;
      t.root.end = Math.max(trace.root.start, c.end ?? trace.root.end ?? nowMs());
      t.method = 'TRPC'; t.path = `${base}/${c.path}`; t.route = c.path;
      Object.assign(t.tags, trace.tags);
      t.userId = trace.userId; t.tenantId = trace.tenantId;
      for (const x of trace.spans) {
        if (x === trace.root) continue;
        const k = callOf(x);
        if (k !== -1 && k !== i) continue;
        const copy = new Span(t, x.name, x.kind, x.parentId === trace.root.id ? t.root.id : x.parentId, x.attrs);
        (copy as { id: string }).id = x.id;
        copy.start = x.start; copy.end = x.end; copy.error = x.error;
      }
      const status = c.code ? trpcStatus(c.code) : f.status < 400 ? f.status : 200;
      const unhandled = status >= 500;
      if (unhandled && c.error != null) t.root.fail(c.error);
      const errorEvents = c.error != null ? [this.makeErrorEvent(c.error, t, { status, unhandled, route: t.name })] : [];
      this.emitTrace(t, {
        request: requestOf(i), method: 'TRPC', route: this.trs(c.path), path: this.trs(t.path), status,
        userId: f.userId, tenantId: f.tenantId, unhandled, errorEvents, capture: unhandled || errorEvents.length ? f.capture : undefined,
        failMessage: null, slow: false, security: i === 0 ? f.security : undefined,
      });
    });
  }

  emitTrace(trace: Trace, f: EmitFields): void {
    if (!this.transport) return;
    const failed = !!(f.unhandled || f.failed);
    const skipped = trace.kind === 'http' && this.skipsSpans(trace, f, failed);
    const keptBy = skipped ? null : trace.sampled ? 'sampled' : this.tailKeep(trace, f, failed);
    const keepSpans = keptBy !== null;
    const firstErr = f.errorEvents.find((e) => !e.handled) || f.errorEvents[0];
    for (const ev of f.errorEvents) this.transport.push('errors', { ...ev, userId: ev.userId || f.userId || null, tenantId: ev.tenantId || f.tenantId || null, ts: Math.round(trace.start) });
    this.transport.push('traces', {
      traceId: trace.traceId,
      spanId: trace.root.id,
      parentSpanId: trace.parentSpanId,
      kind: trace.kind,
      name: this.trs(trace.name),
      method: f.method || null,
      route: f.route || null,
      path: f.path || null,
      status: f.status ?? null,
      ts: Math.round(trace.start),
      duration: +trace.root.duration.toFixed(3),
      userId: f.userId || (trace.userId ? String(trace.userId) : null),
      tenantId: f.tenantId || (trace.tenantId ? String(trace.tenantId) : null),
      failed,
      errorClass: firstErr ? firstErr.class : null,
      fingerprint: firstErr ? firstErr.fingerprint : null,
      errorMessage: firstErr ? firstErr.message.slice(0, 300) : (f.failMessage || null),
      tags: Object.keys(trace.tags).length ? this.tr(trace.tags) : undefined,
      capture: f.capture,
      ...(f.request ? { request: f.request } : {}),
      queue: f.queue || null,
      queueWait: f.queueWait ?? null,
      attempt: f.attempt ?? null,
      sampled: keepSpans,
      ...(keptBy && keptBy !== 'sampled' ? { keptBy } : {}),
      ...(skipped ? { spansSkipped: true } : {}),
      spans: keepSpans ? this.serializeSpans(trace) : undefined,
      ...(f.graphql ? { graphql: f.graphql } : {}),
      ...(f.rpc ? { rpc: f.rpc } : {}),
      ...(f.security ? { security: f.security } : {}),
    });
  }

  // ---------------------------------------------------------------- gRPC
  /**
   * Start a trace for an incoming gRPC call (path /package.Service/Method), continuing the caller's trace when its
   * metadata carries a traceparent. It shows on Requests under gRPC, named GRPC package.Service/Method.
   */
  startRpc(path: string, traceparent: unknown): Trace | null {
    if (!this.transport) return null;
    const remote = parseTraceparent(traceparent);
    const sampled = remote ? remote.sampled : Math.random() < this.options.tracesSampleRate;
    const name = `GRPC ${path.replace(/^\//, '')}`;
    const trace = new Trace({ kind: 'http', name, traceId: remote?.traceId, parentSpanId: remote?.parentSpanId, sampled });
    trace.method = 'GRPC';
    trace.path = path;
    trace.route = path;
    this.inflight++;
    return trace;
  }

  /** Finish an incoming gRPC call: its status code, the error it ended with, messages each way, the request's shape. */
  finishRpc(trace: Trace, f: { code: number; err?: unknown; type: RpcInfo['type']; messagesIn?: number; messagesOut?: number; request?: unknown }): void {
    if (trace.finished) return;
    trace.finished = true;
    this.inflight--;
    try {
      for (const end of trace.openSpans) end();
      const status = grpcHttpStatus(f.code);
      const unhandled = status >= 500;
      if (f.err && unhandled) trace.root.fail(f.err);
      trace.root.finish();
      const [service, method] = trace.path.replace(/^\//, '').split('/');
      const raws = trace.errors.map((e) => e.raw);
      if (f.err && f.code !== 0 && f.code !== 1 && !raws.includes(f.err)) raws.push(f.err);
      const errorEvents = raws.map((raw) => this.makeErrorEvent(raw, trace, { status, unhandled, route: trace.name }));
      let request: import('./protocol').RequestInfo | undefined;
      if (this.options.http.requestDetails && f.request != null && typeof f.request === 'object') {
        request = { bodyShape: shapeOf(f.request) };
        const cap = this.options.http.capture;
        if (cap && (cap.body === 'always' || (typeof cap.body === 'object' && cap.body?.always))) {
          const max = (typeof cap.body === 'object' && cap.body?.maxBytes) || 4096;
          const text = JSON.stringify(this.tr(f.request));
          request.body = text.length > max ? `${text.slice(0, max)}…` : text;
        }
      }
      const cap = this.options.http.capture;
      const codeName = GRPC_CODES[f.code] ?? `CODE ${f.code}`;
      this.emitTrace(trace, {
        method: 'GRPC', route: trace.path, path: trace.path, status, unhandled, errorEvents, request,
        userId: trace.userId, tenantId: trace.tenantId,
        failMessage: unhandled ? `gRPC ${codeName}${f.err ? `: ${String((f.err as Error).message ?? f.err).slice(0, 200)}` : ''}` : null,
        slow: !!cap && trace.root.duration >= cap.slowerThanMs,
        rpc: { system: 'grpc', service: service || '', method: method || '', type: f.type, code: f.code, messagesIn: f.messagesIn, messagesOut: f.messagesOut },
      });
    } catch (e) { this.debug('finishRpc failed', e); }
  }

  // ---------------------------------------------------------------- jobs
  /** Run one invocation of fn as its own job trace (used by job() and the BullMQ/cron instrumentations). */
  runJob<R>(name: string, fn: () => R, meta: JobMeta, auto = false): R {
    if (!this.transport) return fn();
    // A manual job()/bullmq() wrapper running directly inside an auto-instrumented job: reuse that trace.
    const cur = als.getStore();
    if (!auto && cur && cur.trace.kind === 'job' && cur.trace.autoJob && cur.span === cur.trace.root && !cur.trace.finished) return fn();
    const trace = new Trace({ kind: 'job', name: meta.name || name, sampled: Math.random() < this.options.tracesSampleRate });
    trace.autoJob = auto;
    const finish = (err?: unknown): void => {
      if (trace.finished) return;
      trace.finished = true;
      for (const end of trace.openSpans) end();
      if (err) trace.root.fail(err);
      trace.root.finish();
      const errorEvents = err ? [this.makeErrorEvent(err, trace, { unhandled: true, route: trace.name })] : [];
      this.emitTrace(trace, {
        route: trace.name, status: err ? 500 : 200, failed: !!err, errorEvents, failMessage: err ? String((err as Error).message ?? err) : null,
        queue: meta.queue || 'default', queueWait: meta.queueWait ?? null, attempt: meta.attempt ?? 1, slow: false,
      });
    };
    return als.run({ trace, span: trace.root }, () => {
      let out: R;
      try { out = fn(); } catch (e) { finish(e); throw e; }
      if (isThenable(out)) return Promise.resolve(out).then((v) => { finish(); return v; }, (e: unknown) => { finish(e); throw e; }) as R;
      finish();
      return out;
    });
  }

  job<A extends unknown[], R>(name: string, fn: (...args: A) => R, opts: JobOptions<A> = {}): (...args: A) => R {
    const agent = this;
    return function obzerverJob(this: unknown, ...args: A): R {
      const meta = opts.meta?.(...args) || {};
      return agent.runJob(name, () => fn.apply(this, args), { ...meta, queue: meta.queue || opts.queue });
    };
  }

  // ---------------------------------------------------------------- logs, errors, process
  currentTraceId(): string | null { return currentTrace()?.traceId ?? null; }

  recordLog(level: string, message: string, logger: string | null, attrs?: Record<string, unknown>, err?: Error): void {
    if (!this.transport || !this.options.forwardLogs) return;
    const store = als.getStore();
    const t = store?.trace;
    if (t && !t.finished && t.kind === 'http' && (level === 'error' || level === 'fatal') && (err || message)) t.loggedError = { raw: err ?? loggedError(String(message)), at: nowMs() };
    if (t) t.logs++;
    const found = new Set<string>();
    const kinds: ScrubFound = {};
    const text = this.redact.logs.text(String(message), kinds, (r) => found.add(r)).slice(0, 8000);
    const cleanAttrs = attrs ? this.redact.logs.value(attrs, kinds, (r) => found.add(r)) : undefined;
    this.redacted.add('logs', kinds);
    this.transport.push('logs', {
      ts: Date.now(), level, message: text, logger: logger || null,
      traceId: t ? t.traceId : null, spanId: store?.span ? store.span.id : null,
      attrs: cleanAttrs,
    });
    if (found.size) this.reportSecrets(found, 'log', { logger: logger || null, level, operation: t ? this.trs(t.name) : null, traceId: t ? t.traceId : null, sample: text });
  }

  /** The agent's redactor, also collecting which secret rules matched. */
  private watching(found: Set<string>): Redactor {
    // 0.25.4: error messages and stacks get the logs' rules (personal data too: "no account for dana@example.com").
    const kinds: ScrubFound = {};
    const done = () => this.redacted.add('logs', kinds);
    return {
      string: (x, f) => { const out = this.redact.logs.text(x, kinds, (r) => { found.add(r); f?.(r); }); done(); for (const k in kinds) delete kinds[k]; return out; },
      value: (v, f) => { const out = this.redact.logs.value(v, kinds, (r) => { found.add(r); f?.(r); }); done(); for (const k in kinds) delete kinds[k]; return out; },
    };
  }

  /** Traces' rules over a value or a string, counting what was taken out (0.25.4). */
  private tr<T>(v: T): T { const k: ScrubFound = {}; const out = this.redact.traces.value(v, k); this.redacted.add('traces', k); return out; }
  private trs(v: string): string { const k: ScrubFound = {}; const out = this.redact.traces.text(v, k); this.redacted.add('traces', k); return out; }
  /** A span's attributes: database spans get the SQL rules, LLM spans were scrubbed by the plugin (secrets again
   *  here), the rest get the traces' rules. */
  private spanAttrs(kind: string, attrs: Record<string, unknown>): Record<string, unknown> {
    if (kind === 'llm') return this.redactor.value(attrs);
    const signal: RedactionSignal = kind === 'db' || kind === 'orm' || kind === 'pool' ? 'sql' : 'traces';
    const k: ScrubFound = {};
    const out = this.redact[signal].value(attrs, k);
    this.redacted.add(signal, k);
    return out;
  }

  private readonly secretSeen = new Map<string, { at: number; pending: number }>();
  /**
   * A secret was about to leave the process in a log line or an error message. It is already redacted;
   * report that it happened, and where, so the code that logs it can be fixed. Each place is reported at
   * most once a minute; repeats in between are counted into the next report.
   */
  reportSecrets(rules: Set<string>, source: 'log' | 'error' | 'llm-prompt' | 'llm-response', where: { logger: string | null; level: string | null; operation: string | null; traceId: string | null; sample: string; frame?: StackFrame | null }): void {
    if (!this.transport) return;
    const now = Date.now();
    for (const rule of rules) {
      const key = `${source}|${rule}|${where.logger}|${where.operation}`;
      const seen = this.secretSeen.get(key);
      if (seen && now - seen.at < 60000) { seen.pending++; continue; }
      this.secretSeen.set(key, { at: now, pending: 0 });
      if (this.secretSeen.size > 500) this.secretSeen.delete(this.secretSeen.keys().next().value as string);
      // 0.26.4: the line that wrote it. Errors bring their own stack; a log line or an LLM call is still on the stack.
      if (where.frame === undefined) {
        try { where = { ...where, frame: callSite(this.cwd, (l) => this.watching(new Set()).string(l)) }; } catch { where = { ...where, frame: null }; }
      }
      this.transport.push('secrets', { ts: now, source, rule, ...where, sample: where.sample.slice(0, 300), count: 1 + (seen?.pending ?? 0) });
    }
  }

  captureError(err: unknown, extra: { handled?: boolean; operation?: string; standalone?: boolean } = {}): void {
    if (!this.transport || !err) return;
    const t = currentTrace();
    if (t && !t.finished && !extra.standalone) {
      // Handled inside a request: record as an error event on the trace.
      const ev = this.makeErrorEvent(err, t, { unhandled: false, route: t.name });
      t.handledErrors++;
      this.transport.push('errors', { ...ev, handled: extra.handled ?? true, ts: Date.now() });
      const span = currentSpan();
      if (span) span.attrs.error = ev.message.slice(0, 200);
      return;
    }
    const ev = this.makeErrorEvent(err, null, { unhandled: extra.handled === undefined ? true : !extra.handled, route: extra.operation || null });
    this.transport.push('errors', { ...ev, ts: Date.now() });
  }

  private installProcessHooks(): void {
    process.on('uncaughtExceptionMonitor', (err) => {
      try {
        this.captureError(err, { standalone: true, handled: false, operation: 'uncaughtException' });
        this.writeSpool();
      } catch { /* ignore */ }
    });
    const onSignal = (sig: NodeJS.Signals): void => {
      const exit = () => { if (process.listenerCount(sig) === 0) process.kill(process.pid, sig); };
      void Promise.race([this.shutdown(), new Promise((r) => setTimeout(r, 2000).unref())]).finally(exit);
    };
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => onSignal(sig));
    process.once('beforeExit', () => { void this.shutdown(); });
  }

  private spoolFile(): string { return path.join(os.tmpdir(), `obzerver-spool-${this.options.serviceId.replace(/[^\w.-]/g, '_')}.json`); }

  private writeSpool(): void {
    try { if (this.transport) fs.writeFileSync(this.spoolFile(), JSON.stringify(this.transport.q)); } catch { /* ignore */ }
  }

  private loadSpool(): void {
    try {
      const f = this.spoolFile();
      if (!fs.existsSync(f) || !this.transport) return;
      const q = JSON.parse(fs.readFileSync(f, 'utf8')) as Partial<Record<QueueKind, unknown[]>>;
      fs.unlinkSync(f);
      const tr = this.transport;
      for (const k of Object.keys(tr.q) as QueueKind[]) for (const it of q[k] || []) tr.push(k, it as never);
      this.debug('recovered spooled telemetry from previous crash');
    } catch { /* ignore */ }
  }

  async shutdown(): Promise<void> {
    if (!this.transport) return;
    this.runtime?.sample();
    this.metrics?.flush();
    this.packages?.last((r) => this.transport?.push('packages', r));
    await this.transport.flush();
  }
}

