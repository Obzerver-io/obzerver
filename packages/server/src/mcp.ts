// Read-only MCP server (Streamable HTTP, stateless JSON responses).
import * as Q from './queries.js';
import { verifyFix } from './issues.js';
import type { Db } from './db.js';
import { VERSION } from './version.js';
import { listSlos } from './slos.js';
import { pageView, toPage } from './status.js';

const PROTOCOL = '2025-06-18';

type Args = Record<string, any>;

export interface Tool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; required?: string[]; properties: Record<string, unknown> };
  run(db: Db, args: Args): unknown;
}

export interface JsonRpcRequest { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, any> }
export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

const win = (a: Args): Q.Window => Q.windowOf({ range: (Number(a.minutes) || 60) * 60000, service: a.service });
const common = {
  minutes: { type: 'number', description: 'Look-back window in minutes (default 60)' },
  service: { type: 'string', description: 'Restrict to one service id' },
};
const schema = (properties: Record<string, unknown>, required?: string[]): Tool['inputSchema'] => ({ type: 'object', properties, ...(required ? { required } : {}) });
const withoutSpark = <T extends { spark?: unknown }>({ spark: _spark, ...rest }: T) => rest;

const TOOLS: Tool[] = [
  {
    name: 'list_services', description: 'Services reporting telemetry, with frameworks, versions and instances.',
    inputSchema: schema({}),
    run: (db) => Q.meta(db).services,
  },
  {
    name: 'get_overview', description: 'Headline numbers for a window: requests, rpm, 5xx failure rate, avg/p95 latency, error count, jobs, firing alerts.',
    inputSchema: schema({ ...common }),
    run: (db, a) => { const o = Q.overview(db, win(a)); return { kpis: o.kpis, firing: o.firing, topByTime: o.topByTime.map(withoutSpark), slowest: o.slowest.map(withoutSpark), mostFailing: o.mostFailing.map(withoutSpark) }; },
  },
  {
    name: 'list_operations', description: 'Routes (kind=http) or jobs (kind=job) with calls, failure rate, avg/p95 latency and total time. Sort by calls, p95, failureRate or totalTime.',
    inputSchema: schema({ ...common, kind: { type: 'string', enum: ['http', 'job'] }, sort: { type: 'string', enum: ['calls', 'p95', 'failureRate', 'totalTime'] }, limit: { type: 'number' } }),
    run: (db, a) => {
      const key = (['calls', 'p95', 'failureRate', 'totalTime'] as const).find((k) => k === a.sort) ?? 'calls';
      return Q.operations(db, win(a), a.kind || 'http').sort((x, y) => (y[key] ?? 0) - (x[key] ?? 0)).slice(0, a.limit || 25).map(withoutSpark);
    },
  },
  {
    name: 'get_operation', description: 'One route or job: stats, status codes, latency histogram, where the time goes (own time per span), error groups, and recent executions.',
    inputSchema: schema({ ...common, name: { type: 'string', description: 'e.g. "GET /orders/:id"' }, kind: { type: 'string', enum: ['http', 'job'] }, filter: { type: 'string', enum: ['all', 'failed', 'slow'] } }, ['name']),
    run: (db, a) => { const { series: _s, ...r } = Q.operation(db, win(a), { kind: a.kind || 'http', name: a.name, service: a.service, filter: a.filter || 'all', limit: 15 }); return r; },
  },
  {
    name: 'list_slow_executions', description: 'Slowest individual requests/jobs in the window.',
    inputSchema: schema({ ...common, limit: { type: 'number' }, minDuration: { type: 'number' } }),
    run: (db, a) => Q.traces(db, win(a), { minDuration: a.minDuration || 0, limit: 500 }).sort((x, y) => y.duration - x.duration).slice(0, a.limit || 20),
  },
  {
    name: 'list_failed_executions', description: 'Most recent failed requests/jobs (5xx or thrown).',
    inputSchema: schema({ ...common, limit: { type: 'number' } }),
    run: (db, a) => Q.traces(db, win(a), { failed: '1', limit: a.limit || 20 }),
  },
  {
    name: 'get_execution', description: 'Full detail for one execution id: waterfall spans with self time, SQL statements, errors with source, correlated logs, baseline comparison, host pressure.',
    inputSchema: schema({ id: { type: 'number' } }, ['id']),
    run: (db, a) => Q.execution(db, a.id),
  },
  {
    name: 'get_trace', description: 'A distributed trace by its 32-hex trace id, merged across services.',
    inputSchema: schema({ traceId: { type: 'string' } }, ['traceId']),
    run: (db, a) => Q.traceById(db, a.traceId),
  },
  {
    name: 'get_agent_prompt', description: 'Markdown investigation brief for an execution (error, source lines, top spans, logs).',
    inputSchema: schema({ id: { type: 'number' } }, ['id']),
    run: (db, a) => Q.agentPrompt(db, a.id),
  },
  {
    name: 'list_error_groups', description: 'Errors grouped by fingerprint, ranked by occurrences. handled: "0" unhandled (default), "1" handled, "all".',
    inputSchema: schema({ ...common, handled: { type: 'string', enum: ['0', '1', 'all'] }, limit: { type: 'number' } }),
    run: (db, a) => Q.errorGroups(db, win(a), { handled: a.handled || '0' }).slice(0, a.limit || 25).map(withoutSpark),
  },
  {
    name: 'get_error_details', description: 'One error group: latest stack with source context, versions, operations, affected users, occurrences with execution ids.',
    inputSchema: schema({ ...common, fingerprint: { type: 'string' } }, ['fingerprint']),
    run: (db, a) => Q.errorGroup(db, Q.windowOf({ range: (Number(a.minutes) || 24 * 60) * 60000 }), a.fingerprint),
  },
  {
    name: 'get_error_trend', description: 'Whether unhandled errors (optionally one fingerprint) are growing, decaying or flat over the window.',
    inputSchema: schema({ ...common, fingerprint: { type: 'string' } }),
    run: (db, a) => Q.errorTrend(db, win(a), a.fingerprint),
  },
  {
    name: 'search_logs', description: 'Search forwarded logs by text, level and trace id.',
    inputSchema: schema({ ...common, q: { type: 'string' }, level: { type: 'string', description: 'comma list: debug,info,warn,error' }, traceId: { type: 'string' }, limit: { type: 'number' } }),
    run: (db, a) => Q.logs(db, win(a), { q: a.q, level: a.level, traceId: a.traceId, limit: a.limit || 100 }).logs,
  },
  {
    name: 'list_functions', description: 'The Services view: where time goes per service class method, route handler and middleware: own time, total time, calls, errors, share of all own time.',
    inputSchema: schema({ ...common, limit: { type: 'number' } }),
    run: (db, a) => Q.functions(db, win(a)).slice(0, a.limit || 30),
  },
  {
    name: 'list_queries', description: 'Database statements (values stripped) with calls, avg/p95, calls per request and N+1 flags.',
    inputSchema: schema({ ...common, limit: { type: 'number' } }),
    run: (db, a) => Q.queries(db, win(a)).slice(0, a.limit || 30),
  },
  {
    name: 'get_runtime', description: 'CPU, memory, event loop delay/utilisation and GC per instance.',
    inputSchema: schema({ ...common }),
    run: (db, a) => Q.runtime(db, win(a)).map((i) => ({ ...i, points: i.points.slice(-30) })),
  },
  {
    name: 'list_releases', description: 'Releases (serviceVersion) with verdicts: regression, changed, clean, not_enough_data.',
    inputSchema: schema({ service: { type: 'string' } }),
    run: (db, a) => Q.releases(db, Q.windowOf({ service: a.service })),
  },
  {
    name: 'get_release_verdict', description: 'Compare a release against the previous one: 5xx, latency, new error groups, and what changed in the code path.',
    inputSchema: schema({ service: { type: 'string' }, version: { type: 'string' } }, ['service', 'version']),
    run: (db, a) => Q.releaseVerdict(db, a.service, a.version),
  },
  {
    name: 'list_alerts', description: 'Alert rules with current state, plus recent alert events.',
    inputSchema: schema({}),
    run: (db) => ({
      rules: db.all('SELECT id, name, type, params, state, last_value, last_change, enabled FROM alert_rules'),
      events: db.all('SELECT e.*, r.name rule FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id ORDER BY ts DESC LIMIT 30'),
    }),
  },
  {
    name: 'list_issues', description: 'Tracked issues with status, severity, owner, source and the linked GitHub/Linear ticket.',
    inputSchema: schema({ status: { type: 'string' } }),
    run: (db, a) => db.all(`SELECT id, title, status, severity, owner, source_type, source_ref, service, created, updated, ext_provider, ext_key, ext_url, ext_state FROM issues ${a.status ? 'WHERE status = ?' : ''} ORDER BY updated DESC LIMIT 100`, ...(a.status ? [a.status] : []))
      .map(({ ext_provider, ext_key, ext_url, ext_state, ...r }) => ({ ...r, ticket: ext_provider ? { provider: ext_provider, key: ext_key, url: ext_url, state: ext_state } : null })),
  },
  {
    name: 'verify_fix', description: 'Did a release fix this issue? Returns fixed / not_fixed / too_early / not_enough_data.',
    inputSchema: schema({ issueId: { type: 'number' }, version: { type: 'string' } }, ['issueId']),
    run: (db, a) => verifyFix(db, a.issueId, a.version),
  },
  {
    name: 'list_slos', description: 'Service level objectives with achieved SLI, error budget remaining, burn rates (5m/30m/1h/6h/1d) and state: healthy, at_risk, burning, exhausted, no_data.',
    inputSchema: schema({}),
    run: (db) => listSlos(db),
  },
  {
    name: 'get_status_pages', description: 'Status pages with each component\'s live status (from the last 10 minutes of traffic), 90-day uptime, and active incidents.',
    inputSchema: schema({}),
    run: (db) => db.all('SELECT * FROM status_pages ORDER BY title').map((r) => {
      const v = pageView(db, toPage(r));
      return { slug: v.page.slug, title: v.page.title, overall: v.overall, components: v.components.map(({ days: _d, ...c }) => c), activeIncidents: v.active };
    }),
  },
  {
    name: 'get_service_map', description: 'Services, queues, databases and external hosts with call volumes and error rates.',
    inputSchema: schema({ ...common }),
    run: (db, a) => Q.serviceMap(db, win(a)),
  },
];

export const MCP_TOOL_NAMES: string[] = TOOLS.map((t) => t.name);
/** The same read-only tools, for the in-dashboard assistant. */
export const MCP_TOOLS: readonly Tool[] = TOOLS;

/** Returns a JSON-RPC response, or null for notifications. */
export function mcpHandler(db: Db): (msg: unknown) => Promise<JsonRpcResponse | null> {
  return async function handle(raw) {
    const msg = raw as Partial<JsonRpcRequest> | null;
    const id = msg?.id ?? null;
    const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
    if (msg.id === undefined) return null; // notification
    const params = msg.params || {};
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'obzerver', version: VERSION },
          instructions: 'Read-only access to Obzerver telemetry for Express/Fastify services. Typical path: get_overview → list_operations / list_error_groups → get_operation / get_error_details → get_execution → get_trace. Nothing can be modified over MCP.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS.map(({ run: _run, ...t }) => ({ ...t, annotations: { readOnlyHint: true } })) });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`);
        try {
          const out = tool.run(db, (params.arguments as Args) || {});
          const text = typeof out === 'string' ? out : JSON.stringify(out ?? null, null, 1);
          return reply({ content: [{ type: 'text', text: text.length > 200000 ? `${text.slice(0, 200000)}\n…(truncated)` : text }], isError: false });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  };
}
