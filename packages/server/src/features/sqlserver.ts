// SQL Server (0.22): the collector's routes and MCP tools. The collectors themselves (one per server and project)
// are started by the server and handed in through the context.
import type { FastifyReply } from 'fastify';
import * as MS from '../mssql.js';
import * as DL from '../mssqldeadlock.js';
import * as Q from '../queries.js';
import { testConnection } from '../mssqlcollector.js';
import { schema } from '../mcpschema.js';
import type { Tool } from '../mcp.js';
import { CATALOG } from './catalog.js';
import type { ServerFeature, FeatureContext, WQ, IdParam } from './types.js';

function routes(ctx: FeatureContext): void {
  const { app, db, read, w, notFound, sqlserver, mssqlConnect } = ctx;
  const opts = { mssqlConnect };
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
  app.get<IdParam>('/api/executions/:id/deadlocks', async (req) => await read('mssqldeadlock', 'deadlocksForExecution', Number(req.params.id)));
}

const mcpLink = (l: MS.Link | null) => !l ? {} : {
  app: l.service, instance: l.instance ?? undefined,
  request: l.execution ? { executionId: l.execution.id, operation: l.execution.operation, statement: l.execution.statement } : undefined, note: l.note ?? undefined,
};
const mcpNode = (x: MS.LinkedNode): Record<string, unknown> => ({
  session: x.session, status: x.status, idle: x.idle || undefined, openTransactions: x.openTran || undefined, waitType: x.waitType ?? undefined, waitMs: x.waitMs ?? undefined,
  statement: x.statement, database: x.database, host: x.host, program: x.program, ...mcpLink(x.link), waiting: x.children.length ? x.children.map(mcpNode) : undefined,
});
const mcpEpisode = (e: MS.Episode) => ({
  episodeId: e.id, start: new Date(e.start).toISOString(), durationMs: e.durationMs, ongoing: e.ongoing, blockedMax: e.blockedMax, sessionsHeld: e.victims,
  longestWaitMs: e.waitMaxMs, waitTypes: e.waitTypes,
  head: { session: e.head.session, idle: e.head.idle, openTransactions: e.head.openTran, statement: e.head.statement, host: e.head.host, program: e.head.program, ...mcpLink(e.head.link) },
});

const tools: Tool[] = [
  {
    name: 'sqlserver_blocking',
    description: 'SQL Server blocking, from the SQL Server collector: who blocks whom right now (each head blocker and the sessions waiting on it, with wait type, wait time and statement; an idle head with an open transaction is an app that left a transaction open) and the blocking episodes in the window (head blocker, how long, how many sessions, longest wait). Each session is tied to the app and the request (execution id, open at /executions/<id>) that sent its statement, when found. episodeId: one episode with every session it held up.',
    inputSchema: schema({ server: { type: 'string', description: 'Server id (default: the first one)' }, minutes: { type: 'number', description: 'Look-back for episodes (default 1440)' }, episodeId: { type: 'number' } }),
    run: (db, a) => {
      if (!MS.servers(db).length) return { error: 'No SQL Server is set up for collection (the SQL Server page in the dashboard, or OBZERVER_MSSQL).' };
      if (a.episodeId) {
        const e = MS.blockingEpisode(db, Number(a.episodeId));
        return e ? { ...mcpEpisode(e), peak: e.peak ? mcpNode(e.peak.head) : null, held: e.victimList.map((v) => ({ session: v.session, waitedOn: v.blockedBy, waitType: v.waitType, maxWaitMs: v.maxWaitMs, statement: v.statement, ...mcpLink(v.link) })) } : { error: 'No such episode' };
      }
      const now = Date.now();
      const live = MS.live(db, { server: a.server, now });
      return {
        server: live.server, polledAt: live.ts, stale: live.stale, blockedNow: live.blockedNow,
        now: live.chains.map((c) => ({ blocked: c.blocked, maxWaitMs: c.maxWaitMs, cycle: c.cycle || undefined, head: mcpNode(c.head) })),
        episodes: MS.blocking(db, { server: a.server, from: now - (Number(a.minutes) || 1440) * 60000, to: now, limit: 50, now }).map(mcpEpisode),
      };
    },
  },
  {
    name: 'sqlserver_deadlocks',
    description: 'SQL Server deadlocks, from the SQL Server collector (system_health\'s deadlock reports): grouped by the statements involved, with how often, when last, the pattern (opposite lock order, read-then-update, a scan, serializable range locks, parallelism) and what usually fixes it. deadlockId: one deadlock with each session (victim or not, statement, lock held and wanted, table and index, isolation level) and the request that ran it.',
    inputSchema: schema({ server: { type: 'string' }, minutes: { type: 'number', description: 'Default 1440' }, deadlockId: { type: 'number' } }),
    run: (db, a) => {
      if (a.deadlockId) {
        const d = DL.deadlock(db, Number(a.deadlockId));
        return d ? { ...d, processes: d.processes.map(({ link, ...p }) => ({ ...p, ...mcpLink(link) })) } : { error: 'No such deadlock' };
      }
      const now = Date.now();
      return DL.deadlocks(db, { server: a.server, from: now - (Number(a.minutes) || 1440) * 60000, to: now });
    },
  },
  {
    name: 'sqlserver_waits',
    description: 'What SQL Server waited on in the window, from the SQL Server collector\'s wait stats (deltas, idle waits left out): time by category (locks, disk I/O, CPU, memory, latches, network/client, parallelism), the top wait types with what each means, share, average per wait, signal share (CPU pressure), and the same length of time before for comparison.',
    inputSchema: schema({ server: { type: 'string' }, minutes: { type: 'number', description: 'Default 60' } }),
    run: (db, a) => {
      const now = Date.now();
      const v = MS.waits(db, { server: a.server, from: now - (Number(a.minutes) || 60) * 60000, to: now });
      return { server: v.server, totalWaitMs: v.totalWaitMs, collectedMs: v.coveredMs, signalShare: Math.round(v.signalShare), categories: v.categories, types: v.types.slice(0, 15) };
    },
  },
];

export const sqlserver: ServerFeature = { ...CATALOG.sqlserver, routes, tools };
