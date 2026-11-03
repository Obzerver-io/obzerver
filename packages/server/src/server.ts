import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IngestPayload } from '@tracebeam/node/protocol';
import { Db, bootstrap, getSetting, setSetting, randomKey, retention, type Row } from './db.js';
import { createIngest, type Ingest } from './ingest.js';
import { createAlerts, RULE_TYPES, isRuleType, toRule, type Alerts, type Channel, type RuleParams } from './alerts.js';
import { mcpHandler, MCP_TOOL_NAMES } from './mcp.js';
import { issueRow, verifyFix, runVerification, MEASURABLE, type TimelineEntry } from './issues.js';
import * as Q from './queries.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface ServerOptions {
  port?: number | string;
  host?: string;
  dbFile?: string;
  password?: string;
  openIngest?: boolean;
  retentionDays?: number | string;
  publicUrl?: string | null;
  defaultKey?: string | null;
  alertIntervalMs?: number;
  logger?: boolean;
  publicDir?: string;
}

export interface ServerConfig {
  port: number; host: string; dbFile: string; password: string; openIngest: boolean; retentionDays: number;
  publicUrl: string | null; defaultKey: string | null; alertIntervalMs: number; logger: boolean; publicDir: string;
}

export interface TracebeamServer {
  app: FastifyInstance;
  db: Db;
  config: ServerConfig;
  alerts: Alerts;
  ingest: Ingest;
  listen(): Promise<FastifyInstance>;
}

type WQ = { Querystring: Q.WindowQuery & Record<string, string | undefined> };
type IdParam = { Params: { id: string } };

interface RuleBody { name?: string; type?: string; params?: RuleParams; channels?: Channel[]; enabled?: boolean; create_issue?: boolean }
interface IssueBody { title?: string; severity?: string; owner?: string; due?: number | null; description?: string; sourceType?: string; sourceRef?: string; service?: string }
interface IssuePatch { title?: string; status?: string; severity?: string; owner?: string; due?: number | null; description?: string; fixVersion?: string; comment?: string }

const badRequest = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });

export async function createServer(opts: ServerOptions = {}): Promise<TracebeamServer> {
  const env = process.env;
  const config: ServerConfig = {
    port: Number(opts.port ?? env.PORT ?? env.TRACEBEAM_PORT ?? 4319),
    host: opts.host ?? env.HOST ?? '0.0.0.0',
    dbFile: opts.dbFile ?? env.TRACEBEAM_DB ?? path.resolve(process.cwd(), '.tracebeam/tracebeam.db'),
    password: opts.password ?? env.TRACEBEAM_PASSWORD ?? '',
    openIngest: opts.openIngest ?? env.TRACEBEAM_OPEN_INGEST === 'true',
    retentionDays: Number(opts.retentionDays ?? env.TRACEBEAM_RETENTION_DAYS ?? 7),
    publicUrl: opts.publicUrl ?? env.TRACEBEAM_PUBLIC_URL ?? null,
    defaultKey: opts.defaultKey ?? env.TRACEBEAM_DEFAULT_KEY ?? null,
    alertIntervalMs: Number(opts.alertIntervalMs ?? 30000),
    logger: opts.logger ?? false,
    publicDir: opts.publicDir ?? path.resolve(here, '../public'),
  };

  const db = new Db(config.dbFile);
  bootstrap(db, { defaultKey: config.defaultKey });
  const log = (m: string) => process.stdout.write(`[tracebeam] ${m}\n`);
  const alerts = createAlerts(db, { publicUrl: config.publicUrl, log });
  const ingest = createIngest(db, { onNewErrorGroup: (g) => { void alerts.onNewErrorGroup(g); } });
  const mcp = mcpHandler(db);
  const secret = getSetting(db, 'session_secret') ?? crypto.randomBytes(32).toString('hex');

  const app = Fastify({ logger: config.logger, bodyLimit: 25 * 1024 * 1024, trustProxy: true });

  // ---------------------------------------------------------------- auth
  const sign = (exp: number | string): string => `${exp}.${crypto.createHmac('sha256', secret).update(String(exp)).digest('hex')}`;
  const validSession = (cookie: string | undefined): boolean => {
    const m = cookie ? /(?:^|;\s*)tb_session=([^;]+)/.exec(cookie) : null;
    if (!m) return false;
    const [exp] = m[1].split('.');
    const expected = sign(exp);
    return Number(exp) > Date.now() && m[1].length === expected.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
  };

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth') || !config.password) return;
    if (!validSession(req.headers.cookie)) await reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/api/auth', async (req) => ({ required: !!config.password, ok: !config.password || validSession(req.headers.cookie) }));
  app.post<{ Body: { password?: string } }>('/api/auth/login', async (req, reply) => {
    const a = Buffer.from(String(req.body?.password || ''));
    const b = Buffer.from(config.password);
    if (!config.password || (a.length === b.length && crypto.timingSafeEqual(a, b))) {
      reply.header('set-cookie', `tb_session=${sign(Date.now() + 30 * 86400e3)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}`);
      return { ok: true };
    }
    return reply.code(401).send({ ok: false });
  });
  app.post('/api/auth/logout', async (_req, reply) => { reply.header('set-cookie', 'tb_session=; Path=/; Max-Age=0'); return { ok: true }; });

  // ---------------------------------------------------------------- ingest
  const keyCache = new Map<string, { ok: boolean; until: number }>();
  const checkKey = (key: string): boolean => {
    if (config.openIngest) return true;
    if (!key) return false;
    const hit = keyCache.get(key);
    if (hit && hit.until > Date.now()) return hit.ok;
    const row = db.get<{ id: number }>('SELECT id FROM keys WHERE key = ? AND revoked = 0', key);
    if (row) db.run('UPDATE keys SET last_used = ? WHERE id = ?', Date.now(), row.id);
    keyCache.set(key, { ok: !!row, until: Date.now() + 30000 });
    return !!row;
  };

  await app.register(async (scope) => {
    scope.addHook('preParsing', async (req, _reply, payload) => {
      if (req.headers['content-encoding'] !== 'gzip') return payload;
      delete req.headers['content-length'];
      return payload.pipe(zlib.createGunzip());
    });
    scope.post<{ Body: IngestPayload }>('/v1/ingest', async (req, reply) => {
      const header = req.headers['x-tracebeam-key'];
      const key = (Array.isArray(header) ? header[0] : header) || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!checkKey(key)) return reply.code(401).send({ error: 'invalid app key' });
      if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected JSON body' });
      return { ok: true, accepted: ingest(req.body) };
    });
  });

  // ---------------------------------------------------------------- MCP
  app.post('/mcp', async (req, reply) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token !== getSetting(db, 'mcp_token')) return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: pass the MCP token as a Bearer token' } });
    if (Array.isArray(req.body)) {
      const out = (await Promise.all(req.body.map(mcp))).filter(Boolean);
      return out.length ? out : reply.code(202).send();
    }
    const res = await mcp(req.body);
    return res ?? reply.code(202).send();
  });
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) => reply.code(405).header('allow', 'POST').send();
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  // ---------------------------------------------------------------- read API
  const w = (q: Q.WindowQuery) => Q.windowOf(q);
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => Q.meta(db));
  app.get<WQ>('/api/overview', async (req) => Q.overview(db, w(req.query)));
  app.get<WQ>('/api/operations', async (req) => Q.operations(db, w(req.query), req.query.kind || 'http'));
  app.get<WQ>('/api/operation', async (req, reply) => {
    const { name, kind, service, sort, filter, limit, offset } = req.query;
    if (!name) return reply.code(400).send({ error: 'name required' });
    return Q.operation(db, w(req.query), { name, kind: kind || 'http', service, sort, filter, limit, offset });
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
    return { id: r.lastId };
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
    if (b.status === 'resolved' || b.status === 'verifying') {
      const measurable = MEASURABLE.has(r.source_type);
      db.run('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?', measurable ? 'verifying' : 'resolved', Date.now(), r.id);
      if (measurable) changes.push('verification started');
    }
    if (b.comment) changes.push(`comment: ${b.comment}`);
    const timeline = changes.length ? appendTimeline(r.timeline, changes.join('; ')) : r.timeline;
    db.run('UPDATE issues SET updated = ?, timeline = ? WHERE id = ?', Date.now(), timeline, r.id);
    return { ok: true };
  });
  app.delete<IdParam>('/api/issues/:id', async (req) => { db.run('DELETE FROM issues WHERE id = ?', Number(req.params.id)); return { ok: true }; });
  app.get<IdParam & { Querystring: { version?: string } }>('/api/issues/:id/verify', async (req) => verifyFix(db, req.params.id, req.query.version));

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async (req) => {
    const origin = config.publicUrl || `${req.protocol}://${req.headers.host}`;
    return {
      endpoint: origin,
      keys: db.all('SELECT id, name, key, created, last_used, revoked FROM keys ORDER BY id'),
      mcp: { url: `${origin}/mcp`, token: getSetting(db, 'mcp_token'), tools: MCP_TOOL_NAMES },
      retentionDays: config.retentionDays,
      passwordProtected: !!config.password,
      openIngest: config.openIngest,
    };
  });
  app.post<{ Body: { name?: string } }>('/api/keys', async (req) => {
    const key = randomKey('tb_live');
    return { id: db.run('INSERT INTO keys(name, key, created) VALUES(?, ?, ?)', String(req.body?.name || 'key'), key, Date.now()).lastId, key };
  });
  app.delete<IdParam>('/api/keys/:id', async (req) => { db.run('UPDATE keys SET revoked = 1 WHERE id = ?', Number(req.params.id)); keyCache.clear(); return { ok: true }; });
  app.post('/api/settings/mcp-token', async () => { const token = randomKey('tb_mcp'); setSetting(db, 'mcp_token', token); return { token }; });

  // ---------------------------------------------------------------- dashboard
  if (fs.existsSync(path.join(config.publicDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.publicDir,
      wildcard: true,
      setHeaders: (res, file) => { res.setHeader('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/assets/') || req.method !== 'GET') return reply.code(404).send({ error: 'not found' });
      reply.header('cache-control', 'no-cache');
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async () => ({ name: 'tracebeam', note: 'Dashboard not built. Run `npm run build` at the repo root.' }));
  }

  // ---------------------------------------------------------------- background
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown, label: string) => {
    const t = setInterval(() => { Promise.resolve().then(fn).catch((e: Error) => log(`${label}: ${e.message}`)); }, ms);
    t.unref();
    timers.push(t);
  };
  app.addHook('onClose', async () => { for (const t of timers) clearInterval(t); db.close(); });

  return {
    app, db, config, alerts, ingest,
    async listen() {
      await app.listen({ port: config.port, host: config.host });
      every(config.alertIntervalMs, () => alerts.evaluate(), 'alerts');
      every(60000, () => runVerification(db), 'verify');
      every(3600e3, () => retention(db, config.retentionDays), 'retention');
      return app;
    },
  };
}
