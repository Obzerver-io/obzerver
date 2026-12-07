import { decodeLogsProtobuf, decodeLogsJson, logsToPayloads, decodeMetricsProtobuf, decodeMetricsJson, metricsToPayloads, CumulativeState } from './otlp-signals.js';
import { VERSION } from './version.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IngestPayload } from '@obzerver/node/protocol';
import { openSecretCount, secretFindings, secretGroups } from './secrets.js';
import { baseline, history, historyInfo, historyTick, typical, type HistoryKind, type Series } from './history.js';
import { Db, getSetting, setSetting, retention, hashSecret, newMcpToken, type Row } from './db.js';
import { createKey, listKeys, revokeKey, rotateKey, KeyError, type NewKey, type KeyMatch } from './keys.js';
import { RateLimiter } from './ratelimit.js';
import { Projects, ProjectError, DEFAULT_PROJECT, currentProjectSlug } from './projects.js';
import { aiConfig, publicAiConfig, saveAiConfig, configFromInput, testAi, listAiModels, ask, AiError, type AiInput, type AiEvent, type ChatTurn } from './ai.js';
import { createIngest, type Ingest } from './ingest.js';
import * as A from './anomalies.js';
import * as C from './correlate.js';
import * as I from './investigate.js';
import * as DS from './dbservers.js';
import * as MS from './mssql.js';
import * as DL from './mssqldeadlock.js';
import * as LLM from './llm.js';
import { BUILT_IN_PRICES, PRICES_AS_OF, overridesOf, type Price } from './pricing.js';
import { CollectorManager, testConnection, type Connect as MssqlConnect } from './mssqlcollector.js';
import { detect as detectAnomalies } from './anomalies.js';
import { createAlerts, RULE_TYPES, isRuleType, toRule, type Alerts, type Channel, type RuleParams } from './alerts.js';
import { mcpHandler, MCP_TOOL_NAMES } from './mcp.js';
import { issueRow, verifyFix, runVerification, MEASURABLE, type TimelineEntry } from './issues.js';
import {
  PROVIDERS, PROVIDER_LABEL, TrackerError, createTicket, syncTickets, onIssueResolved, onVerification, publicTrackerSettings, saveTrackerSettings,
  testTracker, trackerSettings, verifyGithubSignature, verifyLinearSignature, handleGithubEvent, handleLinearEvent,
  type Provider, type TrackerSettingsInput,
} from './trackers.js';
import * as Q from './queries.js';
import { simpleHome, simpleAlerts, saveSimpleAlerts, simpleTestRule, simpleReleases } from './simple.js';
import { listSlos, sloStatus, sloHistory, saveSlo, deleteSlo, validateSlo, toSlo, burnRulesFor, type SloInput } from './slos.js';
import { slugify as slugifyPage, toPage, toIncident, validatePage, savePage, deletePage, createIncident, updateIncident, pageView, publicView, renderStatusHtml, runAutoIncidents, type PageInput, type Impact, type IncidentStatus } from './status.js';
import { mailConfig, maskSmtpUrl, parseRecipients, sendMail, resetMailTransports, alertEmail } from './mailer.js';
import { AiMeter, type AiLimits } from './aiusage.js';
import { IngestQueue } from './ingestqueue.js';
import { Reader } from './reader.js';
import { OtlpConverter, decodeJson, decodeProtobuf, partialSuccess, type OtelResource } from './otlp.js';
import { walStats } from './checkpoint.js';
import * as S from './simple.js';
import * as H from './history.js';
import { UsageMeter, pruneSpanTrees, SPAN_TREE_DAYS, type Feature, type UsageSettings } from './usage.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface ServerOptions {
  port?: number | string;
  host?: string;
  dbFile?: string;
  password?: string;
  /** SHA-256 of the dashboard password, when it is stored rather than passed in. */
  passwordHash?: string | null;
  /**
   * Never serve an open dashboard on a network address: with no OBZERVER_PASSWORD, use the stored password or
   * generate one (ObzerverServer.generatedPassword). The CLI and the Docker image turn this on.
   * OBZERVER_PASSWORD=off opts out; listening on localhost needs no password.
   */
  requirePassword?: boolean;
  openIngest?: boolean;
  /** Telemetry requests per second per ingest key (burst: 10× that). 0 turns the limit off. OBZERVER_INGEST_RATE, default 20. */
  ingestRate?: number | string;
  /** Batches waiting to be written before new ones get "busy, retry later" (429). OBZERVER_INGEST_QUEUE, default 100. */
  ingestQueue?: number | string;
  /** Event-loop delay (ms) past which new batches get "busy, retry later". OBZERVER_SHED_LAG_MS, default 500. */
  shedLagMs?: number | string;
  /** Threads that run dashboard reads and roll-ups off the event loop; 0 runs them inline. OBZERVER_READ_THREADS, default 1. */
  readThreads?: number | string;
  /** Which proxies may set X-Forwarded-For: true, false, or addresses/CIDRs. OBZERVER_TRUST_PROXY, default private networks. */
  trustProxy?: boolean | string;
  retentionDays?: number | string;
  /** The usage plan when none is stored yet: self-hosted (default), free, pro, scale or enterprise. OBZERVER_PLAN. */
  plan?: string | null;
  /** How long long-term roll-ups are kept, in days. Default 400 (OBZERVER_HISTORY_DAYS). */
  historyDays?: number | string;
  /** How long hourly roll-ups are kept before they are merged into days. Default 90 (OBZERVER_HISTORY_HOURLY_DAYS). */
  historyHourlyDays?: number | string;
  publicUrl?: string | null;
  defaultKey?: string | null;
  alertIntervalMs?: number;
  /** How often anomaly detection runs (default every minute). */
  anomalyIntervalMs?: number;
  /** How often linked GitHub/Linear tickets are polled. Default 120000 (OBZERVER_TICKET_SYNC_SECONDS). */
  ticketSyncMs?: number;
  logger?: boolean;
  publicDir?: string;
  /** Which dashboard mode new visitors start in: simple (default) or advanced. OBZERVER_DASHBOARD_MODE. */
  dashboardMode?: 'simple' | 'advanced' | string;
  /**
   * SQL Server servers to collect from in the default project, as connection strings (mssql://… URLs or ADO.NET
   * strings), one per line or separated by " | ". OBZERVER_MSSQL. More can be added in the dashboard.
   */
  mssql?: string;
  /** How the SQL Server collector connects (tests stand in for tedious). */
  mssqlConnect?: MssqlConnect;
}

export interface ServerConfig {
  port: number; host: string; dbFile: string; password: string; openIngest: boolean; retentionDays: number; historyDays: number; historyHourlyDays: number;
  publicUrl: string | null; defaultKey: string | null; alertIntervalMs: number; anomalyIntervalMs: number; ticketSyncMs: number; logger: boolean; publicDir: string;
  dashboardMode: 'simple' | 'advanced';
  ingestRate: number; ingestQueue: number; shedLagMs: number; readThreads: number; trustProxy: boolean | string;
  /** How often LLM budgets are checked per project after LLM calls arrive (default 30 s; tests use 0). */
  llmBudgetCheckMs?: number;
}

export interface ObzerverServer {
  app: FastifyInstance;
  db: Db;
  config: ServerConfig;
  alerts: Alerts;
  /** Ingest into the default project. */
  ingest: Ingest;
  projects: Projects;
  /** Usage in Observability Events against the plan. */
  usage: UsageMeter;
  /** Ask Obzeri tokens, budgets and rate limit. */
  aiMeter: AiMeter;
  /** Ingest batches waiting to be written, and the busy signals. */
  ingestQueue: IngestQueue;
  /** The SQL Server collectors (0.22.0), one per configured server and project. */
  sqlserver: CollectorManager;
  /** Run the retention pass (plan window, span-tree pruning) for every project now. */
  runRetention(): Promise<void>;
  /** A dashboard password generated on this start (shown once; only its hash is kept). */
  generatedPassword: string | null;
  /** Where the dashboard password comes from: env (OBZERVER_PASSWORD), stored (generated or set with `obzerver password`), or none. */
  passwordSource: 'env' | 'stored' | 'none';
  listen(): Promise<FastifyInstance>;
}

type WQ = { Querystring: Q.WindowQuery & Record<string, string | undefined> };
type IdParam = { Params: { id: string } };

interface RuleBody { name?: string; type?: string; params?: RuleParams; channels?: Channel[]; enabled?: boolean; create_issue?: boolean }
interface IssueBody { title?: string; severity?: string; owner?: string; due?: number | null; description?: string; sourceType?: string; sourceRef?: string; service?: string; tracker?: Provider }
interface IssuePatch { title?: string; status?: string; severity?: string; owner?: string; due?: number | null; description?: string; fixVersion?: string; comment?: string }

const isLoopback = (host: string) => ['127.0.0.1', '::1', 'localhost'].includes(host) || host.startsWith('127.');

/** A password people can type: 4 groups of 5 letters and digits (about 100 bits). */
export function newPassword(): string {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(20);
  return Array.from(bytes, (b) => abc[b % abc.length]).join('').match(/.{5}/g)!.join('-');
}

const badRequest = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

/**
 * The address apps and the dashboard reach this server at: OBZERVER_PUBLIC_URL when set, otherwise what the request
 * came in on. Fastify's host reads HTTP/2's :authority and, behind a trusted proxy, X-Forwarded-Host; when none of
 * them says (some proxies send no Host), null, and the dashboard uses the address it was opened at.
 */
export function originOf(req: { protocol: string; host?: string; headers: Record<string, string | string[] | undefined> }, publicUrl: string | null): string | null {
  if (publicUrl) return publicUrl.replace(/\/+$/, '');
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(',')[0].trim();
  const host = req.host || first(req.headers[':authority']) || first(req.headers.host);
  return host && host !== 'undefined' ? `${req.protocol}://${host}` : null;
}

export async function createServer(opts: ServerOptions = {}): Promise<ObzerverServer> {
  // Empty env vars (common with docker compose `${VAR:-}` and Kubernetes) count as unset.
  const env: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
  const positive = (v: number, fallback: number): number => (Number.isFinite(v) && v > 0 ? v : fallback);
  const config: ServerConfig = {
    port: Number(opts.port ?? env.PORT ?? env.OBZERVER_PORT ?? 4319),
    host: opts.host ?? env.HOST ?? '0.0.0.0',
    dbFile: opts.dbFile ?? env.OBZERVER_DB ?? path.resolve(process.cwd(), '.obzerver/obzerver.db'),
    password: opts.password ?? env.OBZERVER_PASSWORD ?? '',
    openIngest: opts.openIngest ?? env.OBZERVER_OPEN_INGEST === 'true',
    retentionDays: positive(Number(opts.retentionDays ?? env.OBZERVER_RETENTION_DAYS ?? 7), 7),
    historyDays: positive(Number(opts.historyDays ?? env.OBZERVER_HISTORY_DAYS ?? 400), 400),
    historyHourlyDays: positive(Number(opts.historyHourlyDays ?? env.OBZERVER_HISTORY_HOURLY_DAYS ?? 90), 90),
    publicUrl: opts.publicUrl ?? env.OBZERVER_PUBLIC_URL ?? null,
    defaultKey: opts.defaultKey ?? env.OBZERVER_DEFAULT_KEY ?? null,
    alertIntervalMs: Number(opts.alertIntervalMs ?? 30000),
    anomalyIntervalMs: Number(opts.anomalyIntervalMs ?? 60000),
    ticketSyncMs: positive(Number(opts.ticketSyncMs ?? (Number(env.OBZERVER_TICKET_SYNC_SECONDS) * 1000)), 120000),
    logger: opts.logger ?? false,
    publicDir: opts.publicDir ?? path.resolve(here, '../public'),
    dashboardMode: (opts.dashboardMode ?? env.OBZERVER_DASHBOARD_MODE) === 'advanced' ? 'advanced' : 'simple',
    ingestRate: (() => { const v = Number(opts.ingestRate ?? env.OBZERVER_INGEST_RATE ?? 20); return Number.isFinite(v) && v >= 0 ? v : 20; })(),
    ingestQueue: (() => { const v = Number(opts.ingestQueue ?? env.OBZERVER_INGEST_QUEUE ?? 100); return Number.isFinite(v) && v >= 1 ? v : 100; })(),
    shedLagMs: (() => { const v = Number(opts.shedLagMs ?? env.OBZERVER_SHED_LAG_MS ?? 500); return Number.isFinite(v) && v >= 50 ? v : 500; })(),
    readThreads: (() => { const v = Number(opts.readThreads ?? env.OBZERVER_READ_THREADS ?? 1); return Number.isInteger(v) && v >= 0 && v <= 16 ? v : 1; })(),
    trustProxy: (() => {
      const v = opts.trustProxy ?? env.OBZERVER_TRUST_PROXY;
      if (v === undefined) return 'loopback,linklocal,uniquelocal';
      return v === true || v === 'true' ? true : v === false || v === 'false' ? false : String(v);
    })(),
  };

  config.historyHourlyDays = Math.min(config.historyHourlyDays, config.historyDays);

  // One SQLite file per project; `db` resolves to the current request's project (see projects.ts).
  const projects = new Projects(config.dbFile, { defaultKey: config.defaultKey });
  const root = projects.root;
  const db = projects.scoped();
  const log0 = (m: string) => process.stdout.write(`[obzerver] ${m}\n`);
  // Usage in Observability Events, metered across every project, against the plan's allowance.
  const usage = new UsageMeter(root, {
    projects: () => projects.list().map((p) => ({ slug: p.slug, name: p.name, db: projects.db(p.slug) })),
    defaultPlan: opts.plan ?? env.OBZERVER_PLAN ?? null,
    log: log0,
    email: async (to, subject, text) => { await sendMail(root, { to: parseRecipients(to), subject, text, html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>${config.publicUrl ? `<p><a href="${config.publicUrl}/usage">Open Usage in Obzerver</a></p>` : ''}` }); },
  });
  // Ask Obzeri runs on the server's own model key: tokens, budgets and a per-browser rate limit.
  const aiMeter = new AiMeter(root, {
    log: log0,
    email: async (to, subject, text) => { await sendMail(root, { to: parseRecipients(to), subject, text, html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>` }); },
  });
  const FEATURE_TEXT: Record<Feature, { label: string; from: string }> = {
    logs: { label: 'Logs', from: 'Pro' }, alerts: { label: 'Alerts', from: 'Pro' }, slos: { label: 'SLOs', from: 'Scale' },
  };
  const lockedText = (f: Feature): string | null => (usage.feature(f) ? null
    : `${FEATURE_TEXT[f].label} aren't included in the ${usage.plan().name} plan. They come with ${FEATURE_TEXT[f].from} and up (Usage → Plan).`);
  // On a plan, long-term roll-ups are kept for the plan's retention window too; Self-hosted keeps OBZERVER_HISTORY_DAYS.
  const historyCfg = () => {
    const days = usage.plan().retentionDays == null ? config.historyDays : Math.min(config.historyDays, usage.retentionDays(config.retentionDays));
    return { hourlyDays: Math.min(config.historyHourlyDays, days), days };
  };
  const log = (m: string) => process.stdout.write(`[obzerver] ${m}\n`);
  // SQL Server collectors: OBZERVER_MSSQL's servers land in the default project; all start with listen().
  const sqlserver = new CollectorManager(projects, log, opts.mssqlConnect);
  sqlserver.fromEnv(opts.mssql ?? env.OBZERVER_MSSQL);
  // Issues opened by alerts also get a ticket when auto-create is on.
  const autoTicket = (issueId: number) => {
    const provider = trackerSettings(db).autoCreate;
    if (provider) createTicket(db, issueId, provider, config.publicUrl).catch((e: Error) => log(`auto ticket #${issueId}: ${e.message}`));
  };
  const alerts = createAlerts(db, { publicUrl: config.publicUrl, log, onIssueOpened: autoTicket, mailDb: root, enabled: (f) => usage.feature(f) });
  // Ingest prepares statements against one database, so there is one per project.
  const ingests = new Map<string, Ingest>();
  const ingestFor = (slug: string): Ingest => {
    let i = ingests.get(slug);
    if (!i) { i = createIngest(projects.db(slug), { onNewErrorGroup: (g) => { void alerts.onNewErrorGroup(g); }, onSecret: (e) => { void alerts.onSecretLeak(e); } }); ingests.set(slug, i); }
    return i;
  };
  /** 0.23.2: LLM budgets, checked after LLM calls arrive (at most every 30 seconds per project); crossings are emailed. */
  const budgetChecked = new Map<string, number>();
  const checkLlmBudget = (slug: string) => {
    const now = Date.now();
    if (now - (budgetChecked.get(slug) ?? 0) < (config.llmBudgetCheckMs ?? 30_000)) return;
    budgetChecked.set(slug, now);
    try {
      const db = projects.db(slug);
      const notices = LLM.checkBudget(db, slug, now);
      const to = LLM.budgetOf(db).notify.trim();
      for (const n of notices) {
        app.log.info(n.subject);
        if (to) void sendMail(root, { to: parseRecipients(to), subject: n.subject, text: n.text,
          html: `<p>${n.text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>${config.publicUrl ? `<p><a href="${config.publicUrl}/usage">Open Usage in Obzerver</a></p>` : ''}` }).catch((e: Error) => app.log.warn(`llm budget email: ${e.message}`));
      }
    } catch (e) { app.log.warn(`llm budget: ${(e as Error).message}`); }
  };
  /** Meter a batch, store what the plan keeps, and count it. */
  const meteredIngest = (slug: string, payload: IngestPayload) => {
    const a = usage.admit(payload);
    if (a.refuse) return a;
    const svc = payload.service || ({} as IngestPayload['service']);
    const accepted = projects.run(slug, () => ingestFor(slug)(a.payload));
    if (accepted.llm) checkLlmBudget(slug);
    usage.record(projects.db(slug), String(svc?.id || 'unknown').slice(0, 200), svc?.environment ? String(svc.environment).slice(0, 40) : null, a);
    return { ...a, accepted };
  };
  const ingest: Ingest = (payload) => {
    const r = meteredIngest(DEFAULT_PROJECT, payload);
    return r.refuse ? { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 } : r.accepted;
  };
  // Batches are written in groups (one transaction per project per flush); past capacity, senders are told to retry.
  const ingestQueue = new IngestQueue({
    runInTx: (slug, fn) => projects.run(slug, () => projects.db(slug).tx(fn)),
    maxQueued: config.ingestQueue, maxLagMs: config.shedLagMs,
    isPaused: (slug) => projects.db(slug).paused,
  });
  const toolOpts = { usage: () => ({ ...usage.report(), askObzeri: aiMeter.report() }), locked: lockedText };
  const mcp = mcpHandler(db, toolOpts);
  const secret = getSetting(root, 'session_secret') ?? crypto.randomBytes(32).toString('hex');

  const app = Fastify({ logger: config.logger, bodyLimit: 25 * 1024 * 1024, trustProxy: config.trustProxy });
  app.addHook('onClose', async () => { ingestQueue.close(); });
  // Dashboard reads and roll-ups: in the read worker for databases on disk (the current project's).
  const reader = new Reader(config.readThreads);
  /** OpenTelemetry span assembly, per project (spans can arrive before their request's span). */
  const otlp = new Map<string, OtlpConverter>();
  const otlpRefused = new Map<string, { until: number; error: string }>();
  /** Cumulative OpenTelemetry metrics' previous values, per project (to turn them into per-interval values). */
  const otlpCumulative = new Map<string, CumulativeState>();
  const otlpState = (slug: string) => { let st = otlpCumulative.get(slug); if (!st) otlpCumulative.set(slug, (st = new CumulativeState())); return st; };
  /** Writes the OpenTelemetry requests whose grace period is over (see otlp.ts), through the ingest queue. */
  const flushOtlp = async (all = false) => {
    for (const [slug, conv] of otlp) {
      const payloads = conv.take(Date.now(), all);
      if (!payloads.length) continue;
      try {
        const rs = await ingestQueue.submit(slug, () => projects.db(slug).tx(() => payloads.map((p) => meteredIngest(slug, p))));
        const stop = rs.find((r) => r.refuse);
        if (stop?.refuse) otlpRefused.set(slug, { until: Date.now() + stop.seconds * 1000, error: stop.error });
      } catch (e) {
        app.log.warn({ err: e, slug }, 'OpenTelemetry spans could not be written');
      }
    }
  };
  const otlpTimer = setInterval(() => { void flushOtlp(); }, 500);
  otlpTimer.unref();
  app.addHook('onClose', async () => { await reader.close(); });
  app.addHook('preClose', async () => { clearInterval(otlpTimer); await flushOtlp(true); });
  const MODULES = { queries: Q, simple: S, history: H, anomalies: A, correlate: C, investigate: I, dbservers: DS, mssql: MS, mssqldeadlock: DL, llm: LLM, maintenance: { retention, pruneSpanTrees } } as const;
  const read = <T = any>(module: keyof typeof MODULES, fn: string, ...args: unknown[]): Promise<T> =>
    reader.run<T>(db.path, db, module, fn, args, () => (MODULES[module] as unknown as Record<string, (...a: unknown[]) => T>)[fn](db, ...args));

  // ---------------------------------------------------------------- auth
  // The dashboard password is kept only as a hash. Sessions are signed with it too, so changing the password
  // signs everyone out.
  const passwordOff = /^(off|none|false|disabled)$/i.test(config.password);
  if (passwordOff) config.password = '';
  let generatedPassword: string | null = null;
  let storedHash = opts.passwordHash || (config.password || passwordOff ? null : getSetting(root, 'password_hash'));
  if (!config.password && !passwordOff && !storedHash && opts.requirePassword && !isLoopback(config.host)) {
    generatedPassword = newPassword();
    storedHash = hashSecret(generatedPassword);
    setSetting(root, 'password_hash', storedHash);
  }
  const passwordSource: ObzerverServer['passwordSource'] = config.password ? 'env' : storedHash ? 'stored' : 'none';
  const pwHash = config.password ? hashSecret(config.password) : storedHash;
  const authOn = !!pwHash;
  const sign = (exp: number | string): string => `${exp}.${crypto.createHmac('sha256', secret + (pwHash ?? '')).update(String(exp)).digest('hex')}`;
  const validSession = (cookie: string | undefined): boolean => {
    const m = cookie ? /(?:^|;\s*)obz_session=([^;]+)/.exec(cookie) : null;
    if (!m) return false;
    const [exp] = m[1].split('.');
    const expected = sign(exp);
    return Number(exp) > Date.now() && m[1].length === expected.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
  };

  // Rate limits: password guesses per address, wrong keys per address, and requests per key.
  const limits = {
    login: new RateLimiter({ capacity: 10, perSecond: 10 / 900 }), // 10 wrong passwords per 15 minutes
    badKey: new RateLimiter({ capacity: 30, perSecond: 30 / 600 }), // 30 wrong keys or tokens per 10 minutes
    ingest: new RateLimiter({ capacity: config.ingestRate * 10, perSecond: config.ingestRate }),
    read: new RateLimiter({ capacity: 120, perSecond: 10 }),
  };
  const tooMany = (reply: FastifyReply, seconds: number) =>
    reply.code(429).header('retry-after', String(seconds)).send({ error: `Too many requests. Try again in ${seconds} s.` });
  const markUsed = (k: KeyMatch) => {
    const now = Date.now();
    const tag = `${k.slug}:${k.id}`;
    if ((lastUsed.get(tag) ?? 0) < now - 60000) { lastUsed.set(tag, now); projects.db(k.slug).run('UPDATE keys SET last_used = ? WHERE id = ?', now, k.id); }
  };
  // Last-used stamps are written at most once a minute per key.
  const lastUsed = new Map<string, number>();

  // Read keys: GET-only access to one project's data, never to settings, keys, projects or alert channels.
  const READ_KEY_DENIED = ['/api/settings', '/api/projects', '/api/simple/alerts', '/api/alerts', '/api/ai'];
  const bearerOf = (req: FastifyRequest) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth') || req.url.startsWith('/api/public/') || req.url.startsWith('/api/integrations/')) return;
    const bearer = bearerOf(req);
    if (bearer.startsWith('obz_')) {
      const wait = limits.badKey.peek(req.ip);
      if (wait) return tooMany(reply, wait);
      const k = projects.byKey(bearer);
      if (!k || k.kind !== 'read') {
        limits.badKey.take(req.ip);
        return reply.code(401).send({ error: k ? 'Ingest keys only send telemetry. Read the API with a read key (obz_read_…).' : 'Invalid, revoked or expired API key' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply.code(403).send({ error: 'Read keys can only read (GET requests)' });
      const path = req.url.split('?')[0];
      if (READ_KEY_DENIED.some((p) => path === p || path.startsWith(`${p}/`))) return reply.code(403).send({ error: 'Read keys cannot open settings, keys, projects, alert rules or the assistant' });
      const slow = limits.read.take(`${k.slug}:${k.id}`);
      if (slow) return tooMany(reply, slow);
      markUsed(k);
      (req as FastifyRequest & { keyProject?: string }).keyProject = k.slug;
      return;
    }
    if (authOn && !validSession(req.headers.cookie)) return reply.code(401).send({ error: 'unauthorized' });
  });

  // Plan features: Logs and Alerts need Pro, SLOs need Scale (Self-hosted has everything).
  const FEATURE_PATHS: [string, Feature][] = [['/api/logs', 'logs'], ['/api/alerts', 'alerts'], ['/api/simple/alerts', 'alerts'], ['/api/slos', 'slos']];
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const p = req.url.split('?')[0];
    const hit = FEATURE_PATHS.find(([pre]) => p === pre || p.startsWith(`${pre}/`));
    const lock = hit ? lockedText(hit[1]) : null;
    if (lock) return reply.code(402).send({ error: lock, feature: hit![1], plan: usage.plan().id });
  });

  // Liveness/readiness for Docker, Kubernetes and load balancers. Never needs the dashboard password.
  const started = Date.now();
  app.get('/healthz', async (_req, reply) => {
    try {
      db.get('SELECT 1');
      return { ok: true, version: VERSION, uptime: Math.round((Date.now() - started) / 1000), ingest: { queued: ingestQueue.queued, lagMs: Math.round(ingestQueue.lagMs), shed: ingestQueue.shed }, reads: reader.stats(), wal: walStats, otlp: { waiting: [...otlp.values()].reduce((a, c) => a + c.waiting, 0), dropped: [...otlp.values()].reduce((a, c) => a + c.dropped, 0), lastDropped: [...otlp.values()].flatMap((c) => c.lastDropped).slice(-10) } };
    } catch (e) {
      return reply.code(503).send({ ok: false, version: VERSION, error: (e as Error).message });
    }
  });

  // Dashboard API calls name their project with the x-obzerver-project header (or ?project=). Runs after the
  // body is parsed so the handler and everything it awaits see that project's database.
  const GLOBAL_API = ['/api/auth', '/api/public/', '/api/integrations/', '/api/projects'];
  app.addHook('preHandler', (req, reply, done) => {
    if (!req.url.startsWith('/api/') || GLOBAL_API.some((p) => req.url.startsWith(p))) return done();
    const q = (req.query as Record<string, unknown> | undefined)?.project;
    const h = req.headers['x-obzerver-project'];
    const asked = (Array.isArray(h) ? h[0] : h) || q;
    // A read key belongs to one project: it decides, and naming another one is refused.
    const keyProject = (req as FastifyRequest & { keyProject?: string }).keyProject;
    if (keyProject && asked && asked !== keyProject) { reply.code(403).send({ error: `This key belongs to project "${keyProject}"` }); return; }
    const slug = String(keyProject || asked || DEFAULT_PROJECT);
    if (!projects.has(slug)) { reply.code(404).send({ error: `Unknown project "${slug}"` }); return; }
    projects.run(slug, () => done());
  });

  // ---------------------------------------------------------------- projects
  app.get('/api/projects', async () => projects.list().map((p) => {
    const d = projects.db(p.slug);
    const apps = d.get<{ n: number }>('SELECT COUNT(*) n FROM services')!.n;
    const last = d.get<{ t: number | null }>('SELECT MAX(last_seen) t FROM services')!.t;
    return { ...p, apps, lastSeen: last };
  }));
  app.post<{ Body: { name?: string; slug?: string } }>('/api/projects', async (req, reply) => {
    try {
      const p = projects.create(String(req.body?.name || ''), req.body?.slug || undefined);
      // Shown once: only their hashes are stored.
      const first = projects.firstSecrets(p.slug);
      return { ...p, ingestKey: first.ingestKey, mcpToken: first.mcpToken };
    } catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.patch<{ Params: { slug: string }; Body: { name?: string } }>('/api/projects/:slug', async (req, reply) => {
    try { return projects.rename(req.params.slug, String(req.body?.name || '')); }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.delete<{ Params: { slug: string } }>('/api/projects/:slug', async (req, reply) => {
    try {
      const file = projects.has(req.params.slug) ? projects.db(req.params.slug).path : null;
      if (file) reader.forget(file);
      projects.remove(req.params.slug); ingests.delete(req.params.slug); usage.invalidate(); return { ok: true };
    }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });

  app.get('/api/auth', async (req) => ({ required: authOn, ok: !authOn || validSession(req.headers.cookie) }));
  app.post<{ Body: { password?: string } }>('/api/auth/login', async (req, reply) => {
    const wait = limits.login.peek(req.ip);
    if (wait) return tooMany(reply, wait);
    const given = Buffer.from(hashSecret(String(req.body?.password || '')));
    if (!authOn || crypto.timingSafeEqual(given, Buffer.from(pwHash!))) {
      limits.login.reset(req.ip);
      reply.header('set-cookie', `obz_session=${sign(Date.now() + 30 * 86400e3)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}`);
      return { ok: true };
    }
    limits.login.take(req.ip);
    return reply.code(401).send({ ok: false, error: 'Wrong password' });
  });
  app.post('/api/auth/logout', async (_req, reply) => { reply.header('set-cookie', 'obz_session=; Path=/; Max-Age=0'); return { ok: true }; });

  // ---------------------------------------------------------------- ingest
  type IngestReq = FastifyRequest & { ingestKey?: KeyMatch | null };
  await app.register(async (scope) => {
    // Check the key and its rate before reading (and unzipping) the body.
    scope.addHook('onRequest', async (req: IngestReq, reply) => {
      const header = req.headers['x-obzerver-key'];
      const key = (Array.isArray(header) ? header[0] : header) || bearerOf(req);
      const wait = limits.badKey.peek(req.ip);
      if (wait) return tooMany(reply, wait);
      const k = projects.byKey(key);
      if (!k) {
        if (config.openIngest) { req.ingestKey = null; return; }
        limits.badKey.take(req.ip);
        return reply.code(401).send({ error: 'invalid app key' });
      }
      if (k.kind !== 'ingest') return reply.code(403).send({ error: 'This is a read key. Apps send telemetry with an ingest key (obz_live_…).' });
      const slow = limits.ingest.take(`${k.slug}:${k.id}`);
      if (slow) return tooMany(reply, slow);
      req.ingestKey = k;
      // Busy: refuse before reading the body. The SDK keeps the batch and sends it after Retry-After.
      const busy = ingestQueue.shouldShed();
      if (busy) return reply.code(429).header('retry-after', String(busy)).send({ error: 'Obzerver is busy writing; send this batch again later.', busy: true });
    });
    scope.addHook('preParsing', async (req, _reply, payload) => {
      if (req.headers['content-encoding'] !== 'gzip') return payload;
      delete req.headers['content-length'];
      return payload.pipe(zlib.createGunzip());
    });
    scope.post<{ Body: IngestPayload }>('/v1/ingest', async (req, reply) => {
      const k = (req as IngestReq).ingestKey ?? null;
      if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected JSON body' });
      const body = req.body;
      const envName = body.service?.environment ?? null;
      if (k?.environment && envName !== k.environment) {
        return reply.code(403).send({ error: `This key only accepts the "${k.environment}" environment, and this app reports ${envName ? `"${envName}"` : 'none'}. Use that environment's key.` });
      }
      const slug = k?.slug ?? DEFAULT_PROJECT;
      if (k) markUsed(k);
      // Written with other batches in one transaction; a failure undoes this batch alone.
      const r = await ingestQueue.submit(slug, () => projects.db(slug).tx(() => meteredIngest(slug, body)));
      if (r.refuse) return reply.code(429).header('retry-after', String(r.seconds)).send({ error: r.error, usage: 'refused' });
      return { ok: true, project: slug, accepted: r.accepted, usage: r.state };
    });

    // ------------------------------------------------------------ OpenTelemetry (OTLP/HTTP)
    // Apps in any language report with the official OpenTelemetry SDKs: set OTEL_EXPORTER_OTLP_ENDPOINT to this
    // server and OTEL_EXPORTER_OTLP_HEADERS to x-obzerver-key=<ingest key>. Protobuf (their default) or JSON.
    scope.addContentTypeParser(['application/x-protobuf', 'application/protobuf'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const isProto = (req: FastifyRequest) => String(req.headers['content-type'] || '').includes('protobuf');
    const answer = (req: FastifyRequest, reply: FastifyReply, message: string | null) => {
      const proto = isProto(req);
      reply.header('content-type', proto ? 'application/x-protobuf' : 'application/json');
      return message ? partialSuccess(message, proto) : proto ? Buffer.alloc(0) : {};
    };
    scope.post('/v1/traces', async (req, reply) => {
      const k = (req as IngestReq).ingestKey ?? null;
      let resources: OtelResource[];
      try {
        resources = isProto(req) ? decodeProtobuf(req.body as Buffer) : decodeJson(req.body as Record<string, unknown>);
      } catch (e) {
        return reply.code(400).send({ error: `Not an OTLP trace export: ${(e as Error).message}` });
      }
      const slug = k?.slug ?? DEFAULT_PROJECT;
      if (k) markUsed(k);
      // Over the plan's allowance (seen when the last spans were written): tell the exporter to wait.
      const stop = otlpRefused.get(slug);
      if (stop && stop.until > Date.now()) return reply.code(429).header('retry-after', String(Math.ceil((stop.until - Date.now()) / 1000))).send({ error: stop.error, usage: 'refused' });
      // A key limited to one environment takes only that environment's apps.
      const envOf = (r: OtelResource) => { const e = r.attrs['deployment.environment.name'] ?? r.attrs['deployment.environment']; return typeof e === 'string' && e ? e : null; };
      const refused = k?.environment ? resources.filter((r) => envOf(r) !== k.environment) : [];
      let conv = otlp.get(slug);
      if (!conv) otlp.set(slug, (conv = new OtlpConverter()));
      conv.add(refused.length ? resources.filter((r) => !refused.includes(r)) : resources);
      return answer(req, reply, refused.length
        ? `This key only accepts the "${k!.environment}" environment; spans from ${refused.map((r) => `"${String(r.attrs['service.name'] ?? 'unknown_service')}" (${envOf(r) ?? 'no environment'})`).join(', ')} were not stored.`
        : null);
    });
    // Logs and metrics are written as they come (no grace period: nothing waits for anything else).
    for (const what of ['logs', 'metrics'] as const) {
      scope.post(`/v1/${what}`, async (req, reply) => {
        const k = (req as IngestReq).ingestKey ?? null;
        const slug = k?.slug ?? DEFAULT_PROJECT;
        let payloads: IngestPayload[];
        try {
          const body = req.body as Buffer & Record<string, unknown>;
          payloads = what === 'logs'
            ? logsToPayloads(isProto(req) ? decodeLogsProtobuf(body) : decodeLogsJson(body))
            : metricsToPayloads(isProto(req) ? decodeMetricsProtobuf(body) : decodeMetricsJson(body), otlpState(slug));
        } catch (e) {
          return reply.code(400).send({ error: `Not an OTLP ${what} export: ${(e as Error).message}` });
        }
        if (k) markUsed(k);
        const stop = otlpRefused.get(slug);
        if (stop && stop.until > Date.now()) return reply.code(429).header('retry-after', String(Math.ceil((stop.until - Date.now()) / 1000))).send({ error: stop.error, usage: 'refused' });
        // A key limited to one environment takes only that environment's apps.
        const refused = k?.environment ? payloads.filter((p) => (p.service.environment ?? null) !== k.environment) : [];
        const keep = payloads.filter((p) => !refused.includes(p));
        if (keep.length) {
          const rs = await ingestQueue.submit(slug, () => projects.db(slug).tx(() => keep.map((p) => meteredIngest(slug, p))));
          const over = rs.find((r) => r.refuse);
          if (over?.refuse) otlpRefused.set(slug, { until: Date.now() + over.seconds * 1000, error: over.error });
        }
        return answer(req, reply, refused.length
          ? `This key only accepts the "${k!.environment}" environment; ${what} from ${refused.map((p) => `"${p.service.id}" (${p.service.environment ?? 'no environment'})`).join(', ')} were not stored.`
          : null);
      });
    }
  });

  // ---------------------------------------------------------------- MCP
  app.post('/mcp', async (req, reply) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    // The token decides the project: an agent only ever sees the project its token belongs to.
    const wait = limits.badKey.peek(req.ip);
    if (wait) return tooMany(reply, wait);
    const slug = projects.byMcpToken(token);
    if (!slug) {
      limits.badKey.take(req.ip);
      return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: pass the MCP token as a Bearer token' } });
    }
    const body = req.body;
    return projects.run(slug, async () => {
      if (Array.isArray(body)) {
        const out = (await Promise.all(body.map(mcp))).filter(Boolean);
        return out.length ? out : reply.code(202).send();
      }
      const res = await mcp(body as never);
      return res ?? reply.code(202).send();
    });
  });
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) => reply.code(405).header('allow', 'POST').send();
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  // ---------------------------------------------------------------- read API
  const w = (q: Q.WindowQuery) => Q.windowOf(q);
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => ({ ...Q.meta(db), defaultMode: config.dashboardMode, usage: usage.summary(), aiBlocked: aiMeter.overBudget()?.error ?? null }));

  // ---------------------------------------------------------------- usage
  app.get('/api/usage', async () => usage.report());
  app.put<{ Body: Partial<UsageSettings> }>('/api/usage', async (req, reply) => {
    try { usage.save(req.body || {}); return usage.report(); }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.post('/api/usage/pause', async (_req, reply) => {
    if (usage.plan().overage !== 'billed') return reply.code(400).send({ error: 'Only plans with overage (Pro, Scale, Enterprise) can pause it' });
    usage.pause(); return usage.report();
  });
  app.post('/api/usage/resume', async () => { usage.resume(); return usage.report(); });
  // Simple mode: health, what broke, what changed and what to do, in plain words.
  app.get<WQ>('/api/simple', async (req) => await read('simple', 'simpleHome', w(req.query)));
  app.get<WQ>('/api/simple/releases', async (req) => await read('simple', 'simpleReleases', w(req.query)));
  app.get('/api/simple/alerts', async () => simpleAlerts(db, { emailReady: !!mailConfig(root).url }));
  app.put<{ Body: { presets?: Record<string, boolean>; channels?: { email?: string; slack?: string } } }>('/api/simple/alerts', async (req) => {
    saveSimpleAlerts(db, req.body || {});
    return simpleAlerts(db, { emailReady: !!mailConfig(root).url });
  });
  app.post('/api/simple/alerts/test', async (_req, reply) => {
    const r = simpleTestRule(db);
    return r ? { deliveries: await alerts.test(r) } : reply.code(400).send({ error: 'Turn on an alert and add an email or a Slack webhook first' });
  });
  // Secret leaks: places in the code that log secrets (redacted), and their findings.
  app.get<WQ>('/api/secrets', async (req) => {
    const ww = w(req.query);
    return { groups: secretGroups(db, { from: ww.from, to: ww.to, service: ww.service, status: req.query.status || null }), open: openSecretCount(db) };
  });
  app.get<{ Params: { fp: string } }>('/api/secrets/:fp', async (req, reply) => {
    const g = secretGroups(db, { from: 0, to: Date.now() }).find((x) => x.fingerprint === req.params.fp);
    return g ? { ...g, findings: secretFindings(db, g.fingerprint) } : reply.code(404).send({ error: 'not found' });
  });
  app.post<{ Params: { fp: string }; Body: { status?: string } }>('/api/secrets/:fp', async (req, reply) => {
    const status = req.body?.status;
    if (status !== 'open' && status !== 'resolved' && status !== 'ignored') return reply.code(400).send({ error: 'status must be open, resolved or ignored' });
    const r = db.run('UPDATE secret_groups SET status = ?, resolved_at = ? WHERE fingerprint = ?', status, status === 'open' ? null : Date.now(), req.params.fp);
    return r.changes ? { ok: true } : reply.code(404).send({ error: 'not found' });
  });
  app.get<WQ>('/api/overview', async (req) => await read('queries', 'overview', w(req.query)));
  app.get<WQ>('/api/operations', async (req) => await read('queries', 'operationsBy', w(req.query), req.query.kind || 'http', req.query.protocol));
  app.get<WQ>('/api/operations/series', async (req) => await read('queries', 'protocolSeries', w(req.query), req.query.protocol || 'http'));
  app.get<WQ>('/api/operation', async (req, reply) => {
    const { name, kind, service, sort, filter, limit, offset } = req.query;
    if (!name) return reply.code(400).send({ error: 'name required' });
    return read('queries', 'operation', w(req.query), { name, kind: kind || 'http', service, sort, filter, limit, offset });
  });
  app.get<WQ>('/api/history', async (req) => {
    const { kind, service, name, days } = req.query;
    return history(db, { kind: (kind as HistoryKind) || 'http', service: service || null, name: name || null, days: Math.min(Number(days) || 30, config.historyDays) });
  });
  app.get<WQ>('/api/baseline', async (req) => {
    const { series, kind, service, name, at } = req.query;
    const f = { series: (series as Series) || 'op', kind: kind || (series && series !== 'op' ? undefined : 'http'), service: service || null, name: name || null };
    const t = Number(at) || Date.now();
    return { thisHour: baseline(db, f, t), last4Weeks: typical(db, f, t) };
  });
  app.get<IdParam>('/api/executions/:id', async (req, reply) => await read('queries', 'execution', req.params.id) ?? notFound(reply));
  app.get<IdParam>('/api/executions/:id/prompt', async (req, reply) => {
    const prompt = Q.agentPrompt(db, req.params.id);
    return prompt ? { prompt } : notFound(reply);
  });
  app.get<WQ>('/api/traces', async (req) => await read('queries', 'traces', w(req.query), { q: req.query.q, failed: req.query.failed, minDuration: req.query.minDuration, kind: req.query.kind, limit: req.query.limit }));
  app.get<{ Params: { traceId: string } }>('/api/traces/:traceId', async (req, reply) => await read('queries', 'traceById', req.params.traceId) ?? notFound(reply));
  app.get<WQ>('/api/errors', async (req) => await read('queries', 'errorGroups', w(req.query), { handled: req.query.handled ?? '0', status: req.query.status, codes: req.query.codes, q: req.query.q }));
  // Anomalies found without rules: open ones, and closed ones that overlap the window.
  app.get<WQ>('/api/anomalies', async (req) => await read('anomalies', 'anomalies', w(req.query), {
    state: req.query.state, target: req.query.target, service: req.query.service, name: req.query.name,
  }));
  app.get<WQ>('/api/anomalies/groups', async (req) => await read('correlate', 'anomalyGroups', w(req.query), { state: req.query.state }));
  // Investigation: evidence for an anomaly group, what stands out, and whether a release fixed an error.
  app.get<{ Params: { id: string } }>('/api/anomalies/groups/:id/evidence', async (req, reply) => await read('investigate', 'evidence', Number(req.params.id)) ?? notFound(reply));
  app.get<{ Params: { id: string } }>('/api/anomalies/:id/standsout', async (req, reply) => await read('investigate', 'anomalyStandsOutById', Number(req.params.id)) ?? notFound(reply));
  app.get<WQ & { Params: { fp: string } }>('/api/errors/:fp/standsout', async (req, reply) => await read('investigate', 'errorStandsOut', w(req.query), req.params.fp) ?? notFound(reply));
  app.get<{ Params: { fp: string } }>('/api/errors/:fp/fixes', async (req) => await read('investigate', 'releaseFixes', req.params.fp));
  app.get<WQ>('/api/errors/fixes', async (req) => await read('investigate', 'latestFixes', w(req.query)));
  app.post('/api/anomalies/detect', async () => {
    const changed = detectAnomalies(db);
    for (const t of changed) await alerts.onAnomaly(t);
    return { ok: true, changed: changed.length };
  });
  app.get<WQ>('/api/errors/chart', async (req) => await read('queries', 'errorsChart', w(req.query), { codes: req.query.codes, q: req.query.q }));
  app.get<WQ & { Params: { fp: string } }>('/api/errors/:fp', async (req, reply) => await read('queries', 'errorGroup', w(req.query), req.params.fp) ?? notFound(reply));
  app.patch<{ Params: { fp: string }; Body: { status?: string } }>('/api/errors/:fp', async (req) => {
    const status = ['open', 'resolved', 'ignored'].includes(req.body?.status ?? '') ? req.body.status! : 'open';
    db.run('UPDATE error_groups SET status = ?, resolved_at = ? WHERE fingerprint = ?', status, status === 'resolved' ? Date.now() : null, req.params.fp);
    return { ok: true };
  });
  app.get<WQ>('/api/logs', async (req) => await read('queries', 'logs', w(req.query), { level: req.query.level, q: req.query.q, traceId: req.query.traceId, before: req.query.before, limit: req.query.limit }));
  app.get<WQ>('/api/functions', async (req) => await read('queries', 'functions', w(req.query)));
  app.get<WQ>('/api/queries', async (req) => await read('queries', 'queries', w(req.query)));
  app.get<WQ>('/api/pools', async (req) => await read('queries', 'pools', w(req.query)));
  // 0.21.4: database servers and their versions, as the apps report them.
  app.get<WQ>('/api/databases', async (req) => { const x = w(req.query); return await read('dbservers', 'databases', { from: x.from, to: x.to, service: x.service }); });

  // ---------------------------------------------------------------- SQL Server collector (0.22.0)
  type SrvQ = { Querystring: Q.WindowQuery & { server?: string } };
  type SrvBody = Partial<MS.MssqlTarget> & { connectionString?: string };
  /** What the dashboard may set: not where a server came from, nor the demo flag. */
  const srvInput = (b: SrvBody | undefined): SrvBody => { const { source: _s, demo: _d, id: _i, ...rest } = b || {}; return rest; };
  const srvError = (reply: FastifyReply, e: unknown) => reply.code(e instanceof MS.MssqlConfigError ? 400 : 500).send({ error: (e as Error).message });
  app.get('/api/sqlserver/servers', async () => MS.servers(db));
  app.post<{ Body: SrvBody }>('/api/sqlserver/servers', async (req, reply) => {
    try {
      const t = MS.toTarget(srvInput(req.body));
      if (MS.target(db, t.id)) return reply.code(409).send({ error: `A server named "${t.name}" is already set up` });
      MS.saveTarget(db, t);
      sqlserver.sync();
      return MS.publicTarget(db, t.id);
    } catch (e) { return srvError(reply, e); }
  });
  app.put<{ Params: { id: string }; Body: SrvBody }>('/api/sqlserver/servers/:id', async (req, reply) => {
    const base = MS.target(db, req.params.id);
    if (!base) return notFound(reply);
    if (base.source === 'env') return reply.code(400).send({ error: 'This server is set by OBZERVER_MSSQL: change it there' });
    try {
      MS.saveTarget(db, MS.toTarget(srvInput(req.body), base));
      sqlserver.sync();
      return MS.publicTarget(db, base.id);
    } catch (e) { return srvError(reply, e); }
  });
  app.delete<IdParam>('/api/sqlserver/servers/:id', async (req, reply) => {
    const base = MS.target(db, req.params.id);
    if (!base) return notFound(reply);
    if (base.source === 'env') return reply.code(400).send({ error: 'This server is set by OBZERVER_MSSQL: remove it there' });
    MS.deleteTarget(db, base.id);
    sqlserver.sync();
    return { ok: true };
  });
  /** Sign in with these settings (an existing server's stored password when none is given) and report what the server is. */
  app.post<{ Body: SrvBody & { id?: string } }>('/api/sqlserver/test', async (req, reply) => {
    try {
      const base = req.body?.id ? MS.target(db, req.body.id) ?? undefined : undefined;
      return await testConnection(MS.toTarget(srvInput(req.body), base), opts.mssqlConnect);
    } catch (e) { return srvError(reply, e); }
  });
  const srvWin = (q: SrvQ['Querystring']) => { const x = w(q); return { server: q.server || null, from: x.from, to: x.to }; };
  app.get<SrvQ>('/api/sqlserver/summary', async (req) => await read('mssql', 'summary', srvWin(req.query)));
  app.get<SrvQ>('/api/sqlserver/live', async (req) => await read('mssql', 'live', { server: req.query.server || null }));
  app.get<SrvQ>('/api/sqlserver/blocking', async (req) => await read('mssql', 'blocking', srvWin(req.query)));
  app.get<IdParam>('/api/sqlserver/blocking/:id', async (req, reply) => (await read('mssql', 'blockingEpisode', Number(req.params.id))) ?? notFound(reply));
  app.get<SrvQ>('/api/sqlserver/waits', async (req) => await read('mssql', 'waits', srvWin(req.query)));
  app.get<IdParam>('/api/executions/:id/sqlserver', async (req) => await read('mssql', 'blockingForExecution', Number(req.params.id)));
  // 0.22.2: deadlocks.
  app.get<SrvQ>('/api/sqlserver/deadlocks', async (req) => await read('mssqldeadlock', 'deadlocks', srvWin(req.query)));
  app.get<IdParam>('/api/sqlserver/deadlocks/:id', async (req, reply) => (await read('mssqldeadlock', 'deadlock', Number(req.params.id))) ?? notFound(reply));
  /** The report as SQL Server wrote it: save as .xdl and SSMS draws its graph. */
  app.get<IdParam>('/api/sqlserver/deadlocks/:id/xdl', async (req, reply) => {
    const xml = await read('mssqldeadlock', 'deadlockXml', Number(req.params.id));
    if (!xml) return notFound(reply);
    return reply.header('content-type', 'application/xml').header('content-disposition', `attachment; filename="deadlock-${req.params.id}.xdl"`).send(xml);
  });
  app.get<IdParam>('/api/executions/:id/llm', async (req) => await read('llm', 'forExecution', Number(req.params.id)));
  const llmWin = (q: Q.WindowQuery) => { const x = w(q); return { from: x.from, to: x.to, service: x.service, env: x.env, tenant: x.tenant, tenantGuessed: x.tenantGuessed, user: x.user }; };
  app.get<WQ & { Querystring: { by?: LLM.UsageBy } }>('/api/llm/usage', async (req) => await read('llm', 'usage', { ...llmWin(req.query), by: req.query.by }));
  // 0.23.2: who spends (tenants, users, routes and jobs), the budgets, and what is kept of conversations.
  app.get<WQ & { Querystring: { by?: 'tenant' | 'user' | 'operation' } }>('/api/llm/spend', async (req) =>
    await read('llm', 'spend', { ...llmWin(req.query), by: req.query.by === 'user' || req.query.by === 'operation' ? req.query.by : 'tenant' }));
  app.get('/api/llm/budget', async () => await read('llm', 'budgetReport'));
  app.put<{ Body: Partial<LLM.LlmBudget> }>('/api/llm/budget', async (req, reply) => {
    try { LLM.saveBudget(db, req.body ?? {}); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    budgetChecked.delete(currentProjectSlug());
    return LLM.budgetReport(db);
  });
  app.get('/api/llm/content', async () => LLM.contentSetting(db));
  app.put<{ Body: Partial<LLM.ContentSetting> }>('/api/llm/content', async (req, reply) => {
    try { return LLM.saveContentSetting(db, req.body ?? {}); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.get<WQ>('/api/llm/overview', async (req) => await read('llm', 'overview', llmWin(req.query)));
  app.get<WQ & { Querystring: { sort?: 'recent' | 'slow' | 'cost' | 'failed'; model?: string; operation?: string; tenant?: string; user?: string } }>('/api/llm/calls', async (req) =>
    await read('llm', 'recentCalls', { ...llmWin(req.query), sort: req.query.sort, model: req.query.model || null, operation: req.query.operation || null, tenant: req.query.tenant || null, user: req.query.user || null, limit: 200 }));
  // Prices: the built-in table and this project's overrides (USD per million tokens). Already-stored calls keep their cost.
  app.get('/api/llm/prices', async () => ({ asOf: PRICES_AS_OF, builtIn: BUILT_IN_PRICES, overrides: overridesOf(db),
    // Models called in the last 30 days with no price: what to add.
    unpriced: db.all<{ model: string; calls: number }>('SELECT model, COUNT(*) calls FROM llm_calls WHERE cost IS NULL AND model IS NOT NULL AND ts > ? GROUP BY model ORDER BY calls DESC LIMIT 50', Date.now() - 30 * 86400e3) }));
  app.put<{ Body: Record<string, Price> }>('/api/llm/prices', async (req, reply) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    for (const [k, p] of Object.entries(body)) {
      if (!k.trim() || !p || ![p.input, p.output].every((x) => typeof x === 'number' && x >= 0 && Number.isFinite(x))) return reply.code(400).send({ error: `${k || '(empty)'}: input and output must be USD per million tokens` });
    }
    setSetting(db, 'llm_prices', JSON.stringify(Object.fromEntries(Object.entries(body).map(([k, p]) => [k.trim().toLowerCase(), p]))));
    return { overrides: overridesOf(db) };
  });
  app.get<IdParam>('/api/executions/:id/deadlocks', async (req) => await read('mssqldeadlock', 'deadlocksForExecution', Number(req.params.id)));
  app.get<WQ>('/api/ratelimited', async (req) => await read('queries', 'rateLimited', w(req.query), { name: req.query.name, service: req.query.op_service }));
  app.get<WQ & IdParam>('/api/queries/:id', async (req, reply) => {
    const r = await read<{ found: boolean }>('queries', 'queryDetail', w(req.query), req.params.id);
    return r.found ? r : reply.code(404).send(r);
  });
  app.get<WQ>('/api/outbound', async (req) => await read('queries', 'outbound', w(req.query)));
  app.get<WQ & IdParam>('/api/outbound/:id', async (req, reply) => {
    const r = await read<{ found: boolean }>('queries', 'outboundDetail', w(req.query), req.params.id);
    return r.found ? r : reply.code(404).send(r);
  });
  app.get<WQ>('/api/users', async (req) => await read('queries', 'users', w(req.query), { groupBy: req.query.groupBy }));
  app.get<WQ & IdParam>('/api/users/:id', async (req) => await read('queries', 'user', w(req.query), req.params.id));
  app.get<WQ & IdParam>('/api/tenants/:id', async (req) => await read('queries', 'tenant', w(req.query), req.params.id, req.query.guessed === '1'));
  app.get<WQ & IdParam>('/api/users/:id/sessions', async (req) => await read('queries', 'userSessions', w(req.query), req.params.id, Number(req.query.session) || undefined));
  app.get<WQ>('/api/runtime', async (req) => await read('queries', 'runtime', w(req.query)));
  app.get<WQ>('/api/runtime/view', async (req, reply) => req.query.service ? await read('queries', 'runtimeView', w(req.query), { service: req.query.service, instance: req.query.instance || null }) : reply.code(400).send({ error: 'service required' }));
  app.get<WQ>('/api/runtime/spike', async (req) => await read('queries', 'runtimeSpike', { service: req.query.service || '', instance: req.query.instance, ts: Number(req.query.ts), windowMs: Number(req.query.windowMs) || 60000 }));
  app.get<WQ>('/api/metrics', async (req) => await read('queries', 'metricsList', w(req.query)));
  // Its own path, so no metric name can shadow it.
  app.get<WQ>('/api/metric-cards', async (req) => await read('queries', 'metricCards', w(req.query)));
  app.get<WQ & { Params: { name: string } }>('/api/metrics/:name', async (req) => await read('queries', 'metricSeries', w(req.query), req.params.name));
  app.get<WQ>('/api/releases', async (req) => await read('queries', 'releases', w(req.query)));
  app.get<{ Params: { service: string; version: string } }>('/api/releases/:service/:version', async (req, reply) => await read('queries', 'releaseVerdict', req.params.service, req.params.version) ?? notFound(reply));
  app.get<WQ>('/api/map', async (req) => await read('queries', 'serviceMap', w(req.query)));

  // ---------------------------------------------------------------- alerts
  const ruleRow = (r: Row) => ({ ...r, ...toRule(r) });
  app.get('/api/alerts', async () => ({ types: RULE_TYPES, rules: db.all('SELECT * FROM alert_rules ORDER BY id').map(ruleRow) }));
  app.get<{ Querystring: { rule?: string } }>('/api/alerts/events', async (req) => db.all(`SELECT e.*, r.name rule, r.type FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id
      ${req.query.rule ? 'WHERE e.rule_id = ?' : ''} ORDER BY e.ts DESC LIMIT 200`, ...(req.query.rule ? [Number(req.query.rule)] : []))
    .map((e) => ({ ...e, deliveries: JSON.parse(e.deliveries || '[]') as unknown[] })));
  app.post('/api/alerts/events/read', async () => { db.run('UPDATE alert_events SET read = 1 WHERE read = 0'); return { ok: true }; });
  const saveRule = (b: RuleBody = {}, id?: number): number => {
    if (!isRuleType(b.type)) throw badRequest('unknown rule type');
    const vals = [String(b.name || RULE_TYPES[b.type].label), b.type, JSON.stringify(b.params || {}), JSON.stringify(b.channels || [{ type: 'inapp' }]), b.enabled === false ? 0 : 1, b.create_issue ? 1 : 0];
    if (id) { db.run('UPDATE alert_rules SET name = ?, type = ?, params = ?, channels = ?, enabled = ?, create_issue = ? WHERE id = ?', ...vals, id); return id; }
    return db.run('INSERT INTO alert_rules(name, type, params, channels, enabled, create_issue, created) VALUES(?, ?, ?, ?, ?, ?, ?)', ...vals, Date.now()).lastId;
  };
  app.post<{ Body: RuleBody }>('/api/alerts', async (req) => ({ id: saveRule(req.body) }));
  app.put<IdParam & { Body: RuleBody }>('/api/alerts/:id', async (req) => ({ id: saveRule(req.body, Number(req.params.id)) }));
  app.delete<IdParam>('/api/alerts/:id', async (req) => { db.run('DELETE FROM alert_rules WHERE id = ?', Number(req.params.id)); return { ok: true }; });
  app.post<IdParam>('/api/alerts/:id/test', async (req, reply) => {
    const r = db.get('SELECT * FROM alert_rules WHERE id = ?', Number(req.params.id));
    return r ? { deliveries: await alerts.test(toRule(r)) } : notFound(reply);
  });
  app.post('/api/alerts/evaluate', async () => { await alerts.evaluate(); return { ok: true }; });

  // ---------------------------------------------------------------- issues
  app.get<{ Querystring: { status?: string } }>('/api/issues', async (req) => db.all(`SELECT * FROM issues ${req.query.status ? 'WHERE status = ?' : ''}
      ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'verifying' THEN 2 ELSE 3 END, updated DESC`, ...(req.query.status ? [req.query.status] : [])).map(issueRow));
  app.get<IdParam>('/api/issues/:id', async (req, reply) => {
    const r = db.get('SELECT * FROM issues WHERE id = ?', Number(req.params.id));
    if (!r) return notFound(reply);
    const issue = issueRow(r);
    let incident = null;
    if (issue.sourceType === 'error' && issue.sourceRef) {
      const g = db.get('SELECT * FROM error_groups WHERE fingerprint = ?', issue.sourceRef);
      if (g) {
        const who = db.all<{ user_id: string | null; tenant_id: string | null }>('SELECT DISTINCT user_id, tenant_id FROM errors WHERE fingerprint = ? AND (user_id IS NOT NULL OR tenant_id IS NOT NULL) LIMIT 500', issue.sourceRef);
        const users = [...new Set(who.map((x) => x.user_id).filter((u): u is string => !!u))].slice(0, 200);
        incident = {
          error: `${g.class}: ${g.message}`, operation: g.operation as string | null, start: g.first_seen as number, end: g.status === 'resolved' ? (g.resolved_at as number) : null,
          lastSeen: g.last_seen as number, introducedIn: g.first_version as string | null, occurrences: g.count as number, users,
          tenants: Q.tenantsOfErrors(who),
        };
      }
    }
    return { ...issue, incident };
  });
  const appendTimeline = (timeline: string, text: string): string => {
    let t: TimelineEntry[] = [];
    try { t = JSON.parse(timeline || '[]') as TimelineEntry[]; } catch { /* reset */ }
    t.push({ ts: Date.now(), text });
    return JSON.stringify(t);
  };
  app.post<{ Body: IssueBody }>('/api/issues', async (req) => {
    const b = req.body || {};
    const now = Date.now();
    const r = db.run(`INSERT INTO issues(title, status, severity, owner, due, description, source_type, source_ref, service, created, updated, timeline)
      VALUES(?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, String(b.title || 'Untitled issue'), b.severity || 'medium', b.owner || null, b.due || null, b.description || null,
      b.sourceType || null, b.sourceRef || null, b.service || null, now, now, JSON.stringify([{ ts: now, text: `Created${b.sourceType ? ` from ${b.sourceType}` : ''}` }]));
    const id = Number(r.lastId);
    if (b.tracker) {
      if (!PROVIDERS.includes(b.tracker)) throw badRequest(`tracker must be one of ${PROVIDERS.join(', ')}`);
      try {
        const ticket = await createTicket(db, id, b.tracker, config.publicUrl);
        return { id, ticket };
      } catch (e) {
        return { id, ticketError: (e as Error).message };
      }
    }
    return { id };
  });
  app.patch<IdParam & { Body: IssuePatch }>('/api/issues/:id', async (req, reply) => {
    const r = db.get('SELECT * FROM issues WHERE id = ?', Number(req.params.id));
    if (!r) return notFound(reply);
    const b = req.body || {};
    const fields = { title: 'title', status: 'status', severity: 'severity', owner: 'owner', due: 'due', description: 'description', fixVersion: 'fix_version' } as const;
    const changes: string[] = [];
    for (const [key, col] of Object.entries(fields) as Array<[keyof typeof fields, string]>) {
      const v = b[key];
      if (v === undefined || v === r[col]) continue;
      changes.push(`${col.replace('_', ' ')} → ${v ?? '—'}`);
      db.run(`UPDATE issues SET ${col} = ? WHERE id = ?`, v, r.id);
    }
    const resolving = (b.status === 'resolved' || b.status === 'verifying') && !['verifying', 'resolved', 'closed'].includes(r.status);
    if (b.status === 'resolved' || b.status === 'verifying') {
      const measurable = MEASURABLE.has(r.source_type);
      db.run('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?', measurable ? 'verifying' : 'resolved', Date.now(), r.id);
      if (measurable) changes.push('verification started');
    }
    if (b.comment) changes.push(`comment: ${b.comment}`);
    const timeline = changes.length ? appendTimeline(r.timeline, changes.join('; ')) : r.timeline;
    db.run('UPDATE issues SET updated = ?, timeline = ? WHERE id = ?', Date.now(), timeline, r.id);
    if (resolving) await onIssueResolved(db, r.id, log);
    return { ok: true };
  });
  // Ticket in GitHub or Linear: create and link, or pull its state now.
  app.post<IdParam & { Body: { provider?: Provider } }>('/api/issues/:id/ticket', async (req, reply) => {
    const provider = req.body?.provider;
    if (!provider || !PROVIDERS.includes(provider)) return reply.code(400).send({ error: `provider must be one of ${PROVIDERS.join(', ')}` });
    try { return await createTicket(db, Number(req.params.id), provider, config.publicUrl); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.post<IdParam>('/api/issues/:id/ticket/sync', async (req, reply) => {
    const r = db.get('SELECT ext_provider FROM issues WHERE id = ?', Number(req.params.id));
    if (!r?.ext_provider) return reply.code(404).send({ error: 'Issue has no linked ticket' });
    try {
      db.run('UPDATE issues SET ext_synced = 0 WHERE id = ?', Number(req.params.id));
      await syncTickets(db, log);
      return issueRow(db.get('SELECT * FROM issues WHERE id = ?', Number(req.params.id))!);
    } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
  app.delete<IdParam>('/api/issues/:id/ticket', async (req) => {
    db.run('UPDATE issues SET ext_provider = NULL, ext_id = NULL, ext_key = NULL, ext_url = NULL, ext_state = NULL, ext_synced = NULL WHERE id = ?', Number(req.params.id));
    return { ok: true };
  });
  app.delete<IdParam>('/api/issues/:id', async (req) => { db.run('DELETE FROM issues WHERE id = ?', Number(req.params.id)); return { ok: true }; });
  app.get<IdParam & { Querystring: { version?: string } }>('/api/issues/:id/verify', async (req) => verifyFix(db, req.params.id, req.query.version));

  // ---------------------------------------------------------------- SLOs
  app.get('/api/slos', async () => listSlos(db));
  app.get<IdParam>('/api/slos/:id', async (req, reply) => {
    const r = db.get('SELECT * FROM slos WHERE id = ?', Number(req.params.id));
    if (!r) return notFound(reply);
    const slo = toSlo(r);
    const rules = burnRulesFor(db, slo.id).map(ruleRow);
    const ids = rules.map((x) => x.id as number);
    const events = ids.length ? db.all(`SELECT e.*, r.name rule FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id WHERE e.rule_id IN (${ids.map(() => '?').join(',')}) ORDER BY e.ts DESC LIMIT 50`, ...ids) : [];
    return { ...sloStatus(db, slo, Date.now(), rules.some((x) => x.state === 'firing')), history: sloHistory(db, slo), rules, events, retentionDays: usage.retentionDays(config.retentionDays) };
  });
  app.post<{ Body: SloInput }>('/api/slos', async (req, reply) => {
    const err = validateSlo(req.body || {});
    return err ? reply.code(400).send({ error: err }) : { id: saveSlo(db, req.body) };
  });
  app.put<IdParam & { Body: SloInput }>('/api/slos/:id', async (req, reply) => {
    if (!db.get('SELECT id FROM slos WHERE id = ?', Number(req.params.id))) return notFound(reply);
    const err = validateSlo(req.body || {});
    return err ? reply.code(400).send({ error: err }) : { id: saveSlo(db, req.body, Number(req.params.id)) };
  });
  app.delete<IdParam>('/api/slos/:id', async (req) => { deleteSlo(db, Number(req.params.id)); return { ok: true }; });

  // ---------------------------------------------------------------- status pages
  const summary = (row: Row) => {
    const v = pageView(db, toPage(row));
    return { ...v.page, overall: v.overall, activeIncidents: v.active.length, components: v.components.map(({ days: _d, ...c }) => c) };
  };
  app.get('/api/status-pages', async () => db.all('SELECT * FROM status_pages ORDER BY title').map(summary));
  app.get<IdParam>('/api/status-pages/:id', async (req, reply) => {
    const r = db.get('SELECT * FROM status_pages WHERE id = ?', Number(req.params.id));
    if (!r) return notFound(reply);
    const v = pageView(db, toPage(r));
    const incidents = db.all('SELECT * FROM incidents WHERE page_id = ? ORDER BY created DESC LIMIT 100', r.id).map(toIncident);
    return { ...v, incidents, publicUrl: `${config.publicUrl || ''}/status/${v.page.slug}` };
  });
  app.post<{ Body: PageInput }>('/api/status-pages', async (req, reply) => {
    const err = validatePage(db, req.body || {}) || slugTakenElsewhere(req.body?.slug || req.body?.title);
    return err ? reply.code(400).send({ error: err }) : { id: savePage(db, req.body) };
  });
  app.put<IdParam & { Body: PageInput }>('/api/status-pages/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!db.get('SELECT id FROM status_pages WHERE id = ?', id)) return notFound(reply);
    const err = validatePage(db, req.body || {}, id) || slugTakenElsewhere(req.body?.slug || req.body?.title);
    return err ? reply.code(400).send({ error: err }) : { id: savePage(db, req.body, id) };
  });
  app.delete<IdParam>('/api/status-pages/:id', async (req) => { deletePage(db, Number(req.params.id)); return { ok: true }; });
  type IncidentBody = { title?: string; impact?: Impact; status?: IncidentStatus; components?: string[]; message?: string };
  app.post<IdParam & { Body: IncidentBody }>('/api/status-pages/:id/incidents', async (req, reply) => {
    const id = Number(req.params.id);
    if (!db.get('SELECT id FROM status_pages WHERE id = ?', id)) return notFound(reply);
    if (!req.body?.title?.trim()) return reply.code(400).send({ error: 'title is required' });
    return { id: createIncident(db, id, { ...req.body, title: req.body.title }) };
  });
  app.patch<IdParam & { Body: IncidentBody }>('/api/incidents/:id', async (req, reply) => (updateIncident(db, Number(req.params.id), req.body || {}) ? { ok: true } : notFound(reply)));
  app.delete<IdParam>('/api/incidents/:id', async (req) => { db.run('DELETE FROM incidents WHERE id = ?', Number(req.params.id)); return { ok: true }; });

  // Status page URLs (/status/<slug>) are global, so a slug may exist in one project only.
  const slugTakenElsewhere = (wanted: string | undefined): string | null => {
    const slug = slugifyPage(wanted || '');
    if (!slug) return null;
    const mine = currentProjectSlug();
    const other = projects.list().find((p) => p.slug !== mine && projects.db(p.slug).get('SELECT 1 FROM status_pages WHERE slug = ?', slug));
    return other ? `The status page address "${slug}" is used by another project` : null;
  };
  const projectOfPage = (slug: string): string | null =>
    projects.list().find((p) => projects.db(p.slug).get('SELECT 1 FROM status_pages WHERE slug = ? AND published = 1', slug))?.slug ?? null;

  // Public, unauthenticated: only published pages, only names and states.
  const publicPage = (slug: string) => {
    const r = db.get('SELECT * FROM status_pages WHERE slug = ? AND published = 1', slug);
    return r ? publicView(pageView(db, toPage(r))) : null;
  };
  app.get<{ Params: { slug: string } }>('/api/public/status/:slug', async (req, reply) => {
    const project = projectOfPage(req.params.slug);
    const v = project ? projects.run(project, () => publicPage(req.params.slug)) : null;
    if (!v) return notFound(reply);
    reply.header('access-control-allow-origin', '*').header('cache-control', 'public, max-age=30');
    return v;
  });
  app.get<{ Params: { slug: string } }>('/status/:slug', async (req, reply) => {
    const project = projectOfPage(req.params.slug);
    const v = project ? projects.run(project, () => publicPage(req.params.slug)) : null;
    reply.header('cache-control', 'public, max-age=30');
    if (!v) return reply.code(404).type('text/html').send('<!doctype html><meta charset="utf-8"><title>Not found</title><p style="font-family:sans-serif;padding:40px">Status page not found.</p>');
    return reply.type('text/html; charset=utf-8').send(renderStatusHtml(v));
  });

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async (req) => {
    const origin = originOf(req, config.publicUrl);
    return {
      endpoint: origin,
      keys: listKeys(db),
      mcp: { url: origin ? `${origin}/mcp` : null, tokenPrefix: getSetting(db, 'mcp_token_prefix'), tools: MCP_TOOL_NAMES },
      ingestRate: config.ingestRate,
      retentionDays: usage.retentionDays(config.retentionDays),
      history: historyInfo(db, historyCfg()),
      email: (() => { const m = mailConfig(root); return { configured: !!m.url, source: m.source, smtp: maskSmtpUrl(m.url), from: m.from }; })(),
      passwordProtected: authOn,
      passwordSource,
      openIngest: config.openIngest,
    };
  });
  // Keys are shown once, in the response that creates them.
  app.post<{ Body: NewKey }>('/api/keys', async (req, reply) => {
    try {
      const { id, key, info } = createKey(db, req.body || {});
      projects.invalidate();
      return { id, key, info };
    } catch (e) { return reply.code(e instanceof KeyError ? 400 : 500).send({ error: (e as Error).message }); }
  });
  app.post<IdParam>('/api/keys/:id/rotate', async (req, reply) => {
    const r = rotateKey(db, Number(req.params.id));
    projects.invalidate();
    return r ? { id: r.id, key: r.key, info: r.info } : notFound(reply);
  });
  app.delete<IdParam>('/api/keys/:id', async (req) => { revokeKey(db, Number(req.params.id)); projects.invalidate(); return { ok: true }; });
  app.put<{ Body: { smtpUrl?: string; from?: string } }>('/api/settings/email', async (req, reply) => {
    if (mailConfig(root).source === 'env') return reply.code(409).send({ error: 'Email is configured with OBZERVER_SMTP_URL; change it there' });
    const url = String(req.body?.smtpUrl || '').trim();
    if (url && !/^smtps?:\/\//.test(url)) return reply.code(400).send({ error: 'SMTP URL must start with smtp:// or smtps://' });
    // An unchanged masked URL means "keep the stored one".
    if (!url.includes('••••')) setSetting(root, 'smtp_url', url);
    setSetting(root, 'mail_from', String(req.body?.from || '').trim());
    resetMailTransports();
    return { ok: true };
  });
  app.post<{ Body: { to?: string } }>('/api/settings/email/test', async (req, reply) => {
    const to = parseRecipients(req.body?.to);
    if (!to.length) return reply.code(400).send({ error: 'Enter at least one valid email address' });
    try {
      const r = await sendMail(root, { to, ...alertEmail({ ruleName: 'Test email', state: 'test', message: 'Email delivery from Obzerver works.', link: config.publicUrl, ts: Date.now() }) });
      return { ok: true, messageId: r.messageId };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });
  app.get('/api/settings/trackers', async () => publicTrackerSettings(db));
  app.put<{ Body: TrackerSettingsInput }>('/api/settings/trackers', async (req, reply) => {
    const b = req.body || {};
    const src = trackerSettings(db).source;
    for (const p of PROVIDERS) if (b[p] !== undefined && src[p] === 'env') return reply.code(409).send({ error: `${PROVIDER_LABEL[p]} is configured with environment variables; change it there` });
    try { saveTrackerSettings(db, b); return publicTrackerSettings(db); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { provider: Provider }; Body: TrackerSettingsInput }>('/api/settings/trackers/:provider/test', async (req, reply) => {
    if (!PROVIDERS.includes(req.params.provider)) return reply.code(404).send({ error: 'unknown tracker' });
    try { return await testTracker(db, req.params.provider, req.body || {}); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
  });

  // Webhooks from trackers: authenticated by their signature, not the dashboard password. Raw body kept for the HMAC.
  await app.register(async (hooks) => {
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const githubHook = async (req: FastifyRequest, reply: FastifyReply, slug: string) => {
      if (!projects.has(slug)) return reply.code(404).send({ error: `Unknown project "${slug}"` });
      return projects.run(slug, () => githubWebhook(req, reply));
    };
    hooks.post('/api/integrations/github/webhook', (req, reply) => githubHook(req, reply, DEFAULT_PROJECT));
    hooks.post<{ Params: { project: string } }>('/api/integrations/:project/github/webhook', (req, reply) => githubHook(req, reply, req.params.project));
    const githubWebhook = async (req: FastifyRequest, reply: FastifyReply) => {
      const raw = req.body as Buffer;
      if (!verifyGithubSignature(trackerSettings(db).githubWebhookSecret, raw, req.headers['x-hub-signature-256'] as string | undefined)) return reply.code(401).send({ error: 'bad signature' });
      let payload: Record<string, any>;
      try { payload = JSON.parse(raw.toString('utf8')) as Record<string, any>; } catch { return reply.code(400).send({ error: 'invalid JSON' }); }
      const result = handleGithubEvent(db, req.headers['x-github-event'] as string | undefined, payload);
      return { ok: true, result };
    };
    const linearHook = async (req: FastifyRequest, reply: FastifyReply, slug: string) => {
      if (!projects.has(slug)) return reply.code(404).send({ error: `Unknown project "${slug}"` });
      return projects.run(slug, () => linearWebhook(req, reply));
    };
    hooks.post('/api/integrations/linear/webhook', (req, reply) => linearHook(req, reply, DEFAULT_PROJECT));
    hooks.post<{ Params: { project: string } }>('/api/integrations/:project/linear/webhook', (req, reply) => linearHook(req, reply, req.params.project));
    const linearWebhook = async (req: FastifyRequest, reply: FastifyReply) => {
      const raw = req.body as Buffer;
      if (!verifyLinearSignature(trackerSettings(db).linearWebhookSecret, raw, req.headers['linear-signature'] as string | undefined)) return reply.code(401).send({ error: 'bad signature' });
      let payload: Record<string, any>;
      try { payload = JSON.parse(raw.toString('utf8')) as Record<string, any>; } catch { return reply.code(400).send({ error: 'invalid JSON' }); }
      // Linear signs a timestamp too: refuse replays older than 5 minutes.
      if (typeof payload.webhookTimestamp === 'number' && Math.abs(Date.now() - payload.webhookTimestamp) > 5 * 60000) return reply.code(401).send({ error: 'stale webhook' });
      return { ok: true, result: handleLinearEvent(db, payload) };
    };
  });
  // ---------------------------------------------------------------- Ask Obzeri (server-wide model settings)
  app.get('/api/settings/ai', async () => publicAiConfig(root));
  app.put<{ Body: AiInput | null }>('/api/settings/ai', async (req, reply) => {
    if (aiConfig(root)?.source === 'env') return reply.code(409).send({ error: 'The assistant is configured with OBZERVER_AI_* environment variables; change it there' });
    try { saveAiConfig(root, req.body ?? null); return publicAiConfig(root); }
    catch (e) { return reply.code(e instanceof AiError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.post<{ Body: AiInput }>('/api/settings/ai/test', async (req, reply) => {
    try {
      const cfg = req.body && Object.keys(req.body).length ? { ...configFromInput(root, req.body), source: 'settings' as const } : aiConfig(root);
      if (!cfg) return reply.code(400).send({ error: 'Set up a provider first' });
      return { ok: true, detail: await testAi(cfg) };
    } catch (e) { return reply.code(e instanceof AiError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  // The models the entered (or stored) key can use, for the settings form's model picker.
  app.post<{ Body: AiInput }>('/api/settings/ai/models', async (req, reply) => {
    try { return { models: await listAiModels(configFromInput(root, req.body || {}, { needModel: false })) }; }
    catch (e) { return reply.code(e instanceof AiError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  // One question → a stream of steps and a verified answer (text/event-stream). Runs in the request's project.
  app.post<{ Body: { question?: string; history?: ChatTurn[]; mode?: string } }>('/api/ai/ask', async (req, reply) => {
    const cfg = aiConfig(root);
    if (!cfg) return reply.code(400).send({ error: 'The assistant is not set up yet. Choose a model in Integrations → Ask Obzeri.' });
    const question = String(req.body?.question || '').trim();
    if (!question) return reply.code(400).send({ error: 'Ask a question' });
    if (question.length > 4000) return reply.code(400).send({ error: 'Keep the question under 4,000 characters' });
    // Who is asking, for the per-hour limit: the signed-in browser's session, or its address without a password.
    const session = /(?:^|;\s*)obz_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    const block = aiMeter.check(session ? `s:${crypto.createHash('sha256').update(session).digest('hex').slice(0, 24)}` : `ip:${req.ip}`);
    if (block) {
      if (block.retryAfter) reply.header('retry-after', String(block.retryAfter));
      return reply.code(block.status).send({ error: block.error, limit: block.kind });
    }
    const project = currentProjectSlug();
    const limits = aiMeter.limits();
    const ac = new AbortController();
    // The request's own 'close' fires once its body is read; the response's 'close' before the end means the client left.
    reply.raw.on('close', () => { if (!reply.raw.writableEnded) ac.abort(); });
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: AiEvent | { type: 'done' }) => {
      if (e.type === 'usage') e = { ...e, cost: aiMeter.cost(e.tokens) };
      if (!reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    try {
      await ask(db, cfg, { project: projects.get(project)?.name || project, question, history: Array.isArray(req.body?.history) ? req.body!.history : [], plain: req.body?.mode === 'simple', emit: send, signal: ac.signal, tools: toolOpts,
        limits, onTokens: (t, first) => aiMeter.record(project, cfg.model, t, first), overBudget: () => !!aiMeter.overBudget() });
    } catch (e) {
      if (!ac.signal.aborted) send({ type: 'error', message: (e as Error).message });
    }
    send({ type: 'done' });
    reply.raw.end();
  });

  app.get('/api/ai/usage', async () => aiMeter.report());
  app.put<{ Body: Partial<AiLimits> }>('/api/ai/usage', async (req, reply) => {
    try { aiMeter.save(req.body || {}); return aiMeter.report(); }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });

  app.post('/api/settings/mcp-token', async () => ({ token: newMcpToken(db), prefix: getSetting(db, 'mcp_token_prefix') }));

  // ---------------------------------------------------------------- dashboard
  if (fs.existsSync(path.join(config.publicDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.publicDir,
      wildcard: true,
      setHeaders: (res, file) => { res.setHeader('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/assets/') || req.url.startsWith('/status/') || req.method !== 'GET') return reply.code(404).send({ error: 'not found' });
      reply.header('cache-control', 'no-cache');
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async () => ({ name: 'obzerver', note: 'Dashboard not built. Run `npm run build` at the repo root.' }));
  }

  // ---------------------------------------------------------------- background
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown, label: string) => {
    const t = setInterval(() => { Promise.resolve().then(fn).catch((e: Error) => log(`${label}: ${e.message}`)); }, ms);
    t.unref();
    timers.push(t);
  };
  app.addHook('onClose', async () => { for (const t of timers) clearInterval(t); sqlserver.stop(); projects.close(); });
  /** Retention for the current project: the plan's window, and on plans past 7 days, span trees of fast successes go at 7. */
  const runRetention = async () => {
    await read('history', 'historyTick', historyCfg());
    const days = usage.retentionDays(config.retentionDays);
    await read('maintenance', 'retention', days);
    if (days > SPAN_TREE_DAYS && usage.plan().retentionDays != null) await read('maintenance', 'pruneSpanTrees');
  };
  // Background passes run once per project, each against its own database.
  const perProject = (label: string, fn: () => unknown) => () => projects.each(fn, (slug, e) => log(`${label} [${slug}]: ${e.message}`));

  return {
    app, db: root, config, alerts, ingest, projects, usage, aiMeter, ingestQueue, sqlserver, generatedPassword, passwordSource, runRetention: () => projects.each(runRetention, () => {}),
    async listen() {
      await app.listen({ port: config.port, host: config.host });
      every(config.alertIntervalMs, perProject('alerts', () => alerts.evaluate()), 'alerts');
      every(config.anomalyIntervalMs, perProject('anomalies', async () => { for (const t of detectAnomalies(db)) await alerts.onAnomaly(t); }), 'anomalies');
      every(60000, perProject('verify', () => onVerification(db, runVerification(db), log)), 'verify');
      every(config.ticketSyncMs, perProject('tickets', () => syncTickets(db, log)), 'tickets');
      every(60000, perProject('status', () => runAutoIncidents(db, Date.now(), log)), 'status');
      // Roll-ups first, so raw data is summarised before retention removes it.
      every(5 * 60000, perProject('history', () => read('history', 'historyTick', historyCfg())), 'history');
      every(3600e3, perProject('retention', () => runRetention()), 'retention');
      sqlserver.start();
      // On first start after an upgrade, roll up the raw days already stored in one go.
      const first = setTimeout(perProject('history', () => read('history', 'historyTick', historyCfg(), Date.now(), Math.ceil(config.retentionDays * 24) + 2)), 1500);
      first.unref();
      timers.push(first);
      return app;
    },
  };
}
