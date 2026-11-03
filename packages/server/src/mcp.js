// Read-only MCP server (Streamable HTTP, stateless JSON responses).
import * as Q from './queries.js';
import { verifyFix } from './issues.js';

const PROTOCOL = '2025-06-18';

const win = (a) => Q.windowOf({ range: (Number(a.minutes) || 60) * 60000, service: a.service });
const common = {
  minutes: { type: 'number', description: 'Look-back window in minutes (default 60)' },
  service: { type: 'string', description: 'Restrict to one service id' },
};

const TOOLS = [
  {
    name: 'list_services', description: 'Services reporting telemetry, with frameworks, versions and instances.',
    inputSchema: { type: 'object', properties: {} },
    run: (db) => Q.meta(db).services,
  },
  {
    name: 'get_overview', description: 'Headline numbers for a window: requests, rpm, 5xx failure rate, avg/p95 latency, error count, jobs, firing alerts.',
    inputSchema: { type: 'object', properties: { ...common } },
    run: (db, a) => { const o = Q.overview(db, win(a)); return { kpis: o.kpis, firing: o.firing, topByTime: o.topByTime, slowest: o.slowest, mostFailing: o.mostFailing }; },
  },
  {
    name: 'list_operations', description: 'Routes (kind=http) or jobs (kind=job) with calls, failure rate, avg/p95 latency and total time. Sort by calls, p95, failureRate or totalTime.',
    inputSchema: { type: 'object', properties: { ...common, kind: { type: 'string', enum: ['http', 'job'] }, sort: { type: 'string', enum: ['calls', 'p95', 'failureRate', 'totalTime'] }, limit: { type: 'number' } } },
    run: (db, a) => Q.operations(db, win(a), a.kind || 'http').sort((x, y) => (y[a.sort || 'calls'] || 0) - (x[a.sort || 'calls'] || 0)).slice(0, a.limit || 25).map(({ spark, ...r }) => r),
  },
  {
    name: 'get_operation', description: 'One route or job: stats, status codes, latency histogram, where the time goes (own time per span), error groups, and recent executions.',
    inputSchema: { type: 'object', required: ['name'], properties: { ...common, name: { type: 'string', description: 'e.g. "GET /orders/:id"' }, kind: { type: 'string', enum: ['http', 'job'] }, filter: { type: 'string', enum: ['all', 'failed', 'slow'] } } },
    run: (db, a) => { const r = Q.operation(db, win(a), { kind: a.kind || 'http', name: a.name, service: a.service, filter: a.filter || 'all', limit: 15 }); return { ...r, series: undefined }; },
  },
  {
    name: 'list_slow_executions', description: 'Slowest individual requests/jobs in the window.',
    inputSchema: { type: 'object', properties: { ...common, limit: { type: 'number' }, minDuration: { type: 'number' } } },
    run: (db, a) => Q.traces(db, win(a), { minDuration: a.minDuration || 0, limit: 500 }).sort((x, y) => y.duration - x.duration).slice(0, a.limit || 20),
  },
  {
    name: 'list_failed_executions', description: 'Most recent failed requests/jobs (5xx or thrown).',
    inputSchema: { type: 'object', properties: { ...common, limit: { type: 'number' } } },
    run: (db, a) => Q.traces(db, win(a), { failed: '1', limit: a.limit || 20 }),
  },
  {
    name: 'get_execution', description: 'Full detail for one execution id: waterfall spans with self time, SQL statements, errors with source, correlated logs, baseline comparison, host pressure.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'number' } } },
    run: (db, a) => Q.execution(db, a.id),
  },
  {
    name: 'get_trace', description: 'A distributed trace by its 32-hex trace id, merged across services.',
    inputSchema: { type: 'object', required: ['traceId'], properties: { traceId: { type: 'string' } } },
    run: (db, a) => Q.traceById(db, a.traceId),
  },
  {
    name: 'get_agent_prompt', description: 'Markdown investigation brief for an execution (error, source lines, top spans, logs).',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'number' } } },
    run: (db, a) => Q.agentPrompt(db, a.id),
  },
  {
    name: 'list_error_groups', description: 'Errors grouped by fingerprint, ranked by occurrences. handled: "0" unhandled (default), "1" handled, "all".',
    inputSchema: { type: 'object', properties: { ...common, handled: { type: 'string', enum: ['0', '1', 'all'] }, limit: { type: 'number' } } },
    run: (db, a) => Q.errorGroups(db, win(a), { handled: a.handled || '0' }).slice(0, a.limit || 25).map(({ spark, ...g }) => g),
  },
  {
    name: 'get_error_details', description: 'One error group: latest stack with source context, versions, operations, affected users, occurrences with execution ids.',
    inputSchema: { type: 'object', required: ['fingerprint'], properties: { ...common, fingerprint: { type: 'string' } } },
    run: (db, a) => Q.errorGroup(db, Q.windowOf({ range: (Number(a.minutes) || 24 * 60) * 60000 }), a.fingerprint),
  },
  {
    name: 'get_error_trend', description: 'Whether unhandled errors (optionally one fingerprint) are growing, decaying or flat over the window.',
    inputSchema: { type: 'object', properties: { ...common, fingerprint: { type: 'string' } } },
    run: (db, a) => Q.errorTrend(db, win(a), a.fingerprint),
  },
  {
    name: 'search_logs', description: 'Search forwarded logs by text, level and trace id.',
    inputSchema: { type: 'object', properties: { ...common, q: { type: 'string' }, level: { type: 'string', description: 'comma list: debug,info,warn,error' }, traceId: { type: 'string' }, limit: { type: 'number' } } },
    run: (db, a) => Q.logs(db, win(a), { q: a.q, level: a.level, traceId: a.traceId, limit: a.limit || 100 }).logs,
  },
  {
    name: 'list_functions', description: 'Where time goes per function/handler/middleware: own time, total time, calls, errors, share of all own time.',
    inputSchema: { type: 'object', properties: { ...common, limit: { type: 'number' } } },
    run: (db, a) => Q.functions(db, win(a)).slice(0, a.limit || 30),
  },
  {
    name: 'list_queries', description: 'Database statements (values stripped) with calls, avg/p95, calls per request and N+1 flags.',
    inputSchema: { type: 'object', properties: { ...common, limit: { type: 'number' } } },
    run: (db, a) => Q.queries(db, win(a)).slice(0, a.limit || 30),
  },
  {
    name: 'get_runtime', description: 'CPU, memory, event loop delay/utilisation and GC per instance.',
    inputSchema: { type: 'object', properties: { ...common } },
    run: (db, a) => Q.runtime(db, win(a)).map((i) => ({ ...i, points: i.points.slice(-30) })),
  },
  {
    name: 'list_releases', description: 'Releases (serviceVersion) with verdicts: regression, changed, clean, not_enough_data.',
    inputSchema: { type: 'object', properties: { service: { type: 'string' } } },
    run: (db, a) => Q.releases(db, Q.windowOf({ service: a.service })),
  },
  {
    name: 'get_release_verdict', description: 'Compare a release against the previous one: 5xx, latency, new error groups, and what changed in the code path.',
    inputSchema: { type: 'object', required: ['service', 'version'], properties: { service: { type: 'string' }, version: { type: 'string' } } },
    run: (db, a) => Q.releaseVerdict(db, a.service, a.version),
  },
  {
    name: 'list_alerts', description: 'Alert rules with current state, plus recent alert events.',
    inputSchema: { type: 'object', properties: {} },
    run: (db) => ({
      rules: db.prepare('SELECT id, name, type, params, state, last_value, last_change, enabled FROM alert_rules').all(),
      events: db.prepare('SELECT e.*, r.name rule FROM alert_events e LEFT JOIN alert_rules r ON r.id = e.rule_id ORDER BY ts DESC LIMIT 30').all(),
    }),
  },
  {
    name: 'list_issues', description: 'Tracked issues with status, severity, owner and source.',
    inputSchema: { type: 'object', properties: { status: { type: 'string' } } },
    run: (db, a) => db.prepare(`SELECT id, title, status, severity, owner, source_type, source_ref, service, created, updated FROM issues ${a.status ? 'WHERE status = ?' : ''} ORDER BY updated DESC LIMIT 100`).all(...(a.status ? [a.status] : [])),
  },
  {
    name: 'verify_fix', description: 'Did a release fix this issue? Returns fixed / not_fixed / too_early / not_enough_data.',
    inputSchema: { type: 'object', required: ['issueId'], properties: { issueId: { type: 'number' }, version: { type: 'string' } } },
    run: (db, a) => verifyFix(db, a.issueId, a.version),
  },
  {
    name: 'get_service_map', description: 'Services, queues, databases and external hosts with call volumes and error rates.',
    inputSchema: { type: 'object', properties: { ...common } },
    run: (db, a) => Q.serviceMap(db, win(a)),
  },
];

export function mcpHandler(db) {
  return async function handle(msg) {
    const { id, method, params = {} } = msg || {};
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid Request');
    if (id === undefined) return null; // notification
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'tracebeam', version: '0.1.0' },
          instructions: 'Read-only access to Tracebeam telemetry for Express/Fastify services. Typical path: get_overview → list_operations / list_error_groups → get_operation / get_error_details → get_execution → get_trace. Nothing can be modified over MCP.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS.map(({ run, ...t }) => ({ ...t, annotations: { readOnlyHint: true } })) });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
        try {
          const out = tool.run(db, params.arguments || {});
          const text = typeof out === 'string' ? out : JSON.stringify(out ?? null, null, 1);
          return reply({ content: [{ type: 'text', text: text.length > 200000 ? `${text.slice(0, 200000)}\n…(truncated)` : text }], isError: false });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  };
}

export const MCP_TOOL_NAMES = TOOLS.map((t) => t.name);
