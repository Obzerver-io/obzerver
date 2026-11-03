import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, bootstrap, getSetting, setSetting, randomKey, retention } from './db.js';
import { createIngest } from './ingest.js';
import { createAlerts, RULE_TYPES } from './alerts.js';
import { mcpHandler, MCP_TOOL_NAMES } from './mcp.js';
import { issueRow, verifyFix, runVerification } from './issues.js';
import * as Q from './queries.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function createServer(opts = {}) {
  const config = {
    port: Number(opts.port ?? process.env.PORT ?? process.env.TRACEBEAM_PORT ?? 4319),
    host: opts.host ?? process.env.HOST ?? '0.0.0.0',
    dbFile: opts.dbFile ?? process.env.TRACEBEAM_DB ?? path.resolve(process.cwd(), '.tracebeam/tracebeam.db'),
    password: opts.password ?? process.env.TRACEBEAM_PASSWORD ?? '',
    openIngest: opts.openIngest ?? process.env.TRACEBEAM_OPEN_INGEST === 'true',
    retentionDays: Number(opts.retentionDays ?? process.env.TRACEBEAM_RETENTION_DAYS ?? 7),
    publicUrl: opts.publicUrl ?? process.env.TRACEBEAM_PUBLIC_URL ?? null,
    defaultKey: opts.defaultKey ?? process.env.TRACEBEAM_DEFAULT_KEY ?? null,
    alertIntervalMs: Number(opts.alertIntervalMs ?? 30000),
    logger: opts.logger ?? false,
    publicDir: opts.publicDir ?? path.resolve(here, '../public'),
  };

  const db = openDb(config.dbFile);
  const created = bootstrap(db, { defaultKey: config.defaultKey });
  const log = (m) => process.stdout.write(`[tracebeam] ${m}\n`);
  const alerts = createAlerts(db, { publicUrl: config.publicUrl, log });
  const ingest = createIngest(db, { onNewErrorGroup: (g) => alerts.onNewErrorGroup(g) });
  const mcp = mcpHandler(db);
  const secret = getSetting(db, 'session_secret');

  const app = Fastify({ logger: config.logger, bodyLimit: 25 * 1024 * 1024, trustProxy: true });

  // ---------------------------------------------------------------- auth
  const sign = (exp) => `${exp}.${crypto.createHmac('sha256', secret).update(String(exp)).digest('hex')}`;
  const validSession = (cookie) => {
    if (!cookie) return false;
    const m = /(?:^|;\s*)tb_session=([^;]+)/.exec(cookie);
    if (!m) return false;
    const [exp] = m[1].split('.');
    const expected = sign(exp);
    return Number(exp) > Date.now() && m[1].length === expected.length && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(expected));
  };

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url;
    if (!url.startsWith('/api/') || url.startsWith('/api/auth')) return;
    if (!config.password) return;
    if (validSession(req.headers.cookie)) return;
    reply.code(401).send({ error: 'unauthorized' });
  });

  app.get('/api/auth', async (req) => ({ required: !!config.password, ok: !config.password || validSession(req.headers.cookie) }));
  app.post('/api/auth/login', async (req, reply) => {
    const pw = String((req.body && req.body.password) || '');
    const a = Buffer.from(pw); const b = Buffer.from(config.password);
    if (!config.password || (a.length === b.length && crypto.timingSafeEqual(a, b))) {
      const exp = Date.now() + 30 * 86400e3;
      reply.header('set-cookie', `tb_session=${sign(exp)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86400}`);
      return { ok: true };
    }
    return reply.code(401).send({ ok: false });
  });
  app.post('/api/auth/logout', async (req, reply) => { reply.header('set-cookie', 'tb_session=; Path=/; Max-Age=0'); return { ok: true }; });

  // ---------------------------------------------------------------- ingest
  const keyCache = new Map();
  const checkKey = (key) => {
    if (config.openIngest) return true;
    if (!key) return false;
    const hit = keyCache.get(key);
    if (hit && hit.until > Date.now()) return hit.ok;
    const row = db.prepare('SELECT id FROM keys WHERE key = ? AND revoked = 0').get(key);
    if (row) db.prepare('UPDATE keys SET last_used = ? WHERE id = ?').run(Date.now(), row.id);
    keyCache.set(key, { ok: !!row, until: Date.now() + 30000 });
    return !!row;
  };

  app.register(async (scope) => {
    scope.addHook('preParsing', async (req, reply, payload) => {
      if (req.headers['content-encoding'] === 'gzip') {
        delete req.headers['content-length'];
        return payload.pipe(zlib.createGunzip());
      }
      return payload;
    });
    scope.post('/v1/ingest', async (req, reply) => {
      const key = req.headers['x-tracebeam-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!checkKey(key)) return reply.code(401).send({ error: 'invalid app key' });
      if (!req.body || typeof req.body !== 'object') return reply.code(400).send({ error: 'expected JSON body' });
      const counts = ingest(req.body);
      return { ok: true, accepted: counts };
    });
  });

  // ---------------------------------------------------------------- MCP
  app.post('/mcp', async (req, reply) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token !== getSetting(db, 'mcp_token')) return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: pass the MCP token as a Bearer token' } });
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(mcp))).filter(Boolean);
      return out.length ? out : reply.code(202).send();
    }
    const res = await mcp(body);
    if (!res) return reply.code(202).send();
    return res;
  });
  app.get('/mcp', async (req, reply) => reply.code(405).header('allow', 'POST').send());
  app.delete('/mcp', async (req, reply) => reply.code(405).header('allow', 'POST').send());

  // ---------------------------------------------------------------- read API
  const w = (q) => Q.windowOf(q);
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/meta', async () => Q.meta(db));
  app.get('/api/overview', async (req) => Q.overview(db, w(req.query)));
  app.get('/api/operations', async (req) => Q.operations(db, w(req.query), req.query.kind || 'http'));
  app.get('/api/operation', async (req, reply) => {
    if (!req.query.name) return reply.code(400).send({ error: 'name required' });
    return Q.operation(db, w(req.query), { ...req.query, kind: req.query.kind || 'http' });
  });
  app.get('/api/executions/:id', async (req, reply) => Q.execution(db, req.params.id) ?? reply.code(404).send({ error: 'not found' }));
  app.get('/api/executions/:id/prompt', async (req, reply) => {
    const p = Q.agentPrompt(db, req.params.id);
    return p ? { prompt: p } : reply.code(404).send({ error: 'not found' });
  });
  app.get('/api/traces', async (req) => Q.traces(db, w(req.query), req.query));
  app.get('/api/traces/:traceId', async (req, reply) => Q.traceById(db, req.params.traceId) ?? reply.code(404).send({ error: 'not found' }));
  app.get('/api/errors', async (req) => Q.errorGroups(db, w(req.query), { handled: req.query.handled ?? '0', status: req.query.status }));
  app.get('/api/errors/:fp', async (req, reply) => Q.errorGroup(db, w(req.query), req.params.fp) ?? reply.code(404).send({ error: 'not found' }));
  app.patch('/api/errors/:fp', async (req) => {
    const status = ['open', 'resolved', 'ignored'].includes(req.body?.status) ? req.body.status : 'open';
    db.prepare('UPDATE error_groups SET status = ?, resolved_at = ? WHERE fingerprint = ?').run(status, status === 'resolved' ? Date.now() : null, req.params.fp);
    return { ok: true };
  });
  app.get('/api/logs', async (req) => Q.logs(db, w(req.query), req.query));
  app.get('/api/functions', async (req) => Q.functions(db, w(req.query)));
  app.get('/api/queries', async (req) => Q.queries(db, w(req.query)));
  app.get('/api/outbound', async (req) => Q.outbound(db, w(req.query)));
  app.get('/api/users', async (req) => Q.users(db, w(req.query), req.query));
  app.get('/api/users/:id', async (req) => Q.user(db, w(req.query), req.params.id));
  app.get('/api/runtime', async (req) => Q.runtime(db, w(req.query)));
  app.get('/api/runtime/spike', async (req) => Q.runtimeSpike(db, { service: req.query.service, instance: req.query.instance, ts: Number(req.query.ts), windowMs: Number(req.query.windowMs) || 60000 }));
  app.get('/api/metrics', async (req) => Q.metricsList(db, w(req.query)));
  app.get('/api/metrics/:name', async (req) => Q.metricSeries(db, w(req.query), req.params.name));
  app.get('/api/releases', async (req) => Q.releases(db, w(req.query)));
  app.get('/api/releases/:service/:version', async (req, reply) => Q.releaseVerdict(db, req.params.service, req.params.version) ?? reply.code(404).send({ error: 'not found' }));
  app.get('/api/map', async (req) => Q.serviceMap(db, w(req.query)));

  // ---------------------------------------------------------------- alerts
  const ruleRow = (r) => ({ ...r, params: JSON.parse(r.params || '{}'), channels: JSON.parse(r.channels || '[]'), enabled: !!r.enabled, create_issue: !!r.create_issue });
  app.get('/api/alerts', async () => ({
    types: RULE_TYPES,
    rules: db.prepare('SELECT * FROM alert_rules ORDER BY id').all().map(ruleRow),
  }));
  app.get('/api/alerts/events', async (req) => db.prepare(`SELECT e.*, r.name rule, r.type FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id
      ${req.query.rule ? 'WHERE e.rule_id = ?' : ''} ORDER BY e.ts DESC LIMIT 200`).all(...(req.query.rule ? [Number(req.query.rule)] : []))
    .map((e) => ({ ...e, deliveries: JSON.parse(e.deliveries || '[]') })));
  app.post('/api/alerts/events/read', async () => { db.prepare('UPDATE alert_events SET read = 1 WHERE read = 0').run(); return { ok: true }; });
  const saveRule = (body, id) => {
    const b = body || {};
    if (!RULE_TYPES[b.type]) throw Object.assign(new Error('unknown rule type'), { statusCode: 400 });
    const vals = [String(b.name || RULE_TYPES[b.type].label), b.type, JSON.stringify(b.params || {}), JSON.stringify(b.channels || [{ type: 'inapp' }]), b.enabled === false ? 0 : 1, b.create_issue ? 1 : 0];
    if (id) { db.prepare('UPDATE alert_rules SET name = ?, type = ?, params = ?, channels = ?, enabled = ?, create_issue = ? WHERE id = ?').run(...vals, id); return id; }
    return Number(db.prepare('INSERT INTO alert_rules(name, type, params, channels, enabled, create_issue, created) VALUES(?, ?, ?, ?, ?, ?, ?)').run(...vals, Date.now()).lastInsertRowid);
  };
  app.post('/api/alerts', async (req) => ({ id: saveRule(req.body) }));
  app.put('/api/alerts/:id', async (req) => ({ id: saveRule(req.body, Number(req.params.id)) }));
  app.delete('/api/alerts/:id', async (req) => { db.prepare('DELETE FROM alert_rules WHERE id = ?').run(Number(req.params.id)); return { ok: true }; });
  app.post('/api/alerts/:id/test', async (req, reply) => {
    const r = db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(Number(req.params.id));
    if (!r) return reply.code(404).send({ error: 'not found' });
    return { deliveries: await alerts.test(r) };
  });
  app.post('/api/alerts/evaluate', async () => { await alerts.evaluate(); return { ok: true }; });

  // ---------------------------------------------------------------- issues
  app.get('/api/issues', async (req) => db.prepare(`SELECT * FROM issues ${req.query.status ? 'WHERE status = ?' : ''} ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'verifying' THEN 2 ELSE 3 END, updated DESC`)
    .all(...(req.query.status ? [req.query.status] : [])).map(issueRow));
  app.get('/api/issues/:id', async (req, reply) => {
    const r = db.prepare('SELECT * FROM issues WHERE id = ?').get(Number(req.params.id));
    if (!r) return reply.code(404).send({ error: 'not found' });
    const issue = issueRow(r);
    let incident = null;
    if (issue.sourceType === 'error') {
      const g = db.prepare('SELECT * FROM error_groups WHERE fingerprint = ?').get(issue.sourceRef);
      if (g) {
        const users = db.prepare('SELECT DISTINCT user_id FROM errors WHERE fingerprint = ? AND user_id IS NOT NULL LIMIT 200').all(issue.sourceRef).map((x) => x.user_id);
        incident = { error: `${g.class}: ${g.message}`, operation: g.operation, start: g.first_seen, end: g.status === 'resolved' ? g.resolved_at : null, lastSeen: g.last_seen,
          introducedIn: g.first_version, occurrences: g.count, users, customers: [...new Set(users.filter((u) => u.includes('@')).map((u) => u.split('@')[1]))] };
      }
    }
    return { ...issue, incident };
  });
  const tl = (r, text) => { const t = JSON.parse(r.timeline || '[]'); t.push({ ts: Date.now(), text }); return JSON.stringify(t); };
  app.post('/api/issues', async (req) => {
    const b = req.body || {};
    const now = Date.now();
    const r = db.prepare(`INSERT INTO issues(title, status, severity, owner, due, description, source_type, source_ref, service, created, updated, timeline)
      VALUES(?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(String(b.title || 'Untitled issue'), b.severity || 'medium', b.owner || null, b.due || null, b.description || null,
      b.sourceType || null, b.sourceRef || null, b.service || null, now, now, JSON.stringify([{ ts: now, text: `Created${b.sourceType ? ` from ${b.sourceType}` : ''}` }]));
    return { id: Number(r.lastInsertRowid) };
  });
  app.patch('/api/issues/:id', async (req, reply) => {
    const r = db.prepare('SELECT * FROM issues WHERE id = ?').get(Number(req.params.id));
    if (!r) return reply.code(404).send({ error: 'not found' });
    const b = req.body || {};
    const fields = ['title', 'status', 'severity', 'owner', 'due', 'description', 'fix_version'];
    const changes = [];
    let timeline = r.timeline;
    for (const f of fields) {
      const key = f === 'fix_version' ? 'fixVersion' : f;
      if (b[key] === undefined || b[key] === r[f]) continue;
      changes.push(`${f.replace('_', ' ')} → ${b[key] ?? '—'}`);
      db.prepare(`UPDATE issues SET ${f} = ? WHERE id = ?`).run(b[key], r.id);
    }
    if (b.status && ['resolved', 'verifying'].includes(b.status)) {
      const measurable = ['error', 'execution', 'operation'].includes(r.source_type);
      const status = measurable ? 'verifying' : 'resolved';
      db.prepare('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?').run(status, Date.now(), r.id);
      if (measurable) changes.push('verification started');
    }
    if (b.comment) changes.push(`comment: ${b.comment}`);
    if (changes.length) timeline = tl({ timeline }, changes.join('; '));
    db.prepare('UPDATE issues SET updated = ?, timeline = ? WHERE id = ?').run(Date.now(), timeline, r.id);
    return { ok: true };
  });
  app.delete('/api/issues/:id', async (req) => { db.prepare('DELETE FROM issues WHERE id = ?').run(Number(req.params.id)); return { ok: true }; });
  app.get('/api/issues/:id/verify', async (req) => verifyFix(db, req.params.id, req.query.version));

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async (req) => {
    const origin = config.publicUrl || `${req.protocol}://${req.headers.host}`;
    return {
      endpoint: origin,
      keys: db.prepare('SELECT id, name, key, created, last_used, revoked FROM keys ORDER BY id').all(),
      mcp: { url: `${origin}/mcp`, token: getSetting(db, 'mcp_token'), tools: MCP_TOOL_NAMES },
      retentionDays: config.retentionDays,
      passwordProtected: !!config.password,
      openIngest: config.openIngest,
    };
  });
  app.post('/api/keys', async (req) => {
    const key = randomKey('tb_live');
    const r = db.prepare('INSERT INTO keys(name, key, created) VALUES(?, ?, ?)').run(String(req.body?.name || 'key'), key, Date.now());
    return { id: Number(r.lastInsertRowid), key };
  });
  app.delete('/api/keys/:id', async (req) => { db.prepare('UPDATE keys SET revoked = 1 WHERE id = ?').run(Number(req.params.id)); keyCache.clear(); return { ok: true }; });
  app.post('/api/settings/mcp-token', async () => { const t = randomKey('tb_mcp'); setSetting(db, 'mcp_token', t); return { token: t }; });

  // ---------------------------------------------------------------- dashboard
  if (fs.existsSync(path.join(config.publicDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: config.publicDir, wildcard: true, setHeaders: (res, file) => { res.setHeader('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/v1/') || req.url.startsWith('/assets/') || req.method !== 'GET') return reply.code(404).send({ error: 'not found' });
      reply.header('cache-control', 'no-cache');
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async () => ({ name: 'tracebeam', note: 'Dashboard not built. Run `npm run build` at the repo root.' }));
  }

  // ---------------------------------------------------------------- background
  const timers = [];
  const startBackground = () => {
    timers.push(setInterval(() => alerts.evaluate().catch((e) => log(`alerts: ${e.message}`)), config.alertIntervalMs));
    timers.push(setInterval(() => { try { runVerification(db); } catch (e) { log(`verify: ${e.message}`); } }, 60000));
    timers.push(setInterval(() => { try { retention(db, config.retentionDays); } catch (e) { log(`retention: ${e.message}`); } }, 3600e3));
    for (const t of timers) t.unref();
  };

  app.addHook('onClose', async () => { for (const t of timers) clearInterval(t); db.close(); });

  return {
    app, db, config, created, alerts, ingest,
    async listen() {
      await app.listen({ port: config.port, host: config.host });
      startBackground();
      return app;
    },
  };
}
