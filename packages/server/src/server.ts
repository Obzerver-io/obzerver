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
import { Db, getSetting, setSetting, randomKey, retention, type Row } from './db.js';
import { Projects, ProjectError, DEFAULT_PROJECT, currentProjectSlug } from './projects.js';
import { aiConfig, publicAiConfig, saveAiConfig, configFromInput, testAi, ask, AiError, type AiInput, type AiEvent, type ChatTurn } from './ai.js';
import { createIngest, type Ingest } from './ingest.js';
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

const here = path.dirname(fileURLToPath(import.meta.url));

export interface ServerOptions {
  port?: number | string;
  host?: string;
  dbFile?: string;
  password?: string;
  openIngest?: boolean;
  retentionDays?: number | string;
  /** How long long-term roll-ups are kept, in days. Default 400 (OBZERVER_HISTORY_DAYS). */
  historyDays?: number | string;
  /** How long hourly roll-ups are kept before they are merged into days. Default 90 (OBZERVER_HISTORY_HOURLY_DAYS). */
  historyHourlyDays?: number | string;
  publicUrl?: string | null;
  defaultKey?: string | null;
  alertIntervalMs?: number;
  /** How often linked GitHub/Linear tickets are polled. Default 120000 (OBZERVER_TICKET_SYNC_SECONDS). */
  ticketSyncMs?: number;
  logger?: boolean;
  publicDir?: string;
  /** Which dashboard mode new visitors start in: simple (default) or advanced. OBZERVER_DASHBOARD_MODE. */
  dashboardMode?: 'simple' | 'advanced' | string;
}

export interface ServerConfig {
  port: number; host: string; dbFile: string; password: string; openIngest: boolean; retentionDays: number; historyDays: number; historyHourlyDays: number;
  publicUrl: string | null; defaultKey: string | null; alertIntervalMs: number; ticketSyncMs: number; logger: boolean; publicDir: string;
  dashboardMode: 'simple' | 'advanced';
}

export interface ObzerverServer {
  app: FastifyInstance;
  db: Db;
  config: ServerConfig;
  alerts: Alerts;
  /** Ingest into the default project. */
  ingest: Ingest;
  projects: Projects;
  listen(): Promise<FastifyInstance>;
}

type WQ = { Querystring: Q.WindowQuery & Record<string, string | undefined> };
type IdParam = { Params: { id: string } };

interface RuleBody { name?: string; type?: string; params?: RuleParams; channels?: Channel[]; enabled?: boolean; create_issue?: boolean }
interface IssueBody { title?: string; severity?: string; owner?: string; due?: number | null; description?: string; sourceType?: string; sourceRef?: string; service?: string; tracker?: Provider }
interface IssuePatch { title?: string; status?: string; severity?: string; owner?: string; due?: number | null; description?: string; fixVersion?: string; comment?: string }

const badRequest = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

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
    ticketSyncMs: positive(Number(opts.ticketSyncMs ?? (Number(env.OBZERVER_TICKET_SYNC_SECONDS) * 1000)), 120000),
    logger: opts.logger ?? false,
    publicDir: opts.publicDir ?? path.resolve(here, '../public'),
    dashboardMode: (opts.dashboardMode ?? env.OBZERVER_DASHBOARD_MODE) === 'advanced' ? 'advanced' : 'simple',
  };

  config.historyHourlyDays = Math.min(config.historyHourlyDays, config.historyDays);
  const historyCfg = { hourlyDays: config.historyHourlyDays, days: config.historyDays };

  // One SQLite file per project; `db` resolves to the current request's project (see projects.ts).
  const projects = new Projects(config.dbFile, { defaultKey: config.defaultKey });
  const root = projects.root;
  const db = projects.scoped();
  const log = (m: string) => process.stdout.write(`[obzerver] ${m}\n`);
  // Issues opened by alerts also get a ticket when auto-create is on.
  const autoTicket = (issueId: number) => {
    const provider = trackerSettings(db).autoCreate;
    if (provider) createTicket(db, issueId, provider, config.publicUrl).catch((e: Error) => log(`auto ticket #${issueId}: ${e.message}`));
  };
  const alerts = createAlerts(db, { publicUrl: config.publicUrl, log, onIssueOpened: autoTicket, mailDb: root });
  // Ingest prepares statements against one database, so there is one per project.
  const ingests = new Map<string, Ingest>();
  const ingestFor = (slug: string): Ingest => {
    let i = ingests.get(slug);
    if (!i) { i = createIngest(projects.db(slug), { onNewErrorGroup: (g) => { void alerts.onNewErrorGroup(g); }, onSecret: (e) => { void alerts.onSecretLeak(e); } }); ingests.set(slug, i); }
    return i;
  };
  const ingest: Ingest = (payload) => projects.run(DEFAULT_PROJECT, () => ingestFor(DEFAULT_PROJECT)(payload));
  const mcp = mcpHandler(db);
  const secret = getSetting(root, 'session_secret') ?? crypto.randomBytes(32).toString('hex');

  const app = Fastify({ logger: config.logger, bodyLimit: 25 * 1024 * 1024, trustProxy: true });

  // ---------------------------------------------------------------- auth
  const sign = (exp: number | string): string => `${exp}.${crypto.createHmac('sha256', secret).update(String(exp)).digest('hex')}`;
  const validSession = (cookie: string | undefined): boolean => {
    const m = cookie ? /(?:^|;\s*)obz_session=([^;]+)/.exec(cookie) : null;
    if (!m) return false;
    const [exp] = m[1].split('.');
    const expected = sign(exp);
    return Number(exp) > Date.now() && m[1].length === expected.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
  };

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth') || req.url.startsWith('/api/public/') || req.url.startsWith('/api/integrations/') || !config.password) return;
    if (!validSession(req.headers.cookie)) await reply.code(401).send({ error: 'unauthorized' });
  });

  // Liveness/readiness for Docker, Kubernetes and load balancers. Never needs the dashboard password.
  const started = Date.now();
  app.get('/healthz', async (_req, reply) => {
    try {
      db.get('SELECT 1');
      return { ok: true, version: VERSION, uptime: Math.round((Date.now() - started) / 1000) };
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
    const slug = String((Array.isArray(h) ? h[0] : h) || q || DEFAULT_PROJECT);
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
      const key = projects.db(p.slug).get<{ key: string }>('SELECT key FROM keys WHERE revoked = 0 ORDER BY id LIMIT 1')!.key;
      return { ...p, ingestKey: key };
    } catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.patch<{ Params: { slug: string }; Body: { name?: string } }>('/api/projects/:slug', async (req, reply) => {
    try { return projects.rename(req.params.slug, String(req.body?.name || '')); }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });
  app.delete<{ Params: { slug: string } }>('/api/projects/:slug', async (req, reply) => {
    try { projects.remove(req.params.slug); ingests.delete(req.params.slug); return { ok: true }; }
    catch (e) { return reply.code(e instanceof ProjectError ? e.status : 500).send({ error: (e as Error).message }); }
  });

  app.get('/api/auth', async (req) => ({ required: !!config.password, ok: !config.password || validSession(req.headers.cookie) }));
  app.post<{ Body: { password?: string } }>('/api/auth/login', async (req, reply) => {
    const a = Buffer.from(String(req.body?.password || ''));
    const b = Buffer.from(config.password);
    if (!config.password || (a.length === b.length && crypto.timingSafeEqual(a, b))) {
      reply.header('set-cookie', `obz_session=${sign(Date.now() + 30 * 86400e3)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}`);
      return { ok: true };
    }
    return reply.code(401).send({ ok: false });
  });
  app.post('/api/auth/logout', async (_req, reply) => { reply.header('set-cookie', 'obz_session=; Path=/; Max-Age=0'); return { ok: true }; });

  // ---------------------------------------------------------------- ingest
  // Last-used stamps are written at most once a minute per key.
  const lastUsed = new Map<string, number>();
  await app.register(async (scope) => {
    scope.addHook('preParsing', async (req, _reply, payload) => {
      if (req.headers['content-encoding'] !== 'gzip') return payload;
      delete req.headers['content-length'];
      return payload.pipe(zlib.createGunzip());
    });
    scope.post<{ Body: IngestPayload }>('/v1/ingest', async (req, reply) => {
      const header = req.headers['x-obzerver-key'];
      const key = (Array.isArray(header) ? header[0] : header) || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const slug = projects.byIngestKey(key) ?? (config.openIngest ? DEFAULT_PROJECT : null);
      if (!slug) return reply.code(401).send({ error: 'invalid app key' });
      if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected JSON body' });
      const body = req.body;
      return projects.run(slug, () => {
        const now = Date.now();
        if (key && (lastUsed.get(key) ?? 0) < now - 60000) { lastUsed.set(key, now); db.run('UPDATE keys SET last_used = ? WHERE key = ?', now, key); }
        return { ok: true, project: slug, accepted: ingestFor(slug)(body) };
      });
    });
  });

  // ---------------------------------------------------------------- MCP
  app.post('/mcp', async (req, reply) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    // The token decides the project: an agent only ever sees the project its token belongs to.
    const slug = projects.byMcpToken(token);
    if (!slug) return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: pass the MCP token as a Bearer token' } });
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
  app.get('/api/meta', async () => ({ ...Q.meta(db), defaultMode: config.dashboardMode }));
  // Simple mode: health, what broke, what changed and what to do, in plain words.
  app.get<WQ>('/api/simple', async (req) => simpleHome(db, w(req.query)));
  app.get<WQ>('/api/simple/releases', async (req) => simpleReleases(db, w(req.query)));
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
  app.get<WQ>('/api/overview', async (req) => Q.overview(db, w(req.query)));
  app.get<WQ>('/api/operations', async (req) => Q.operations(db, w(req.query), req.query.kind || 'http'));
  app.get<WQ>('/api/operation', async (req, reply) => {
    const { name, kind, service, sort, filter, limit, offset } = req.query;
    if (!name) return reply.code(400).send({ error: 'name required' });
    return Q.operation(db, w(req.query), { name, kind: kind || 'http', service, sort, filter, limit, offset });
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
  app.get<IdParam>('/api/executions/:id', async (req, reply) => Q.execution(db, req.params.id) ?? notFound(reply));
  app.get<IdParam>('/api/executions/:id/prompt', async (req, reply) => {
    const prompt = Q.agentPrompt(db, req.params.id);
    return prompt ? { prompt } : notFound(reply);
  });
  app.get<WQ>('/api/traces', async (req) => Q.traces(db, w(req.query), { q: req.query.q, failed: req.query.failed, minDuration: req.query.minDuration, kind: req.query.kind, limit: req.query.limit }));
  app.get<{ Params: { traceId: string } }>('/api/traces/:traceId', async (req, reply) => Q.traceById(db, req.params.traceId) ?? notFound(reply));
  app.get<WQ>('/api/errors', async (req) => Q.errorGroups(db, w(req.query), { handled: req.query.handled ?? '0', status: req.query.status }));
  app.get<WQ & { Params: { fp: string } }>('/api/errors/:fp', async (req, reply) => Q.errorGroup(db, w(req.query), req.params.fp) ?? notFound(reply));
  app.patch<{ Params: { fp: string }; Body: { status?: string } }>('/api/errors/:fp', async (req) => {
    const status = ['open', 'resolved', 'ignored'].includes(req.body?.status ?? '') ? req.body.status! : 'open';
    db.run('UPDATE error_groups SET status = ?, resolved_at = ? WHERE fingerprint = ?', status, status === 'resolved' ? Date.now() : null, req.params.fp);
    return { ok: true };
  });
  app.get<WQ>('/api/logs', async (req) => Q.logs(db, w(req.query), { level: req.query.level, q: req.query.q, traceId: req.query.traceId, before: req.query.before, limit: req.query.limit }));
  app.get<WQ>('/api/functions', async (req) => Q.functions(db, w(req.query)));
  app.get<WQ>('/api/queries', async (req) => Q.queries(db, w(req.query)));
  app.get<WQ>('/api/outbound', async (req) => Q.outbound(db, w(req.query)));
  app.get<WQ>('/api/users', async (req) => Q.users(db, w(req.query), { groupBy: req.query.groupBy }));
  app.get<WQ & IdParam>('/api/users/:id', async (req) => Q.user(db, w(req.query), req.params.id));
  app.get<WQ>('/api/runtime', async (req) => Q.runtime(db, w(req.query)));
  app.get<WQ>('/api/runtime/view', async (req, reply) => req.query.service ? Q.runtimeView(db, w(req.query), { service: req.query.service, instance: req.query.instance || null }) : reply.code(400).send({ error: 'service required' }));
  app.get<WQ>('/api/runtime/spike', async (req) => Q.runtimeSpike(db, { service: req.query.service || '', instance: req.query.instance, ts: Number(req.query.ts), windowMs: Number(req.query.windowMs) || 60000 }));
  app.get<WQ>('/api/metrics', async (req) => Q.metricsList(db, w(req.query)));
  app.get<WQ & { Params: { name: string } }>('/api/metrics/:name', async (req) => Q.metricSeries(db, w(req.query), req.params.name));
  app.get<WQ>('/api/releases', async (req) => Q.releases(db, w(req.query)));
  app.get<{ Params: { service: string; version: string } }>('/api/releases/:service/:version', async (req, reply) => Q.releaseVerdict(db, req.params.service, req.params.version) ?? notFound(reply));
  app.get<WQ>('/api/map', async (req) => Q.serviceMap(db, w(req.query)));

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
        const users = db.all<{ user_id: string }>('SELECT DISTINCT user_id FROM errors WHERE fingerprint = ? AND user_id IS NOT NULL LIMIT 200', issue.sourceRef).map((x) => x.user_id);
        incident = {
          error: `${g.class}: ${g.message}`, operation: g.operation as string | null, start: g.first_seen as number, end: g.status === 'resolved' ? (g.resolved_at as number) : null,
          lastSeen: g.last_seen as number, introducedIn: g.first_version as string | null, occurrences: g.count as number, users,
          customers: [...new Set(users.filter((u) => u.includes('@')).map((u) => u.split('@')[1]))],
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
    return { ...sloStatus(db, slo, Date.now(), rules.some((x) => x.state === 'firing')), history: sloHistory(db, slo), rules, events, retentionDays: config.retentionDays };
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
    const origin = config.publicUrl || `${req.protocol}://${req.headers.host}`;
    return {
      endpoint: origin,
      keys: db.all('SELECT id, name, key, created, last_used, revoked FROM keys ORDER BY id'),
      mcp: { url: `${origin}/mcp`, token: getSetting(db, 'mcp_token'), tools: MCP_TOOL_NAMES },
      retentionDays: config.retentionDays,
      history: historyInfo(db, historyCfg),
      email: (() => { const m = mailConfig(root); return { configured: !!m.url, source: m.source, smtp: maskSmtpUrl(m.url), from: m.from }; })(),
      passwordProtected: !!config.password,
      openIngest: config.openIngest,
    };
  });
  app.post<{ Body: { name?: string } }>('/api/keys', async (req) => {
    const key = randomKey('obz_live');
    const id = db.run('INSERT INTO keys(name, key, created) VALUES(?, ?, ?)', String(req.body?.name || 'key'), key, Date.now()).lastId;
    projects.invalidate();
    return { id, key };
  });
  app.delete<IdParam>('/api/keys/:id', async (req) => { db.run('UPDATE keys SET revoked = 1 WHERE id = ?', Number(req.params.id)); projects.invalidate(); return { ok: true }; });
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
  // One question → a stream of steps and a verified answer (text/event-stream). Runs in the request's project.
  app.post<{ Body: { question?: string; history?: ChatTurn[]; mode?: string } }>('/api/ai/ask', async (req, reply) => {
    const cfg = aiConfig(root);
    if (!cfg) return reply.code(400).send({ error: 'The assistant is not set up yet. Choose a model in Integrations → Ask Obzeri.' });
    const question = String(req.body?.question || '').trim();
    if (!question) return reply.code(400).send({ error: 'Ask a question' });
    if (question.length > 4000) return reply.code(400).send({ error: 'Keep the question under 4,000 characters' });
    const project = currentProjectSlug();
    const ac = new AbortController();
    // The request's own 'close' fires once its body is read; the response's 'close' before the end means the client left.
    reply.raw.on('close', () => { if (!reply.raw.writableEnded) ac.abort(); });
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: AiEvent | { type: 'done' }) => { if (!reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(e)}\n\n`); };
    try {
      await ask(db, cfg, { project: projects.get(project)?.name || project, question, history: Array.isArray(req.body?.history) ? req.body!.history : [], plain: req.body?.mode === 'simple', emit: send, signal: ac.signal });
    } catch (e) {
      if (!ac.signal.aborted) send({ type: 'error', message: (e as Error).message });
    }
    send({ type: 'done' });
    reply.raw.end();
  });

  app.post('/api/settings/mcp-token', async () => { const token = randomKey('obz_mcp'); setSetting(db, 'mcp_token', token); return { token }; });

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
  app.addHook('onClose', async () => { for (const t of timers) clearInterval(t); projects.close(); });
  // Background passes run once per project, each against its own database.
  const perProject = (label: string, fn: () => unknown) => () => projects.each(fn, (slug, e) => log(`${label} [${slug}]: ${e.message}`));

  return {
    app, db: root, config, alerts, ingest, projects,
    async listen() {
      await app.listen({ port: config.port, host: config.host });
      every(config.alertIntervalMs, perProject('alerts', () => alerts.evaluate()), 'alerts');
      every(60000, perProject('verify', () => onVerification(db, runVerification(db), log)), 'verify');
      every(config.ticketSyncMs, perProject('tickets', () => syncTickets(db, log)), 'tickets');
      every(60000, perProject('status', () => runAutoIncidents(db, Date.now(), log)), 'status');
      // Roll-ups first, so raw data is summarised before retention removes it.
      every(5 * 60000, perProject('history', () => historyTick(db, historyCfg)), 'history');
      every(3600e3, perProject('retention', () => { historyTick(db, historyCfg); retention(db, config.retentionDays); }), 'retention');
      // On first start after an upgrade, roll up the raw days already stored in one go.
      const first = setTimeout(perProject('history', () => historyTick(db, historyCfg, Date.now(), Math.ceil(config.retentionDays * 24) + 2)), 1500);
      first.unref();
      timers.push(first);
      return app;
    },
  };
}
