import { Redaction, recordRedactions, projectRules, saveProjectRules, addsRules, redactionSummary, type Counts as RedactionCounts } from './redaction.js';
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
import { attack, attackSummary, attacks, setAttackStatus, unseenSignIns } from './attacks.js';
import { readSbom } from './sbom.js';
import { checkVulnerabilities, prunePackages, recordSbom, saveVulnSettings, setVulnStatus, vulnConfig, vulnerabilitiesView, vulnerablePackages, type VulnConfig } from './vulnerabilities.js';
import { openSecretCount, secretFindings, secretGroups, leakFixPrompt, leakFixBlocked } from './secrets.js';
import { baseline, history, historyInfo, historyTick, typical, type HistoryKind, type Series } from './history.js';
import { Db, getSetting, setSetting, retention, hashSecret, newMcpToken, batchStored, noteBatch, type Row } from './db.js';
import { createKey, listKeys, revokeKey, rotateKey, KeyError, type NewKey, type KeyMatch } from './keys.js';
import { RateLimiter } from './ratelimit.js';
import { securityHeaders } from './headers.js';
import { addSecretColumns, sealChannels } from './vault.js';
import { Projects, ProjectError, DEFAULT_PROJECT, currentProjectSlug } from './projects.js';
import { aiConfig, publicAiConfig, saveAiConfig, configFromInput, testAi, listAiModels, ask, AiError, type AiInput, type AiEvent, type ChatTurn } from './ai.js';
import { createIngest, type Ingest } from './ingest.js';
import * as A from './anomalies.js';
import * as F from './forecasts.js';
import * as C from './correlate.js';
import * as I from './investigate.js';
import * as INV from './investigation.js';
import * as FI from './forecast-investigation.js';
import { keepLooking, type KeepLooking } from './keep-looking.js';
import * as DS from './dbservers.js';
import * as LLM from './llm.js';
import { FEATURES, addFeatures, type FeatureContext, type ServerFeature } from './features/index.js';
import { detect as detectAnomalies } from './anomalies.js';
import { createAlerts, RULE_TYPES, isRuleType, toRule, type Alerts, type Channel, type RuleParams } from './alerts.js';
import { mcpHandler, mcpToolNames, addTools } from './mcp.js';
import { issueRow, verifyFix, runVerification, MEASURABLE, type TimelineEntry } from './issues.js';
import {
  PROVIDERS, PROVIDER_LABEL, TrackerError, createTicket, publicTrackerSettings, saveTrackerSettings,
  testTracker, trackerSettings,
  type Provider, type TrackerSettingsInput, type TrackerPlus,
} from './trackers.js';
import * as Q from './queries.js';
import { simpleSecurity } from './simple-security.js';
import { simpleHome, simpleAlerts, saveSimpleAlerts, simpleTestRule, simpleReleases } from './simple.js';
import { listSlos, sloStatus, sloHistory, saveSlo, deleteSlo, validateSlo, toSlo, burnRulesFor, type SloInput } from './slos.js';
import { slugify as slugifyPage, toPage, toIncident, validatePage, savePage, deletePage, createIncident, updateIncident, pageView, publicView, renderStatusHtml, runAutoIncidents, type PageInput, type Impact, type IncidentStatus } from './status.js';
import { mailConfig, maskSmtpUrl, parseRecipients, sendMail, resetMailTransports, alertEmail } from './mailer.js';
import { Accounts, AccountError, PAT_PREFIX, type User } from './accounts.js';
import { Activity, ACTIVITY_VIEW_DAYS, DESCRIBE } from './activity.js';
import { Plan, LimitError, loadPlusModule, FREE_LIMITS, type PlusModule } from './plus.js';
import { SsoFlows, SsoError, SsoPlusError, ssoSettings, saveProviders, cleanProvider, publicProvider, KIND_NAME, SSO_KINDS, type EndpointOverrides, type IdentityPlus } from './sso.js';
import { addRoutes, needOf, can, deniedText, isRole, isProjectRole, ROLE_PERMISSIONS, ROLE_INFO, ROLES, PROJECT_ROLES } from './permissions.js';
import { AiMeter, AiPlusError, type AiLimits } from './aiusage.js';
import { IngestQueue } from './ingestqueue.js';
import { Reader } from './reader.js';
import { OtlpConverter, decodeJson, decodeProtobuf, partialSuccess, type OtelResource } from './otlp.js';
import { walStats } from './checkpoint.js';
import * as S from './simple.js';
import * as H from './history.js';
import { UsageMeter, pruneSpanTrees, SPAN_TREE_DAYS, type Feature, type UsageSettings } from './usage.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface ServerOptions {
  /** 0.28.0: Obzerver Plus. Undefined: @obzerver/plus (or OBZERVER_PLUS_MODULE) if installed; null: none (Free). */
  plus?: PlusModule | null;
  /** 0.27.3: other endpoints for the sign-in providers (tests). */
  ssoEndpoints?: EndpointOverrides;
  /** 0.33.0: clear stored credentials that the encryption key doesn't open (`obzerver encryption forget`). */
  forgetSecrets?: boolean;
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
  /** 0.30.0: how often forecasts are made (default every 5 minutes). */
  forecastIntervalMs?: number;
  /** How often linked GitHub/Linear tickets are polled. Default 120000 (OBZERVER_TICKET_SYNC_SECONDS). */
  ticketSyncMs?: number;
  logger?: boolean;
  publicDir?: string;
  /** Which dashboard mode new visitors start in: simple (default) or advanced. OBZERVER_DASHBOARD_MODE. */
  dashboardMode?: 'simple' | 'advanced' | string;
  /**
   * Obzerver Plus (0.28.1): SQL Server servers to collect from in the default project, as connection strings
   * (mssql://… URLs or ADO.NET strings), one per line or separated by " | ". OBZERVER_MSSQL. Read by Plus's collector.
   */
  mssql?: string;
  /** Obzerver Plus: how the SQL Server collector connects (tests stand in for tedious). */
  mssqlConnect?: unknown;
  /** Tests: how often LLM budgets are checked, and where the providers' cost APIs are. */
  llmBudgetCheckMs?: number;
  llmBillingUrls?: Partial<Record<'anthropic' | 'openai', string>>;
  /** 0.33.2: the check for known vulnerabilities: OBZERVER_VULNERABILITIES (on, off, or each project decides) and where it asks. */
  vulnerabilities?: Partial<VulnConfig>;
}

export interface ServerConfig {
  port: number; host: string; dbFile: string; password: string; openIngest: boolean; retentionDays: number; historyDays: number; historyHourlyDays: number;
  publicUrl: string | null; defaultKey: string | null; alertIntervalMs: number; anomalyIntervalMs: number; forecastIntervalMs: number; ticketSyncMs: number; logger: boolean; publicDir: string;
  dashboardMode: 'simple' | 'advanced';
  ingestRate: number; ingestQueue: number; shedLagMs: number; readThreads: number; trustProxy: boolean | string;
  /** How often LLM budgets are checked per project after LLM calls arrive (default 30 s; tests use 0). */
  llmBudgetCheckMs?: number;
  /** Where the providers' cost APIs are (tests point them at a fake). */
  llmBillingUrls?: Partial<Record<'anthropic' | 'openai', string>>;
  vulnerabilities: VulnConfig;
}

export interface ObzerverServer {
  app: FastifyInstance;
  db: Db;
  config: ServerConfig;
  alerts: Alerts;
  /** 0.25.4: redaction before storage (rules, pseudonym secrets for search). */
  redaction: Redaction;
  /** 0.27.0: the people who sign in. */
  accounts: Accounts;
  /** Ingest into the default project. */
  ingest: Ingest;
  projects: Projects;
  /** Usage in Observability Events against the plan. */
  usage: UsageMeter;
  /** Ask Obzeri tokens, budgets and rate limit. */
  aiMeter: AiMeter;
  /** Ingest batches waiting to be written, and the busy signals. */
  ingestQueue: IngestQueue;
  /** The features loaded (0.28.1: with Obzerver Plus's), e.g. to reach Plus's SQL Server collectors in tests. */
  features: ServerFeature[];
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
    forecastIntervalMs: Number(opts.forecastIntervalMs ?? env.OBZERVER_FORECAST_INTERVAL_MS ?? 300000),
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
    llmBudgetCheckMs: opts.llmBudgetCheckMs, llmBillingUrls: opts.llmBillingUrls,
    vulnerabilities: vulnConfig(env, opts.vulnerabilities),
  };

  config.historyHourlyDays = Math.min(config.historyHourlyDays, config.historyDays);

  // One SQLite file per project; `db` resolves to the current request's project (see projects.ts).
  const projects = new Projects(config.dbFile, { defaultKey: config.defaultKey, forgetSecrets: opts.forgetSecrets });
  const root = projects.root;
  // 0.28.0: Free's limits, lifted by Obzerver Plus (plus.ts).
  const plan = new Plan(root, opts.plus !== undefined ? opts.plus : await loadPlusModule(env), env);
  // 0.28.1: Plus's own features, with their permissions, before any route is registered.
  const plusFeatures = addFeatures((await plan.features()) as ServerFeature[]);
  for (const f of plusFeatures) { f.plus = true; if (f.permissions) addRoutes(f.permissions); if (f.secretColumns) addSecretColumns(f.secretColumns); }
  projects.sealAll();
  addTools(plusFeatures.flatMap((f) => f.tools ?? []), true, () => plan.isPlus());
  const live = (f: ServerFeature) => !f.plus || plan.isPlus();
  const limitFail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof LimitError) return reply.code(402).send({ error: e.message, limit: e.limit });
    throw e;
  };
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
  aiMeter.governance = () => plan.isPlus();
  const FEATURE_TEXT: Record<Feature, { label: string; from: string }> = {
    logs: { label: 'Logs', from: 'Pro' }, alerts: { label: 'Alerts', from: 'Pro' }, slos: { label: 'SLOs', from: 'Scale' },
  };
  const lockedText = (f: Feature): string | null => (usage.feature(f) ? null
    : `${FEATURE_TEXT[f].label} aren't included in the ${usage.plan().name} plan. They come with ${FEATURE_TEXT[f].from} and up (Usage → Plan).`);
  // On a plan, long-term roll-ups are kept for the plan's retention window too; Self-hosted keeps OBZERVER_HISTORY_DAYS.
  const historyCfg = () => {
    const fromUsage = usage.plan().retentionDays == null ? config.historyDays : Math.min(config.historyDays, usage.retentionDays(config.retentionDays));
    // Free keeps 30 days of history (four of each weekday for the baselines); Plus as long as OBZERVER_HISTORY_DAYS says.
    const days = Math.min(fromUsage, plan.limits().historyDays);
    return { hourlyDays: Math.min(config.historyHourlyDays, days), days };
  };
  const log = (m: string) => process.stdout.write(`[obzerver] ${m}\n`);
  // 0.29.0: Jira and Azure DevOps are Plus's (the tickets feature's), passed in only while the license is valid.
  const plusTrackers = (): TrackerPlus[] => (plan.isPlus() ? plusFeatures.flatMap((f) => (f.trackers as TrackerPlus[] | undefined) ?? []) : []);
  // Issues opened by alerts also get a ticket when auto-create is on.
  const autoTicket = (issueId: number) => {
    const provider = trackerSettings(db, plusTrackers()).autoCreate;
    if (provider) createTicket(db, issueId, provider, config.publicUrl, plusTrackers()).catch((e: Error) => log(`auto ticket #${issueId}: ${e.message}`));
  };
  // 0.32.9: an anomaly's investigation is worked out by the read worker (see `read` below).
  const alerts = createAlerts(db, { publicUrl: config.publicUrl, log, onIssueOpened: autoTicket, mailDb: root, enabled: (f) => usage.feature(f),
    investigate: (gid, now) => read('investigation', 'investigation', gid, now) });
  // Ingest prepares statements against one database, so there is one per project.
  const ingests = new Map<string, Ingest>();
  const ingestFor = (slug: string): Ingest => {
    let i = ingests.get(slug);
    if (!i) { i = createIngest(projects.db(slug), { onNewErrorGroup: (g) => { void alerts.onNewErrorGroup(g); }, onSecret: (e) => { void alerts.onSecretLeak(e); }, onAttack: (e) => { void alerts.onAttack(e); } }); ingests.set(slug, i); }
    return i;
  };
  /** Meter a batch, store what the plan keeps, and count it. */
  /** 0.25.4: redaction in the collector (redaction.ts). */
  const redaction = new Redaction();
  // The demo's apps "sent" with this key, so searching the demo by a real email finds its pseudonyms.
  const demoKey = getSetting(root, 'demo_ingest_key');
  if (demoKey) redaction.noteKey(DEFAULT_PROJECT, 'demo', demoKey);
  const NOTHING = { traces: 0, spans: 0, errors: 0, logs: 0, runtime: 0, metrics: 0 };
  const meteredIngest = (slug: string, payload: IngestPayload) => {
    // 0.32.9: a batch the SDK sends again after a timeout, already stored: answered as accepted, but stored and
    // metered once. The id is noted with the batch, in its transaction, so a batch that fails isn't remembered.
    if (batchStored(projects.db(slug), payload.batchId)) return { refuse: false as const, state: usage.state().state, accepted: NOTHING, duplicate: true as const };
    const a = usage.admit(payload);
    if (a.refuse) return a;
    noteBatch(projects.db(slug), payload.batchId);
    const svc = payload.service || ({} as IngestPayload['service']);
    // 0.25.4: redaction before storage: OpenTelemetry data gets the defaults, all data the project's own rules.
    const pdb = projects.db(slug);
    let redacted: RedactionCounts = {};
    try { redacted = redaction.apply(slug, pdb, a.payload, a.payload.sdk?.name === '@obzerver/node'); } catch (e) { app.log.warn({ err: e, slug }, 'redaction failed'); }
    const accepted = projects.run(slug, () => ingestFor(slug)(a.payload));
    try { recordRedactions(pdb, String(svc?.id || 'unknown').slice(0, 200), a.payload.redactions, redacted); } catch { /* counts only */ }
    for (const f of FEATURES) if (live(f)) f.afterIngest?.(featureCtx, slug, accepted);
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
  securityHeaders(app, { https: !!config.publicUrl?.startsWith('https:') });
  // 0.24.0: what features (SQL Server, LLM calls) get from the server. The read path joins it further down.
  const featureCtx = {
    app, projects, config, root,
    // Made further down, with the accounts.
    get activity() { return activity; },
    log: (m: string) => process.stdout.write(`[obzerver] ${m}\n`), isPlus: () => plan.isPlus(), options: opts as Record<string, unknown>,
    mail: (to: string, subject: string, text: string, path?: string) => sendMail(root, { to: parseRecipients(to), subject, text,
      html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>${config.publicUrl && path ? `<p><a href="${config.publicUrl}${path}">Open in Obzerver</a></p>` : ''}` }),
  } as unknown as FeatureContext;
  app.addHook('onClose', async () => { ingestQueue.close(); });
  // 0.27.1: every API route that changes something names its permission (permissions.ts), or the server won't start.
  app.addHook('onRoute', (r) => {
    if (!r.url.startsWith('/api/')) return;
    for (const m of [r.method].flat()) if (m !== 'OPTIONS' && !needOf(m, r.url)) throw new Error(`${m} ${r.url} has no permission in permissions.ts`);
  });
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
  const MODULES = { queries: Q, simple: S, history: H, anomalies: A, forecasts: F, correlate: C, investigate: I, investigation: INV, forecastInvestigation: FI, dbservers: DS, llm: LLM, maintenance: { retention, pruneSpanTrees } } as const;
  /** 0.28.1: Obzerver Plus's read modules (name → path), imported on first use here and in the read worker. */
  const extModules = new Map<string, { path: string; load: () => Promise<Record<string, unknown>>; mod?: Promise<Record<string, unknown>> }>();
  const read = <T = any>(module: keyof typeof MODULES | (string & {}), fn: string, ...args: unknown[]): Promise<T> => {
    const ext = module in MODULES ? undefined : extModules.get(module);
    if (!(module in MODULES) && !ext) return Promise.reject(new Error(`No module ${module}`));
    return reader.run<T>(db.path, db, module, fn, args, async () => {
      const m = ext ? await (ext.mod ??= ext.load()) : (MODULES as Record<string, unknown>)[module] as Record<string, unknown>;
      return (m[fn] as (...a: unknown[]) => T)(db, ...args);
    }, ext?.path);
  };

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
  // 0.27.0: accounts. Until the first one exists, the dashboard password (if any) is how people sign in; from then on,
  // only accounts are: the password can then still prove who may create the owner, nothing more.
  const accounts = new Accounts(root);
  // 0.27.4: who did what (activity.ts).
  const activity = new Activity(root, (id) => accounts.get(id)?.name ?? null);
  app.addHook('onResponse', (req, reply, done) => {
    try {
      if (req.method === 'GET' || req.method === 'HEAD' || !req.url.startsWith('/api/') || reply.statusCode >= 300 || !req.routeOptions.url) return done();
      const need = needOf(req.method, req.routeOptions.url);
      const u = userOf(req);
      // Changes to your own account count when activity.ts describes them (tokens, password); sign-in pages never do.
      if (!u || !need || need === 'public' || (need === 'self' && !DESCRIBE[`${req.method} ${req.routeOptions.url}`])) return done();
      activity.record({
        route: `${req.method} ${req.routeOptions.url}`, params: (req.params ?? {}) as Record<string, string>, body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
        userId: u.id, userName: u.name, ip: req.ip, project: typeof need === 'object' && need.scope === 'project' ? (req as FastifyRequest & { obzProject?: string }).obzProject ?? null : null,
      });
    } catch (e) { req.log.error(e); }
    done();
  });
  const legacyOn = !!pwHash;
  const authOn = (): boolean => legacyOn || accounts.count() > 0;
  const sign = (exp: number | string): string => `${exp}.${crypto.createHmac('sha256', secret + (pwHash ?? '')).update(String(exp)).digest('hex')}`;
  const cookieToken = (cookie: string | undefined): string | null => (cookie ? /(?:^|;\s*)obz_session=([^;]+)/.exec(cookie)?.[1] ?? null : null);
  const validLegacy = (t: string | null): boolean => {
    if (!t || !legacyOn) return false;
    const [exp] = t.split('.');
    const expected = sign(exp);
    return Number(exp) > Date.now() && t.length === expected.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected));
  };
  /** Who a request is: a signed-in user, the legacy password session (before the first account), or nobody. */
  const whoIs = (req: FastifyRequest): { user: User; sessionId: string } | { legacy: true } | null => {
    const t = cookieToken(req.headers.cookie);
    if (accounts.count() > 0) return accounts.session(t);
    return validLegacy(t) ? { legacy: true } : null;
  };
  const userOf = (req: FastifyRequest): User | null => (req as FastifyRequest & { obzUser?: User }).obzUser ?? null;
  const sessionCookie = (t: string, maxAge: number) => `obz_session=${t}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${config.publicUrl?.startsWith('https:') ? '; Secure' : ''}`;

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
  const READ_KEY_DENIED = ['/api/settings', '/api/projects', '/api/simple/alerts', '/api/alerts', '/api/ai', '/api/account', '/api/team'];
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
    if (!authOn()) return;
    const who = whoIs(req);
    if (!who) return reply.code(401).send({ error: 'unauthorized' });
    if ('user' in who) Object.assign(req, { obzUser: who.user, obzSession: who.sessionId });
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
  /** 0.27.1: why a signed-in person may not do this (null: they may). Read keys and servers without accounts pass. */
  const refusal = (req: FastifyRequest, slug: string | null): string | null => {
    if (!req.routeOptions.url) return null; // no such route: the 404 answers
    const need = needOf(req.method, req.routeOptions.url);
    if (!need || need === 'public') return need ? null : 'Not allowed';
    const u = userOf(req);
    if (!u) return null; // no accounts yet (or a read key, checked above): as before
    if (need === 'self') return null;
    const role = need.scope === 'account' || !slug ? u.role : accounts.roleIn(u, slug);
    return can(role, need.perm) ? null : deniedText(need.perm, role);
  };
  app.addHook('preHandler', (req, reply, done) => {
    if (!req.url.startsWith('/api/')) return done();
    if (GLOBAL_API.some((p) => req.url.startsWith(p))) {
      const no = refusal(req, null);
      if (no) { reply.code(403).send({ error: no }); return; }
      return done();
    }
    const q = (req.query as Record<string, unknown> | undefined)?.project;
    const h = req.headers['x-obzerver-project'];
    const asked = (Array.isArray(h) ? h[0] : h) || q;
    // A read key belongs to one project: it decides, and naming another one is refused.
    const keyProject = (req as FastifyRequest & { keyProject?: string }).keyProject;
    if (keyProject && asked && asked !== keyProject) { reply.code(403).send({ error: `This key belongs to project "${keyProject}"` }); return; }
    const slug = String(keyProject || asked || DEFAULT_PROJECT);
    if (!projects.has(slug)) { reply.code(404).send({ error: `Unknown project "${slug}"` }); return; }
    const no = refusal(req, slug);
    if (no) { reply.code(403).send({ error: no }); return; }
    (req as FastifyRequest & { obzProject?: string }).obzProject = slug;
    projects.run(slug, () => done());
  });

  // ---------------------------------------------------------------- projects
  // Someone with no access to a project doesn't see it.
  app.get('/api/projects', async (req) => projects.list().filter((p) => { const u = userOf(req); return !u || accounts.roleIn(u, p.slug) !== 'none'; }).map((p) => {
    const d = projects.db(p.slug);
    const apps = d.get<{ n: number }>('SELECT COUNT(*) n FROM services')!.n;
    const last = d.get<{ t: number | null }>('SELECT MAX(last_seen) t FROM services')!.t;
    return { ...p, apps, lastSeen: last };
  }));
  app.post<{ Body: { name?: string; slug?: string } }>('/api/projects', async (req, reply) => {
    try {
      plan.check('projects', projects.list().length);
      const p = projects.create(String(req.body?.name || ''), req.body?.slug || undefined);
      // Shown once: only their hashes are stored.
      const first = projects.firstSecrets(p.slug);
      return { ...p, ingestKey: first.ingestKey, mcpToken: first.mcpToken };
    } catch (e) { if (e instanceof LimitError) return limitFail(reply, e); return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.patch<{ Params: { slug: string }; Body: { name?: string } }>('/api/projects/:slug', async (req, reply) => {
    try { return projects.rename(req.params.slug, String(req.body?.name || '')); }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.delete<{ Params: { slug: string } }>('/api/projects/:slug', async (req, reply) => {
    try {
      const file = projects.has(req.params.slug) ? projects.db(req.params.slug).path : null;
      if (file) reader.forget(file);
      projects.remove(req.params.slug); ingests.delete(req.params.slug); accounts.dropProject(req.params.slug); usage.invalidate(); return { ok: true };
    }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });

  // ---------------------------------------------------------------- 0.27.0: sign-in, first account, links
  const publicUser = (u: User) => ({ id: u.id, email: u.email, name: u.name, role: u.role, projects: u.projects, password: u.password, signIns: u.signIns });
  const mailReady = () => !!mailConfig(root).url;
  const linkTo = (req: FastifyRequest, path: string) => `${originOf(req, config.publicUrl) ?? ''}${path}`;
  const accountError = (reply: FastifyReply, e: unknown) => {
    if (e instanceof AccountError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  /** `how`: for the activity log (0.28.2), e.g. "with a password", "with Google". */
  const signIn = (req: FastifyRequest, reply: FastifyReply, u: User, how = 'with a password') => {
    const s = accounts.startSession(u.id, { userAgent: String(req.headers['user-agent'] || ''), ip: req.ip });
    reply.header('set-cookie', sessionCookie(s.token, s.maxAge));
    activity.event({ action: 'auth.login', text: `signed in ${how}`, userId: u.id, userName: u.name, ip: req.ip });
  };
  /** A sign-in that failed (0.28.2), by the email or account tried. */
  const signInFailed = (req: FastifyRequest, who: string, why: string) => activity.event({ action: 'auth.failed', text: `failed to sign in: ${why}`, userId: null, userName: who || 'someone', ip: req.ip });
  /** Email a link when SMTP is set up; the link is returned either way, to pass on by hand. */
  const mailLink = async (to: string, subject: string, text: string, link: string): Promise<boolean> => {
    if (!mailReady()) return false;
    try {
      await sendMail(root, { to: [to], subject, text: `${text}\n\n${link}\n`, html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p><p><a href="${link}">${link}</a></p>` });
      return true;
    } catch { return false; }
  };

  app.get('/api/auth', async (req) => {
    const who = whoIs(req);
    const users = accounts.count();
    return {
      required: authOn(), ok: !authOn() || !!who,
      // No account yet: the first one is created by whoever is here (and on a server with a dashboard password, knows it).
      setup: users === 0, legacy: legacyOn && users === 0,
      user: who && 'user' in who ? publicUser(who.user) : null,
      // 0.27.1: what each role may do, so the dashboard hides what the server would refuse.
      permissions: ROLE_PERMISSIONS,
      // 0.27.3: the providers on the sign-in page.
      sso: users > 0 ? ssoUsable().map((p) => ({ id: p.id, kind: p.kind, name: p.name })) : [],
    };
  });
  app.post<{ Body: { email?: string; password?: string } }>('/api/auth/login', async (req, reply) => {
    const wait = limits.login.peek(req.ip);
    if (wait) return tooMany(reply, wait);
    const password = String(req.body?.password || '');
    if (accounts.count() > 0) {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const byEmail = limits.login.peek(`email:${email}`);
      if (byEmail) return tooMany(reply, byEmail);
      const u = accounts.check(email, password);
      if (u) { limits.login.reset(req.ip); limits.login.reset(`email:${email}`); signIn(req, reply, u); return { ok: true, user: publicUser(u) }; }
      limits.login.take(req.ip); limits.login.take(`email:${email}`);
      signInFailed(req, email, 'wrong email or password');
      return reply.code(401).send({ ok: false, error: 'Wrong email or password' });
    }
    const given = Buffer.from(hashSecret(password));
    if (!legacyOn || crypto.timingSafeEqual(given, Buffer.from(pwHash!))) {
      limits.login.reset(req.ip);
      reply.header('set-cookie', sessionCookie(sign(Date.now() + 30 * 86400e3), 30 * 86400));
      return { ok: true };
    }
    limits.login.take(req.ip);
    return reply.code(401).send({ ok: false, error: 'Wrong password' });
  });
  app.post<{ Body: { email?: string; name?: string; password?: string; currentPassword?: string } }>('/api/auth/setup', async (req, reply) => {
    if (accounts.count() > 0) return reply.code(409).send({ error: 'The first account already exists. Sign in, or ask an owner for an invite.' });
    if (legacyOn && !validLegacy(cookieToken(req.headers.cookie))) {
      const wait = limits.login.peek(req.ip);
      if (wait) return tooMany(reply, wait);
      const given = Buffer.from(hashSecret(String(req.body?.currentPassword || '')));
      if (!crypto.timingSafeEqual(given, Buffer.from(pwHash!))) { limits.login.take(req.ip); return reply.code(401).send({ error: 'Enter the current dashboard password to create the first account.' }); }
    }
    try {
      const u = accounts.create(String(req.body?.email || ''), String(req.body?.name || ''), String(req.body?.password || ''), 'owner');
      signIn(req, reply, u, 'for the first time, creating the owner account');
      return { ok: true, user: publicUser(u) };
    } catch (e) { return accountError(reply, e); }
  });
  app.post('/api/auth/logout', async (req, reply) => {
    const out = accounts.session(cookieToken(req.headers.cookie))?.user;
    if (out) activity.event({ action: 'auth.logout', text: 'signed out', userId: out.id, userName: out.name, ip: req.ip });
    accounts.endSession(cookieToken(req.headers.cookie));
    reply.header('set-cookie', 'obz_session=; Path=/; Max-Age=0');
    return { ok: true };
  });
  // ---------------------------------------------------------------- 0.27.3: Google, Microsoft, GitHub, OIDC
  /** 0.28.1: Obzerver Plus's sign-in additions (any OpenID Connect provider, join by email domain), when licensed. */
  const identity = (): IdentityPlus | null => (plan.isPlus() ? (plusFeatures.find((f) => f.identity)?.identity as IdentityPlus | undefined) ?? null : null);
  /** Providers that work now: an OpenID Connect one needs Plus. */
  const ssoUsable = () => ssoSettings(root).providers.filter((p) => p.enabled && (p.kind !== 'oidc' || identity()));
  const sso = new SsoFlows(opts.ssoEndpoints, identity);
  const callbackUrl = (req: FastifyRequest, id: string) => linkTo(req, `/api/auth/sso/${encodeURIComponent(id)}/callback`);
  const ssoProvider = (id: string) => ssoUsable().find((p) => p.id === id) ?? null;
  /** Back to the dashboard with what went wrong (the sign-in page or Account shows it). */
  const ssoBack = (reply: FastifyReply, to: string, error: string) => reply.redirect(`${to}${to.includes('?') ? '&' : '?'}sso_error=${encodeURIComponent(error)}`);
  app.get<{ Params: { id: string }; Querystring: { link?: string } }>('/api/auth/sso/:id/start', async (req, reply) => {
    const p = ssoProvider(req.params.id);
    if (!p) return ssoBack(reply, '/', 'That sign-in option is turned off.');
    if (accounts.count() === 0) return ssoBack(reply, '/', 'Create the first account first.');
    // Connecting a provider to the account you're signed in with (Account page).
    // (/api/auth/* runs before the sign-in check, so the session is read here.)
    const who = req.query.link ? whoIs(req) : null;
    const linkUser = who && 'user' in who ? who.user.id : null;
    if (req.query.link && !linkUser) return ssoBack(reply, '/', 'Sign in first, then connect.');
    try { return reply.redirect(await sso.start(p, callbackUrl(req, p.id), linkUser)); } catch (e) { return ssoBack(reply, linkUser ? '/account' : '/', (e as Error).message); }
  });
  app.get<{ Params: { id: string }; Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>('/api/auth/sso/:id/callback', async (req, reply) => {
    const wait = limits.login.peek(req.ip);
    if (wait) return ssoBack(reply, '/', `Too many attempts. Try again in ${Math.ceil(wait / 1000)} seconds.`);
    const p = ssoProvider(req.params.id);
    let back = '/';
    let tried = '';
    try {
      if (!p) throw new SsoError('That sign-in option is turned off.');
      const st = sso.take(String(req.query.state || ''), p.id);
      if (st.linkUser) back = '/account';
      if (req.query.error) throw new SsoError(req.query.error === 'access_denied' ? 'Sign-in was cancelled.' : `${p.name}: ${req.query.error_description || req.query.error}`);
      if (!req.query.code) throw new SsoError(`${p.name} sent no code back.`);
      const who = await sso.finish(p, String(req.query.code), st, callbackUrl(req, p.id));
      tried = who.email ?? '';
      const linked = accounts.byIdentity(p.id, who.subject);
      // Connecting to the account that is signed in.
      if (st.linkUser) {
        if (linked && linked.id !== st.linkUser) throw new SsoError(`This ${p.name} account is already connected to ${linked.email}.`);
        accounts.link(st.linkUser, p.id, who.subject, who.email);
        return reply.redirect(`/account?connected=${encodeURIComponent(p.id)}`);
      }
      let u = linked;
      if (!u) {
        if (!who.email || !who.emailVerified) throw new SsoError(who.why ?? `${p.name} didn't confirm your email address, so it can't be matched to an account.`);
        u = accounts.byEmail(who.email);
        if (!u) {
          const domain = who.email.split('@')[1];
          const role = accounts.takeInvite(who.email) ?? identity()?.joinRole(root, who.email) ?? null;
          if (!role) throw new SsoError(`There is no Obzerver account for ${who.email}. Ask an admin to invite you.`);
          try { plan.check('accounts', accounts.count()); } catch (e) { throw new SsoError((e as Error).message.replace('Settings → Plus', 'ask an admin')); }
          u = accounts.createExternal(who.email, who.name, role);
        }
      }
      if (u.disabled) throw new SsoError('This account is disabled. Ask an admin.');
      accounts.link(u.id, p.id, who.subject, who.email);
      limits.login.reset(req.ip);
      signIn(req, reply, accounts.get(u.id)!, `with ${p.name}`);
      return reply.redirect('/');
    } catch (e) {
      if (!(e instanceof SsoError || e instanceof AccountError)) req.log.error(e);
      limits.login.take(req.ip);
      if (p) signInFailed(req, tried, `with ${p.name}: ${e instanceof SsoError || e instanceof AccountError ? e.message : 'an unexpected error'}`);
      return ssoBack(reply, back, e instanceof SsoError || e instanceof AccountError ? e.message : 'Sign-in failed. Try again.');
    }
  });
  // The providers (owners and admins, server-wide).
  app.get('/api/settings/sso', async (req) => {
    const s = ssoSettings(root);
    return {
      providers: s.providers.map(publicProvider), join: identity()?.join(root) ?? null,
      kinds: SSO_KINDS.map((k) => ({ kind: k, name: KIND_NAME[k], plus: k === 'oidc' || undefined, available: k !== 'oidc' || !!identity() })),
      callbackBase: linkTo(req, '/api/auth/sso/'),
      // Providers accept https, and http only for this machine.
      https: /^(https:|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$))/.test(originOf(req, config.publicUrl) ?? ''),
      accounts: accounts.count(),
    };
  });
  const ssoFail = (reply: FastifyReply, e: unknown) => { if (e instanceof SsoPlusError) return reply.code(402).send({ error: e.message, plus: 'identity' }); if (e instanceof SsoError) return reply.code(400).send({ error: e.message }); throw e; };
  app.post<{ Body: Record<string, unknown> }>('/api/settings/sso/providers', async (req, reply) => {
    const all = ssoSettings(root).providers;
    if (req.body?.kind !== 'oidc' && all.some((p) => p.kind === req.body?.kind)) return reply.code(409).send({ error: `${KIND_NAME[req.body?.kind as 'google'] ?? 'That provider'} is already set up: edit it instead.` });
    try { const p = cleanProvider(req.body ?? {}, null, all.map((x) => x.id), identity()); saveProviders(root, [...all, p]); return { ok: true, provider: publicProvider(p) }; } catch (e) { return ssoFail(reply, e); }
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/settings/sso/providers/:id', async (req, reply) => {
    const all = ssoSettings(root).providers;
    const prev = all.find((p) => p.id === req.params.id);
    if (!prev) return reply.code(404).send({ error: 'No such provider' });
    try { const p = cleanProvider(req.body ?? {}, prev, [], identity()); saveProviders(root, all.map((x) => (x.id === p.id ? p : x))); return { ok: true, provider: publicProvider(p) }; } catch (e) { return ssoFail(reply, e); }
  });
  app.delete<{ Params: { id: string } }>('/api/settings/sso/providers/:id', async (req, reply) => {
    const all = ssoSettings(root).providers;
    if (!all.some((p) => p.id === req.params.id)) return reply.code(404).send({ error: 'No such provider' });
    saveProviders(root, all.filter((p) => p.id !== req.params.id));
    return { ok: true };
  });
  // ---------------------------------------------------------------- 0.27.4: personal MCP tokens
  // Each person's own: they act as that person, with their role, in any project they can see (?project= on the URL).
  const mcpUrl = (req: FastifyRequest) => linkTo(req, '/mcp');
  app.get('/api/account/tokens', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    return { tokens: accounts.tokens(u.id), url: mcpUrl(req), projects: projects.list().filter((p) => accounts.roleIn(u, p.slug) !== 'none').map((p) => ({ slug: p.slug, name: p.name })) };
  });
  app.post<{ Body: { name?: string } }>('/api/account/tokens', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    try { const { token, info } = accounts.createToken(u.id, String(req.body?.name || '')); return { ok: true, token, info }; } catch (e) { return accountError(reply, e); }
  });
  app.delete<{ Params: { id: string } }>('/api/account/tokens/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    return accounts.revokeToken(u.id, Number(req.params.id)) ? { ok: true } : reply.code(404).send({ error: 'No such token' });
  });

  // ---------------------------------------------------------------- 0.27.4: activity
  // Settings → Activity (owners and admins): the last ACTIVITY_VIEW_DAYS days; the full history is the Plus audit log.
  app.get<{ Querystring: { user?: string; project?: string } }>('/api/activity', async (req) => {
    const since = Date.now() - ACTIVITY_VIEW_DAYS * 86400e3;
    const people = accounts.list().map((u) => ({ id: u.id, name: u.name }));
    return { days: ACTIVITY_VIEW_DAYS, entries: activity.list({ since, userId: Number(req.query.user) || undefined, project: req.query.project || undefined, limit: 500 }), people, projects: projects.list().map((p) => ({ slug: p.slug, name: p.name })) };
  });
  // The latest change to things on a page ("Resolved by Dana · 2h ago"), in this project.
  app.get<{ Querystring: { targets?: string } }>('/api/activity/last', async (req) => {
    const targets = String(req.query.targets || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 500);
    return activity.lastOf(currentProjectSlug(), targets);
  });

  // ---------------------------------------------------------------- 0.28.0: Free and Plus
  /** The plan, and how much of each Free limit is used. */
  const planReport = () => {
    const info = plan.info();
    const per = (table: string) => Math.max(0, ...projects.list().map((p) => projects.db(p.slug).get<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`)?.n ?? 0));
    const { text, from } = plan.licenseText();
    return {
      ...info, free: FREE_LIMITS, licenseFrom: text ? from : null,
      used: { accounts: accounts.count() + accounts.invites().length, projects: projects.list().length, slosPerProject: per('slos'), statusPagesPerProject: per('status_pages'), historyDays: historyCfg().days },
    };
  };
  app.get('/api/plus', async () => planReport());
  app.put<{ Body: { license?: string } }>('/api/plus/license', async (req, reply) => {
    try { plan.install(String(req.body?.license || '')); return planReport(); } catch (e) { return limitFail(reply, e); }
  });
  app.delete('/api/plus/license', async () => { plan.remove(); return planReport(); });

  app.delete<{ Params: { id: string } }>('/api/account/identities/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    try { accounts.unlink(u.id, Number(req.params.id)); return { ok: true }; } catch (e) { return accountError(reply, e); }
  });

  // Invite and reset links: what they are (nothing used up by looking), then using them.
  app.get<{ Params: { kind: string; token: string } }>('/api/auth/link/:kind/:token', async (req, reply) => {
    const kind = req.params.kind === 'reset' ? 'reset' : req.params.kind === 'invite' ? 'invite' : null;
    const l = kind ? accounts.peek(kind, req.params.token) : null;
    return l ? { kind, email: l.email } : reply.code(410).send({ error: `This ${kind ?? ''} link has expired or was already used. Ask for a new one.`.replace('  ', ' ') });
  });
  app.post<{ Params: { token: string }; Body: { name?: string; password?: string } }>('/api/auth/invite/:token', async (req, reply) => {
    try {
      plan.check('accounts', accounts.count());
      const u = accounts.acceptInvite(req.params.token, String(req.body?.name || ''), String(req.body?.password || ''));
      signIn(req, reply, u, 'for the first time, from an invite');
      return { ok: true, user: publicUser(u) };
    } catch (e) { if (e instanceof LimitError) return limitFail(reply, e); return accountError(reply, e); }
  });
  app.post<{ Params: { token: string }; Body: { password?: string } }>('/api/auth/reset/:token', async (req, reply) => {
    try {
      const u = accounts.reset(req.params.token, String(req.body?.password || ''));
      signIn(req, reply, u, 'after resetting their password');
      return { ok: true, user: publicUser(u) };
    } catch (e) { return accountError(reply, e); }
  });

  // ---------------------------------------------------------------- your account
  const needUser = (req: FastifyRequest, reply: FastifyReply): User | null => {
    const u = userOf(req);
    if (!u) { reply.code(403).send({ error: accounts.count() ? 'Sign in with your account.' : 'Create the first account first (Settings → Team).' }); return null; }
    return u;
  };
  app.get('/api/account', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const names = Object.fromEntries(ssoSettings(root).providers.map((p) => [p.id, { name: p.name, kind: p.kind, enabled: p.enabled }]));
    return {
      user: publicUser(u), sessions: accounts.sessions(u.id, (req as FastifyRequest & { obzSession?: string }).obzSession ?? null),
      // 0.27.3: the providers this account signs in with, and the ones it could connect.
      identities: accounts.identities(u.id).map((i) => ({ ...i, name: names[i.provider]?.name ?? i.provider, kind: names[i.provider]?.kind ?? null })),
      providers: ssoUsable().map((p) => ({ id: p.id, kind: p.kind, name: p.name })),
    };
  });
  app.post<{ Body: { current?: string; next?: string } }>('/api/account/password', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    // An account that signs in only through a provider sets its first password without one.
    if (u.password && !accounts.check(u.email, String(req.body?.current || ''))) return reply.code(401).send({ error: 'Your current password is not right.' });
    try {
      accounts.setPassword(u.id, String(req.body?.next || ''));
      // Every other device signs in again with the new password.
      const signedOut = accounts.revokeOthers(u.id, (req as FastifyRequest & { obzSession?: string }).obzSession ?? '');
      return { ok: true, signedOut };
    } catch (e) { return accountError(reply, e); }
  });
  app.delete<{ Params: { id: string } }>('/api/account/sessions/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    return accounts.revoke(u.id, req.params.id) ? { ok: true } : reply.code(404).send({ error: 'No such session' });
  });
  app.post('/api/account/sessions/revoke-others', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    return { ok: true, signedOut: accounts.revokeOthers(u.id, (req as FastifyRequest & { obzSession?: string }).obzSession ?? '') };
  });

  // ---------------------------------------------------------------- the team (team.manage: owners and admins)
  // The permission check runs before these (permissions.ts); on top of it, only owners touch owners or make one.
  const ownerGuard = (actor: User, target: User | null, role?: string | null): string | null => {
    if (actor.role === 'owner') return null;
    if (target?.role === 'owner') return 'Only an owner can change an owner.';
    if (role === 'owner') return 'Only an owner can make someone an owner.';
    return null;
  };
  app.get('/api/team', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const manage = can(u.role, 'team.manage');
    return {
      users: accounts.list(), invites: manage ? accounts.invites() : [], emailReady: mailReady(), canManage: manage, you: u.id, yourRole: u.role,
      projects: projects.list().map((p) => ({ slug: p.slug, name: p.name })),
      roles: ROLES.map((r) => ({ role: r, info: ROLE_INFO[r] })), projectRoles: PROJECT_ROLES.map((r) => ({ role: r, info: ROLE_INFO[r] })),
    };
  });
  app.post<{ Body: { email?: string; role?: string } }>('/api/team/invites', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const role = isRole(req.body?.role) ? req.body.role : 'member';
    const no = ownerGuard(u, null, role); if (no) return reply.code(403).send({ error: no });
    try {
      // Accounts and pending invites count toward Free's limit (a new invite to the same address replaces the old one).
      const to = String(req.body?.email || '').trim().toLowerCase();
      plan.check('accounts', accounts.count() + accounts.invites().filter((i) => i.email.toLowerCase() !== to).length);
      const { token, invite } = accounts.invite(String(req.body?.email || ''), role, u.id);
      const link = linkTo(req, `/invite/${token}`);
      const emailed = await mailLink(invite.email, `${u.name} invited you to Obzerver`, `${u.name} invited you to Obzerver. Create your account with this link (it works once, for 7 days):`, link);
      return { ok: true, invite, link, emailed };
    } catch (e) { if (e instanceof LimitError) return limitFail(reply, e); return accountError(reply, e); }
  });
  app.delete<{ Params: { id: string } }>('/api/team/invites/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const inv = accounts.invites().find((i) => i.id === Number(req.params.id));
    const no = ownerGuard(u, null, inv?.role); if (no) return reply.code(403).send({ error: no });
    return accounts.cancelInvite(Number(req.params.id)) ? { ok: true } : reply.code(404).send({ error: 'No such invite' });
  });
  app.post<{ Params: { id: string } }>('/api/team/:id/reset', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const target = accounts.get(Number(req.params.id));
    const no = ownerGuard(u, target); if (no) return reply.code(403).send({ error: no });
    try {
      const link = linkTo(req, `/reset/${accounts.resetLink(Number(req.params.id), u.id)}`);
      const emailed = target ? await mailLink(target.email, 'Set a new Obzerver password', `${u.name} sent you a link to set a new password for Obzerver (it works once, for 24 hours):`, link) : false;
      return { ok: true, link, emailed };
    } catch (e) { return accountError(reply, e); }
  });
  app.post<{ Params: { id: string }; Body: { disabled?: boolean; role?: string } }>('/api/team/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const id = Number(req.params.id);
    const target = accounts.get(id);
    const role = req.body?.role;
    if (role !== undefined && !isRole(role)) return reply.code(400).send({ error: `Role must be one of ${ROLES.join(', ')}` });
    const no = ownerGuard(u, target, role); if (no) return reply.code(403).send({ error: no });
    if (id === u.id && role && role !== u.role && u.role !== 'owner') return reply.code(403).send({ error: "You can't change your own role." });
    try {
      if (typeof req.body?.disabled === 'boolean') accounts.setDisabled(id, req.body.disabled);
      if (isRole(role)) accounts.setRole(id, role);
      return { ok: true, user: accounts.get(id) };
    } catch (e) { return accountError(reply, e); }
  });
  // A different role in one project (role null: back to their default).
  app.put<{ Params: { id: string }; Body: { project?: string; role?: string | null } }>('/api/team/:id/projects', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const id = Number(req.params.id);
    const project = String(req.body?.project || '');
    if (!projects.has(project)) return reply.code(404).send({ error: `Unknown project "${project}"` });
    const role = req.body?.role ?? null;
    // 0.28.1: setting a role per project is Obzerver Plus; roles set before stay in force (taking them away could only
    // widen access), and anyone can put a project back to the default.
    if (role !== null && !plan.isPlus()) return reply.code(402).send({ error: 'A different role per project is part of Obzerver Plus: Settings → Plus.', plus: 'identity' });
    if (role !== null && !isProjectRole(role)) return reply.code(400).send({ error: `Role must be one of ${PROJECT_ROLES.join(', ')}` });
    const no = ownerGuard(u, accounts.get(id)); if (no) return reply.code(403).send({ error: no });
    if (id === u.id && u.role !== 'owner') return reply.code(403).send({ error: "You can't change your own role." });
    try { accounts.setProjectRole(id, project, role); return { ok: true, user: accounts.get(id) }; } catch (e) { return accountError(reply, e); }
  });
  app.delete<{ Params: { id: string } }>('/api/team/:id', async (req, reply) => {
    const u = needUser(req, reply); if (!u) return;
    const no = ownerGuard(u, accounts.get(Number(req.params.id))); if (no) return reply.code(403).send({ error: no });
    try { accounts.remove(Number(req.params.id)); return { ok: true }; } catch (e) { return accountError(reply, e); }
  });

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
      redaction.noteKey(k.slug, String(k.id), key);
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
      return { ok: true, project: slug, accepted: r.accepted, usage: r.state, ...('duplicate' in r ? { duplicate: true } : {}) };
    });

    // 0.33.4: what is inside an app, from CI: an SBOM for an app and the version being built. For apps whose SDK doesn't
    // say which packages they load. Any content type: `curl --data-binary @sbom.json` sends a form's.
    await scope.register(async (sub) => {
      sub.removeAllContentTypeParsers();
      sub.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));
      sub.post<{ Querystring: Record<string, string | undefined> }>('/v1/sbom', async (req, reply) => {
        const k = (req as IngestReq).ingestKey ?? null;
        const service = String(req.query.service ?? '').trim(), version = String(req.query.version ?? '').trim();
        if (!service || service.length > 200) return reply.code(400).send({ error: 'Say which app this is for: /v1/sbom?service=<its OTEL_SERVICE_NAME>&version=<the version you build>' });
        if (version.length > 100) return reply.code(400).send({ error: 'version is longer than 100 characters' });
        if (!req.body) return reply.code(400).send({ error: 'The body is empty. Send the SBOM file: --data-binary @sbom.json' });
        let sbom: ReturnType<typeof readSbom>;
        try { sbom = readSbom(req.body); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
        // A file with nothing we can check would read as "no vulnerabilities".
        if (!sbom.items.length) return reply.code(400).send({ error: `No Python, Java, .NET, Go or npm packages in this SBOM${sbom.skipped.system ? ` (only ${sbom.skipped.system} of the system's)` : ''}. Scan the image you deploy, or the folder with the lockfile` });
        const slug = k?.slug ?? DEFAULT_PROJECT;
        if (k) markUsed(k);
        const r = await ingestQueue.submit(slug, () => projects.db(slug).tx(() => recordSbom(projects.db(slug), { service, version }, sbom)));
        return { ok: true, project: slug, service, version: version || null, format: sbom.format, packages: sbom.items.length, found: sbom.found, skipped: sbom.skipped, ...(r.note ? { note: r.note } : {}) };
      });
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
    // 0.27.4: a personal token acts as its person, in the project named on the URL (?project=) or their first one.
    let slug: string | null;
    if (token.startsWith(PAT_PREFIX)) {
      const asked = String((req.query as Record<string, unknown>)?.project || req.headers['x-obzerver-project'] || DEFAULT_PROJECT);
      const u = projects.has(asked) ? accounts.byToken(token, asked) : null;
      if (!u) {
        limits.badKey.take(req.ip);
        return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: projects.has(asked) ? 'Unauthorized: this token was revoked, or its account is disabled' : `Unknown project "${asked}"` } });
      }
      if (!can(accounts.roleIn(u, asked), 'data.view')) return reply.code(403).send({ jsonrpc: '2.0', id: null, error: { code: -32003, message: `${u.email} has no access to project "${asked}"` } });
      slug = asked;
    } else slug = projects.byMcpToken(token);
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
  Object.assign(featureCtx, { db, read, w, notFound, currentProjectSlug });
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => {
    const m = Q.meta(db);
    // 0.28.1: Plus's features are shown only while the license is valid (and the package is there at all).
    const plusOn = plan.isPlus();
    const plusIds = FEATURES.filter((f) => f.plus).map((f) => f.id);
    const uses = Object.fromEntries(Object.entries(m.uses).map(([k, v]) => [k, v && (plusOn || !plusIds.includes(k))]));
    return { ...m, uses, defaultMode: config.dashboardMode, usage: usage.summary(), aiBlocked: aiMeter.overBudget()?.error ?? null, plus: { tier: plusOn ? 'plus' : 'free', features: plusOn ? plusIds : [] } };
  });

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
  app.get<WQ>('/api/simple/ai', async (req) => await read('simple', 'simpleAi', w(req.query)));
  app.get<WQ>('/api/llm/month', async (req) => await read('simple', 'aiMonth', w(req.query)));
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
    // 0.26.4: Fix with AI on a leak (when its line is known and the data carries nothing addressed to an AI).
    return g ? { ...g, findings: secretFindings(db, g.fingerprint), fixPrompt: leakFixPrompt(g, originOf(req, config.publicUrl) ?? ''), fixBlocked: leakFixBlocked(g) } : reply.code(404).send({ error: 'not found' });
  });
  app.post<{ Params: { fp: string }; Body: { status?: string } }>('/api/secrets/:fp', async (req, reply) => {
    const status = req.body?.status;
    if (status !== 'open' && status !== 'resolved' && status !== 'ignored') return reply.code(400).send({ error: 'status must be open, resolved or ignored' });
    const r = db.run('UPDATE secret_groups SET status = ?, resolved_at = ? WHERE fingerprint = ?', status, status === 'open' ? null : Date.now(), req.params.fp);
    return r.changes ? { ok: true } : reply.code(404).send({ error: 'not found' });
  });
  // 0.33.1: attacks seen in the apps' traffic.
  app.get<WQ>('/api/attacks', async (req) => {
    const ww = w(req.query);
    const f = { from: ww.from, to: ww.to, service: ww.service, env: ww.env ?? null };
    return { attacks: attacks(db, { ...f, kind: req.query.kind || null, status: req.query.status || null }), summary: attackSummary(db, f), unseen: unseenSignIns(db, f) };
  });
  app.get<IdParam>('/api/attacks/:id', async (req, reply) => attack(db, Number(req.params.id)) ?? notFound(reply));
  app.post<{ Params: { id: string }; Body: { status?: string } }>('/api/attacks/:id', async (req, reply) => {
    const status = req.body?.status;
    if (status !== 'open' && status !== 'resolved' && status !== 'ignored') return reply.code(400).send({ error: 'status must be open, resolved or ignored' });
    return setAttackStatus(db, Number(req.params.id), status) ? { ok: true } : notFound(reply);
  });
  // 0.33.2: known vulnerabilities in the packages the apps load, one row per package to upgrade.
  const vulns = config.vulnerabilities;
  const projectDb = () => projects.db(currentProjectSlug());
  const checkVulns = async (force = false) => {
    const r = await checkVulnerabilities(db, vulns, { force, key: projectDb() });
    if (r.event) await alerts.onVulnerability(r.event);
    return r;
  };
  app.get<WQ>('/api/vulnerabilities', async (req) => { const ww = w(req.query); return vulnerabilitiesView(db, vulns, { service: ww.service, env: ww.env ?? null, status: req.query.status || null }, projectDb(), originOf(req, config.publicUrl) ?? ''); });
  app.put<{ Body: { on?: boolean; exclude?: string[] } }>('/api/vulnerabilities/settings', async (req, reply) => {
    if (vulns.mode !== 'ask' && typeof req.body?.on === 'boolean') return reply.code(400).send({ error: `OBZERVER_VULNERABILITIES=${vulns.mode} on the server decides this` });
    const s = saveVulnSettings(db, vulns, req.body ?? {});
    // The page shows the first answer as soon as it is in.
    if (s.on && req.body?.on) await checkVulns(true);
    return vulnerabilitiesView(db, vulns, {}, projectDb(), originOf(req, config.publicUrl) ?? '');
  });
  // Simple mode's page about all three: attacks, leaks and packages.
  app.get<WQ>('/api/simple/security', async (req) => simpleSecurity(db, vulns, w(req.query), originOf(req, config.publicUrl) ?? '', projectDb()));
  app.post('/api/vulnerabilities/check', async (req) => { await checkVulns(true); return vulnerabilitiesView(db, vulns, {}, projectDb(), originOf(req, config.publicUrl) ?? ''); });
  app.post<{ Body: { name?: string; advisories?: string[]; status?: string } }>('/api/vulnerabilities/status', async (req, reply) => {
    const { name, advisories, status } = req.body ?? {};
    if (status !== 'open' && status !== 'ignored') return reply.code(400).send({ error: 'status must be open or ignored' });
    return setVulnStatus(db, vulns, String(name ?? ''), Array.isArray(advisories) ? advisories.map(String) : null, status) ? { ok: true } : notFound(reply);
  });
  app.post<{ Body: { name?: string } }>('/api/vulnerabilities/issue', async (req, reply) => {
    const p = vulnerablePackages(db).find((x) => x.id === req.body?.name);
    if (!p) return notFound(reply);
    if (p.issueId) return { id: p.issueId };
    const open = p.findings.filter((x) => x.status === 'open');
    return { id: alerts.vulnerabilityIssue(p, open.length ? open : p.findings, 'Opened from Security → Vulnerabilities') };
  });
  app.get<WQ>('/api/overview', async (req) => await read('queries', 'overview', w(req.query)));
  app.get<WQ>('/api/operations', async (req) => await read('queries', 'operationsBy', w(req.query), req.query.kind || 'http', req.query.protocol));
  app.get<WQ>('/api/operations/series', async (req) => await read('queries', 'protocolSeries', w(req.query), req.query.protocol || 'http'));
  app.get<WQ>('/api/operation', async (req, reply) => {
    const { name, kind, service, sort, filter, limit, offset, pathsLimit } = req.query;
    if (!name) return reply.code(400).send({ error: 'name required' });
    return read('queries', 'operation', w(req.query), { name, kind: kind || 'http', service, sort, filter, limit, offset, pathsLimit });
  });
  app.get<WQ>('/api/history', async (req) => {
    const { kind, service, name, days } = req.query;
    return history(db, { kind: (kind as HistoryKind) || 'http', service: service || null, name: name || null, days: Math.min(Number(days) || 30, historyCfg().days) });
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
  app.get<WQ>('/api/traces', async (req) => await read('queries', 'traces', w(req.query), { q: req.query.q, tokens: req.query.q ? redaction.searchTokens(currentProjectSlug(), String(req.query.q)) : null, failed: req.query.failed, minDuration: req.query.minDuration, kind: req.query.kind, limit: req.query.limit }));
  app.get<{ Params: { traceId: string } }>('/api/traces/:traceId', async (req, reply) => await read('queries', 'traceById', req.params.traceId) ?? notFound(reply));
  app.get<WQ>('/api/errors', async (req) => await read('queries', 'errorGroups', w(req.query), { handled: req.query.handled ?? '0', status: req.query.status, codes: req.query.codes, q: req.query.q }));
  // Anomalies found without rules: open ones, and closed ones that overlap the window.
  app.get<WQ>('/api/anomalies', async (req) => await read('anomalies', 'anomalies', w(req.query), {
    state: req.query.state, target: req.query.target, service: req.query.service, name: req.query.name,
  }));
  app.get<WQ>('/api/anomalies/groups', async (req) => await read('correlate', 'anomalyGroups', w(req.query), { state: req.query.state }));
  // Investigation: evidence for an anomaly group, what stands out, and whether a release fixed an error.
  app.get<{ Params: { id: string } }>('/api/anomalies/groups/:id/evidence', async (req, reply) => await read('investigate', 'evidence', Number(req.params.id)) ?? notFound(reply));
  // 0.26.0: the incident investigation of an anomaly group: six checks, hypotheses, the suspect, and the Markdown an
  // AI agent continues from ("Copy investigation for AI").
  app.get<{ Params: { id: string } }>('/api/anomalies/groups/:id/investigation', async (req, reply) => {
    const inv = await read<INV.Investigation | null>('investigation', 'investigation', Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'No such anomaly group' });
    const base = originOf(req, config.publicUrl) ?? '';
    // 0.26.1: fixPrompt (when the suspect is specific enough) is what Fix with AI copies or opens in Cursor.
    const look = savedLook(inv.groupId);
    const md = INV.investigationMarkdown(inv, base) + (look ? lookMarkdown(look) : '');
    return { ...inv, markdown: md, fixPrompt: INV.fixPrompt(inv, base), fixBlocked: INV.fixBlocked(inv),
      keepLooking: { connected: !!aiConfig(root)?.model, auto: plan.isPlus() && getSetting(root, 'ai_keep_looking_auto') === '1', offered: !inv.deeper.conclusion && inv.state !== 'explained', blocked: inv.injection.length ? 'The data holds text addressed to an AI, so AI stays out of this one.' : null, result: look } };
  });
  // 0.31.5: "Let AI keep looking". One run per click (or on its own when the setting is on), saved with the group.
  const lookTable = () => db.exec('CREATE TABLE IF NOT EXISTS ai_looks (group_id INTEGER PRIMARY KEY, computed INTEGER NOT NULL, result TEXT NOT NULL)');
  const savedLook = (id: number): KeepLooking | null => {
    try { lookTable(); const r = db.get<{ result: string }>('SELECT result FROM ai_looks WHERE group_id = ?', id); return r ? JSON.parse(r.result) as KeepLooking : null; } catch { return null; }
  };
  const lookMarkdown = (l: KeepLooking) => ['', '', '## AI kept looking', '', `Checks chosen by ${l.model}; every answer comes from the data.`, '',
    ...l.steps.map((x) => `- [${x.id}] **${x.question}** ${x.answer} (${x.state})`),
    ...(l.conclusion ? ['', `**Likely (checked against the data):** ${l.conclusion.text} (${l.conclusion.cites.join(', ')})`] : ['', 'No cause found.'])].join('\n');
  app.post<{ Params: { id: string } }>('/api/anomalies/groups/:id/investigation/keep-looking', async (req, reply) => {
    const cfg = aiConfig(root);
    if (!cfg?.model) return reply.code(400).send({ error: 'Connect AI first: Integrations → Ask Obzeri.' });
    const inv = await read<INV.Investigation | null>('investigation', 'investigation', Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'No such anomaly group' });
    if (inv.injection.length) return reply.code(409).send({ error: 'The data holds text addressed to an AI, so AI stays out of this one.' });
    if (inv.deeper.conclusion || inv.state === 'explained') return reply.code(409).send({ error: 'The rules already found a cause.' });
    const session = cookieToken(req.headers.cookie);
    const asker = userOf(req);
    const block = aiMeter.check(asker ? `u:${asker.id}` : session ? `s:${crypto.createHash('sha256').update(session).digest('hex').slice(0, 24)}` : `ip:${req.ip}`, Date.now(), asker?.id ?? null);
    if (block) { if (block.retryAfter) reply.header('retry-after', String(block.retryAfter)); return reply.code(block.status).send({ error: block.error, limit: block.kind }); }
    if (aiMeter.overBudget()) return reply.code(429).send({ error: 'This month\'s AI budget is used up.' });
    const project = currentProjectSlug();
    const ac = new AbortController();
    reply.raw.on('close', () => { if (!reply.raw.writableEnded) ac.abort(); });
    const look = await keepLooking(db, cfg, inv, { signal: ac.signal, onTokens: (t, first) => aiMeter.record(project, cfg.model, t, first, Date.now(), asker?.id ?? null) });
    if (look.stopped !== 'error') { lookTable(); db.run('INSERT OR REPLACE INTO ai_looks(group_id, computed, result) VALUES(?, ?, ?)', inv.groupId, look.computed, JSON.stringify(look)); }
    return look;
  });
  // Running it on its own is part of Obzerver Plus; the button stays Free.
  app.put<{ Body: { auto?: boolean } }>('/api/settings/ai/keep-looking', async (req, reply) => {
    if (req.body?.auto && !plan.isPlus()) return reply.code(402).send({ error: 'Running Let AI keep looking on its own is part of Obzerver Plus: Settings → Plus. The button stays free.', plus: 'keep-looking' });
    setSetting(root, 'ai_keep_looking_auto', req.body?.auto ? '1' : '0'); return { auto: !!req.body?.auto };
  });
  app.get<{ Params: { fp: string } }>('/api/errors/:fp/investigation', async (req) => ({ group: await read('investigation', 'groupForError', req.params.fp) }));
  app.get<{ Params: { id: string } }>('/api/anomalies/:id/standsout', async (req, reply) => await read('investigate', 'anomalyStandsOutById', Number(req.params.id)) ?? notFound(reply));
  app.get<WQ & { Params: { fp: string } }>('/api/errors/:fp/standsout', async (req, reply) => await read('investigate', 'errorStandsOut', w(req.query), req.params.fp) ?? notFound(reply));
  app.get<{ Params: { fp: string } }>('/api/errors/:fp/fixes', async (req) => await read('investigate', 'releaseFixes', req.params.fp));
  app.get<WQ>('/api/errors/fixes', async (req) => await read('investigate', 'latestFixes', w(req.query)));
  // 0.30.0: forecasts. Forming ones and what ended in the last 7 days (Obzerver Plus: the accuracy record and 90 days).
  app.get<WQ>('/api/forecasts', async (req) => await read('forecasts', 'forecasts', { service: req.query.service || null }));
  // 0.31.4: investigate a forecast before it happens: questions by rules in code, and Fix with AI when it points at code.
  app.get<{ Params: { id: string } }>('/api/forecasts/:id/investigation', async (req, reply) => {
    const inv = await read<FI.ForecastInvestigation | null>('forecastInvestigation', 'investigateForecast', Number(req.params.id));
    if (!inv) return reply.code(404).send({ error: 'No such forecast' });
    const base = originOf(req, config.publicUrl) ?? '';
    return { ...inv, markdown: FI.forecastInvestigationMarkdown(inv), fixPrompt: FI.forecastFixPrompt(inv, base) };
  });
  app.post<{ Params: { id: string } }>('/api/forecasts/:id/dismiss', async (req, reply) => {
    const f = F.dismiss(db, Number(req.params.id), userOf(req)?.name ?? null);
    if (!f) return notFound(reply);
    await alerts.onForecast({ kind: 'ended', forecast: f });
    return F.view(f);
  });
  app.post('/api/forecasts/run', async () => {
    const changed = F.runForecasts(db);
    for (const t of changed) await alerts.onForecast(t);
    return { ok: true, changed: changed.length };
  });
  app.post('/api/anomalies/detect', async () => {
    const changed = await read<ReturnType<typeof detectAnomalies>>('anomalies', 'detect');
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
  // 0.25.4: the project's redaction rules (Settings → Data and privacy → Redaction), and what was taken out before storage (Usage).
  app.get('/api/redaction', async () => ({ rules: projectRules(db), summary: redactionSummary(db, new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)) }));
  app.put('/api/redaction', async (req, reply) => {
    // 0.28.1: field names and patterns of the project's own are Obzerver Plus. Rules saved before keep applying (taking
    // them away would store what they mask), and anyone may remove one or switch personal data on or off.
    if (!plan.isPlus() && addsRules(projectRules(db), req.body)) return reply.code(402).send({ error: 'Your own field names and patterns are part of Obzerver Plus: Settings → Plus. The built-in rules always apply.', plus: 'redaction' });
    const r = saveProjectRules(db, req.body);
    if ('error' in r) return reply.code(400).send(r);
    return { rules: r };
  });
  app.get<WQ>('/api/logs', async (req) => await read('queries', 'logs', w(req.query), { level: req.query.level, q: req.query.q, tokens: req.query.q ? redaction.searchTokens(currentProjectSlug(), String(req.query.q)) : null, traceId: req.query.traceId, before: req.query.before, limit: req.query.limit }));
  app.get<WQ>('/api/functions', async (req) => await read('queries', 'functions', w(req.query)));
  app.get<WQ>('/api/queries', async (req) => await read('queries', 'queries', w(req.query)));
  app.get<WQ>('/api/pools', async (req) => await read('queries', 'pools', w(req.query)));
  // 0.21.4: database servers and their versions, as the apps report them.
  app.get<WQ>('/api/databases', async (req) => { const x = w(req.query); return await read('dbservers', 'databases', { from: x.from, to: x.to, service: x.service }); });

  // ---------------------------------------------------------------- features (0.24.0): SQL Server, LLM calls
  for (const f of FEATURES) {
    if (!f.plus) { f.routes?.(featureCtx); continue; }
    // A Plus feature's routes answer 402 without a valid license.
    for (const [name, m] of Object.entries(f.workerModules ?? {})) extModules.set(name, { path: m.path, load: m.load });
    void app.register(async (scope) => {
      scope.addHook('preHandler', async (_req, reply) => { if (!plan.isPlus()) return reply.code(402).send({ error: `${f.title} is part of Obzerver Plus: Settings → Plus.`, plus: f.id }); });
      f.routes?.(Object.assign(Object.create(featureCtx), { app: scope }) as FeatureContext);
    });
  }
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
    const vals = [String(b.name || RULE_TYPES[b.type].label), b.type, JSON.stringify(b.params || {}), sealChannels(b.channels || [{ type: 'inapp' }], 'alert_rules', db), b.enabled === false ? 0 : 1, b.create_issue ? 1 : 0];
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
        const ticket = await createTicket(db, id, b.tracker, config.publicUrl, plusTrackers());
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
    // 0.28.1: Plus closes the linked ticket.
    if (resolving) for (const f of FEATURES) if (live(f)) await f.issueResolved?.(featureCtx, db, r.id);
    return { ok: true };
  });
  // Ticket in GitHub or Linear: create and link, or pull its state now.
  app.post<IdParam & { Body: { provider?: Provider } }>('/api/issues/:id/ticket', async (req, reply) => {
    const provider = req.body?.provider;
    if (!provider || !PROVIDERS.includes(provider)) return reply.code(400).send({ error: `provider must be one of ${PROVIDERS.join(', ')}` });
    try { return await createTicket(db, Number(req.params.id), provider, config.publicUrl, plusTrackers()); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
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
    if (err) return reply.code(400).send({ error: err });
    try { plan.check('slosPerProject', db.get<{ n: number }>('SELECT COUNT(*) n FROM slos')!.n); } catch (e) { return limitFail(reply, e); }
    return { id: saveSlo(db, req.body) };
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
    if (err) return reply.code(400).send({ error: err });
    try { plan.check('statusPagesPerProject', db.get<{ n: number }>('SELECT COUNT(*) n FROM status_pages')!.n); } catch (e) { return limitFail(reply, e); }
    return { id: savePage(db, req.body) };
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
    return reply.type('text/html; charset=utf-8').send(renderStatusHtml(v, plan.limits().statusBranding));
  });

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async (req) => {
    const origin = originOf(req, config.publicUrl);
    return {
      endpoint: origin,
      keys: listKeys(db),
      mcp: { url: origin ? `${origin}/mcp` : null, tokenPrefix: getSetting(db, 'mcp_token_prefix'), tools: mcpToolNames() },
      ingestRate: config.ingestRate,
      retentionDays: usage.retentionDays(config.retentionDays),
      history: historyInfo(db, historyCfg()),
      email: (() => { const m = mailConfig(root); return { configured: !!m.url, source: m.source, smtp: maskSmtpUrl(m.url), from: m.from }; })(),
      passwordProtected: authOn(),
      accounts: accounts.count(),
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
  app.get('/api/settings/trackers', async () => publicTrackerSettings(db, plusTrackers()));
  app.put<{ Body: TrackerSettingsInput }>('/api/settings/trackers', async (req, reply) => {
    const b = req.body || {};
    const src = trackerSettings(db, plusTrackers()).source;
    for (const p of PROVIDERS) if (b[p] !== undefined && src[p] === 'env') return reply.code(409).send({ error: `${PROVIDER_LABEL[p]} is configured with environment variables; change it there` });
    try { saveTrackerSettings(db, b, plusTrackers()); return publicTrackerSettings(db, plusTrackers()); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.post<{ Params: { provider: Provider }; Body: TrackerSettingsInput }>('/api/settings/trackers/:provider/test', async (req, reply) => {
    if (!PROVIDERS.includes(req.params.provider)) return reply.code(404).send({ error: 'unknown tracker' });
    try { return await testTracker(db, req.params.provider, req.body || {}, plusTrackers()); }
    catch (e) { return reply.code(e instanceof TrackerError ? e.status : 500).send({ error: (e as Error).message }); }
  });

  // ---------------------------------------------------------------- Ask Obzeri (server-wide model settings)
  app.get('/api/settings/ai', async () => ({ ...publicAiConfig(root), keepLookingAuto: plan.isPlus() && getSetting(root, 'ai_keep_looking_auto') === '1' }));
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
    const session = cookieToken(req.headers.cookie);
    const asker = userOf(req);
    const block = aiMeter.check(asker ? `u:${asker.id}` : session ? `s:${crypto.createHash('sha256').update(session).digest('hex').slice(0, 24)}` : `ip:${req.ip}`, Date.now(), asker?.id ?? null);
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
        limits, onTokens: (t, first) => aiMeter.record(project, cfg.model, t, first, Date.now(), asker?.id ?? null), overBudget: () => !!aiMeter.overBudget() });
    } catch (e) {
      if (!ac.signal.aborted) send({ type: 'error', message: (e as Error).message });
    }
    send({ type: 'done' });
    reply.raw.end();
  });

  const personName = (id: number) => accounts.get(id)?.name ?? null;
  app.get('/api/ai/usage', async () => aiMeter.report(Date.now(), personName));
  app.put<{ Body: Partial<AiLimits> }>('/api/ai/usage', async (req, reply) => {
    try { aiMeter.save(req.body || {}); return aiMeter.report(Date.now(), personName); }
    catch (e) { return reply.code(e instanceof AiPlusError ? 402 : 400).send({ error: (e as Error).message }); }
  });

  app.post('/api/settings/mcp-token', async () => ({ token: newMcpToken(db), prefix: getSetting(db, 'mcp_token_prefix') }));

  // ---------------------------------------------------------------- dashboard
  if (fs.existsSync(path.join(config.publicDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.publicDir,
      wildcard: true,
      setHeaders: (res, file) => { res.header('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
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
  app.addHook('onClose', async () => { for (const t of timers) clearInterval(t); for (const f of FEATURES) await f.stop?.(featureCtx); projects.close(); });
  /** Retention for the current project: the plan's window, and on plans past 7 days, span trees of fast successes go at 7. */
  const runRetention = async () => {
    await read('history', 'historyTick', historyCfg());
    const days = usage.retentionDays(config.retentionDays);
    await read('maintenance', 'retention', days);
    prunePackages(db);
    if (days > SPAN_TREE_DAYS && usage.plan().retentionDays != null) await read('maintenance', 'pruneSpanTrees');
  };
  // Background passes run once per project, each against its own database.
  const perProject = (label: string, fn: () => unknown) => () => projects.each(fn, (slug, e) => log(`${label} [${slug}]: ${e.message}`));

  return {
    app, db: root, config, alerts, ingest, redaction, accounts, projects, usage, aiMeter, ingestQueue, features: FEATURES, generatedPassword, passwordSource, runRetention: () => projects.each(runRetention, () => {}),
    async listen() {
      await app.listen({ port: config.port, host: config.host });
      every(config.alertIntervalMs, perProject('alerts', () => alerts.evaluate()), 'alerts');
      // 0.32.9: anomaly detection (reading an hour of every operation) in the read worker, so it can't hold up ingest.
      every(config.anomalyIntervalMs, perProject('anomalies', async () => { for (const t of await read<ReturnType<typeof detectAnomalies>>('anomalies', 'detect')) await alerts.onAnomaly(t); }), 'anomalies');
      every(config.forecastIntervalMs, perProject('forecasts', async () => { for (const t of F.runForecasts(db)) await alerts.onForecast(t); }), 'forecasts');
      every(60000, perProject('verify', async () => {
        const changes = runVerification(db);
        // 0.28.1: Plus reports the result on the linked ticket.
        if (changes.length) for (const f of FEATURES) if (live(f)) await f.verified?.(featureCtx, db, changes);
      }), 'verify');
      every(60000, perProject('vulnerabilities', () => checkVulns()), 'vulnerabilities');
      every(60000, perProject('status', () => runAutoIncidents(db, Date.now(), log)), 'status');
      // Roll-ups first, so raw data is summarised before retention removes it.
      every(5 * 60000, perProject('history', () => read('history', 'historyTick', historyCfg())), 'history');
      every(3600e3, perProject('retention', () => runRetention()), 'retention');
      for (const f of FEATURES) f.start?.(featureCtx);
      // Features' background work (0.24.1: LLM bills), per project; Plus's only while the license is valid.
      for (const f of FEATURES) for (const b of f.background ?? []) {
        const run = () => (live(f) ? projects.each(() => b.run(featureCtx, currentProjectSlug()), (slug, e) => log(`${b.label} [${slug}]: ${e.message}`)) : undefined);
        every(typeof b.everyMs === 'function' ? b.everyMs(featureCtx) : b.everyMs, run, b.label);
        if (b.firstAfterMs != null) { const t = setTimeout(() => { void Promise.resolve().then(run).catch(() => {}); }, b.firstAfterMs); t.unref(); timers.push(t); }
      }
      // On first start after an upgrade, roll up the raw days already stored in one go.
      const first = setTimeout(perProject('history', () => read('history', 'historyTick', historyCfg(), Date.now(), Math.ceil(config.retentionDays * 24) + 2)), 1500);
      first.unref();
      timers.push(first);
      return app;
    },
  };
}
