// Read-only MCP server (Streamable HTTP, stateless JSON responses).
import { databases } from './dbservers.js';
import { FEATURES } from './features/index.js';
import { schema } from './mcpschema.js';
import * as Q from './queries.js';
import { verifyFix } from './issues.js';
import type { Db } from './db.js';
import { VERSION } from './version.js';
import { listSlos } from './slos.js';
import { pageView, toPage } from './status.js';
import { secretGroups } from './secrets.js';
import { attacks, unseenSignIns } from './attacks.js';
import { vulnerabilitiesFor } from './vulnerabilities.js';
import { simpleHome } from './simple.js';
import { baseline, history, typical, type HistoryKind, type Series } from './history.js';
import { anomalyGroups } from './correlate.js';
import { forecastsForAi } from './forecasts.js';
import { investigateForecast, forecastInvestigationMarkdown, forecastFixPrompt } from './forecast-investigation.js';
import { investigation, investigationMarkdown, fixPrompt } from './investigation.js';
import { DATA_NOTICE, cleanValue, scanValue, signalNotice } from './untrusted.js';
import { anomalyStandsOutById, errorStandsOut, evidence, releaseFix, releaseFixes } from './investigate.js';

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

const win = (a: Args): Q.Window => Q.windowOf({ range: (Number(a.minutes) || 60) * 60000, service: a.service, env: a.environment });
const common = {
  minutes: { type: 'number', description: 'Look-back window in minutes (default 60)' },
  service: { type: 'string', description: 'Restrict to one service id' },
  environment: { type: 'string', description: 'Restrict to one environment (e.g. production, staging); list_services shows which exist' },
};
const withoutSpark = <T extends { spark?: unknown }>({ spark: _spark, ...rest }: T) => rest;

const CORE_TOOLS: Tool[] = [
  {
    name: 'get_health',
    description: 'Start here for "is my app healthy / what broke / what changed / what should I do". A plain-language health check for a window: verdict (healthy, attention, broken, idle), vitals (requests working, speed, traffic, server load, each vs what is usual for this time), what broke (secret leaks, apps that stopped reporting, firing alerts, top errors, failing endpoints and jobs), what changed (recent releases with their verdicts, new kinds of errors, speed/traffic/failures vs usual) and a prioritized to-do list.',
    inputSchema: schema({ ...common }),
    run: (db, a) => { const { timeline: _t, ...h } = simpleHome(db, win(a)); return h; },
  },
  {
    name: 'get_usage',
    description: 'Usage this month in Observability Events (one per request, job run, error, log entry or own-code span; database and outbound-HTTP spans are free): the plan, its allowance and retention, events used, projection to month end, overage and spend controls, state (ok, paced, reduced, refused, overage, paused) and the breakdown by project and app.',
    inputSchema: schema({}),
    run: () => { throw new Error('Usage is not available here'); },
  },
  {
    name: 'list_services', description: 'Services reporting telemetry, with frameworks, versions, instances and the environments they report from (pass one as `environment` to other tools).',
    inputSchema: schema({}),
    run: (db) => { const m = Q.meta(db); return m.services.map((s) => ({ ...s, environments: m.environments.filter((e) => e.services.includes(s.id)).map((e) => e.id) })); },
  },
  {
    name: 'get_overview', description: 'Headline numbers for a window: requests, rpm, 5xx failure rate, avg/p95 latency, error count, jobs, firing alerts.',
    inputSchema: schema({ ...common }),
    run: (db, a) => { const o = Q.overview(db, win(a)); return { kpis: o.kpis, firing: o.firing, topByTime: o.topByTime.map(withoutSpark), slowest: o.slowest.map(withoutSpark), mostFailing: o.mostFailing.map(withoutSpark) }; },
  },
  {
    name: 'list_operations', description: 'Routes (kind=http) or jobs (kind=job) with calls, failure rate, avg/p95 latency and total time. Sort by calls, p95, failureRate or totalTime. GraphQL operations are requests named like "QUERY GetOrders" or "MUTATION PlaceOrder"; protocol=graphql lists only those, protocol=http only plain routes.',
    inputSchema: schema({ ...common, kind: { type: 'string', enum: ['http', 'job'] }, protocol: { type: 'string', enum: ['http', 'graphql'] }, sort: { type: 'string', enum: ['calls', 'p95', 'failureRate', 'totalTime'] }, limit: { type: 'number' } }),
    run: (db, a) => {
      const key = (['calls', 'p95', 'failureRate', 'totalTime'] as const).find((k) => k === a.sort) ?? 'calls';
      return Q.operationsBy(db, win(a), a.kind || 'http', a.protocol).sort((x, y) => (y[key] ?? 0) - (x[key] ?? 0)).slice(0, a.limit || 25).map(withoutSpark);
    },
  },
  {
    name: 'get_operation', description: 'One route or job: stats, status codes, latency histogram, where the time goes (own time per span), error groups, and recent executions.',
    inputSchema: schema({ ...common, name: { type: 'string', description: 'e.g. "GET /orders/:id" or "QUERY GetOrders"' }, kind: { type: 'string', enum: ['http', 'job'] }, filter: { type: 'string', enum: ['all', 'failed', 'slow'] } }, ['name']),
    run: (db, a) => { const { series: _s, band: _b, ...r } = Q.operation(db, win(a), { kind: a.kind || 'http', name: a.name, service: a.service, filter: a.filter || 'all', limit: 15 }); return r; },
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
    name: 'get_runtime', description: 'CPU, memory, event loop delay/utilisation and GC per instance. cpuUtil = % of the CPUs the process may use (container quota or cores); memUtil = % of the tighter of the V8 heap limit and the container memory limit (null for SDKs before 0.8.2).',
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
  {
    name: 'list_secret_leaks',
    description: 'Places where a secret (password, token, API key, private key, card number, connection-string password) reached a log line or an error message. The secret itself is never stored: each place has the rule that matched, the service, route/job and logger, a redacted example, how often it happened in the window and overall, and status (open = still to fix, resolved, ignored). Detected by the SDK before the data left the process, or by the server as a safety net.',
    inputSchema: schema({ minutes: common.minutes, service: common.service, status: { type: 'string', enum: ['open', 'resolved', 'ignored'] } }),
    run: (db, a) => { const ww = win(a); return secretGroups(db, { from: ww.from, to: ww.to, service: ww.service, status: (a.status as string) || null }); },
  },
  {
    name: 'list_attacks',
    description: 'Attacks seen in the app\'s own traffic (0.33.1). kind signin = many failed sign-ins from one address or on one account; scan = a scanner probing for private files or other software (/.env, /wp-admin); injection = input written to be run (SQL, script, path traversal), which is SUSPICIOUS, not proof. severity: critical = it got somewhere (a sign-in succeeded, broken SQL reached the database, a private file was served), warning = a sign-in attack under way, info = nothing came of it (every public server sees scanners). actor is an address or an account pseudonym. unsure = whether anyone got in is NOT known. signInsNotSeen = apps whose sign-ins come without the caller\'s address, where password guessing can\'t be seen: say so rather than calling them safe.',
    inputSchema: schema({ minutes: common.minutes, service: common.service, kind: { type: 'string', enum: ['signin', 'scan', 'injection'] } }),
    run: (db, a) => { const ww = win(a); return { signInsNotSeen: unseenSignIns(db, ww), attacks: attacks(db, { from: ww.from, to: ww.to, service: ww.service, kind: (a.kind as string) || null, limit: 50 }) }; },
  },
  {
    name: 'list_vulnerabilities',
    description: 'Known vulnerabilities (0.33.2) in the packages, and the Node.js version, that running instances have really LOADED, or, for apps in other languages with an SBOM uploaded from CI (0.33.4), that are INSTALLED in the version running (apps[].from says which). kind = npm, pypi, maven, nuget, go or node. One entry per package to upgrade: versions running now, severity, the version that fixes them (upgrade), the apps and environments it runs in and which package loads it (via; empty = the app itself), each advisory (CVE, summary, fixed version, link), what to do, and the issue if one is open. lastCheck null = never checked, and notCovered = apps whose packages are not known: say so rather than calling them safe. Whether the vulnerable part is reached by this app is NOT known.',
    inputSchema: schema({ service: common.service, status: { type: 'string', enum: ['open', 'ignored'] } }),
    run: (db, a) => vulnerabilitiesFor(db, { service: (a.service as string) || null, status: (a.status as string) || null }),
  },
  {
    name: 'get_baseline',
    description: 'What is NORMAL, learned from long-term history (kept far longer than raw data): for a route, job, dependency or the whole service at a given time. thisHour = expected value and normal range (low–high) for calls/hour, failure rate, avg, p50, p95 (and queue wait for jobs) from the same hour on the same weekday in earlier weeks (basis "week") or the same hour on earlier days (basis "day"); basis null means not enough history. last4Weeks = typical numbers over 4 weeks and how last week compares. Call this before calling something slow, busy or unusual.',
    inputSchema: schema({
      kind: { type: 'string', enum: ['http', 'job', 'db', 'http_out', 'function'], description: 'http route (default), job, or a dependency: db (Postgres/MySQL/Redis by system name), http_out (outbound host), function (service method / handler)' },
      name: { type: 'string', description: 'Route or job name ("POST /checkout"), dependency system/host ("redis", "api.stripe.com") or method name. Omit for the whole service.' },
      service: common.service,
      at: { type: 'string', description: 'ISO time to get the baseline for (default now)' },
    }),
    run: (db, a) => {
      const dep: Record<string, string> = { db: 'db', http_out: 'http', function: 'function' };
      const k = String(a.kind || 'http');
      const f = dep[k] ? { series: 'dep' as Series, kind: dep[k], service: a.service || null, name: a.name || null } : { series: 'op' as Series, kind: k, service: a.service || null, name: a.name || null };
      const at = a.at ? Date.parse(String(a.at)) || Date.now() : Date.now();
      return { thisHour: baseline(db, f, at), last4Weeks: typical(db, f, at) };
    },
  },
  {
    name: 'list_anomalies',
    description: 'Anomalies found without rules (each route, job, query, connection pool and app process compared with the same hour on the same weekday), grouped when they happened together. Each group: its members in the order they started (signal, value, usual range, how many times usual, since when), what started first, the links between members with their evidence, and one plain sentence. Detection only: use investigate_anomaly for evidence about why.',
    inputSchema: schema({ minutes: { type: 'number', description: 'Look-back window in minutes (default 360)' }, service: common.service, state: { type: 'string', enum: ['open', 'all'], description: 'open = ongoing only (default all in the window)' } }),
    run: (db, a) => {
      const ww = Q.windowOf({ range: (Number(a.minutes) || 360) * 60000, service: a.service });
      return anomalyGroups(db, ww, { state: a.state === 'open' ? 'open' : undefined }).map((g) => ({
        groupId: g.id, state: g.state, started: new Date(g.started).toISOString(), services: g.services, title: g.title, plain: g.plain,
        members: g.members.map((m) => ({ anomalyId: m.id, signal: m.signal, target: m.target, service: m.service, name: m.name, summary: m.summary, ratio: m.ratio, state: m.state, startedAfterFirstMin: Math.round(m.lagMs / 60000), version: m.version, links: m.links.filter((l) => l.kind !== 'app').map((l) => l.why) })),
      }));
    },
  },
  {
    // 0.30.0
    name: 'list_forecasts',
    description: 'Forecasts: what is heading for a limit before it gets there: an instance running out of memory (heap or container limit), a connection pool whose waits are growing toward a second, an SLO whose error budget runs out at the current burn, an app whose busiest hours approach 90% CPU day after day. Each: when (in, at), how sure (likely or possible), now vs the limit, why (the trend it is based on) and what to do. notYet lists what can\'t be forecast yet and why (too little data, no memory limit known). Use it for "will anything break?", "is something about to run out?", capacity questions, and before a deploy or a weekend.',
    inputSchema: schema({}),
    run: (db) => forecastsForAi(db),
  },
  {
    name: 'get_forecast_investigation',
    description: 'Why a forecast (id from list_forecasts) is heading for its limit, before it gets there, as Markdown: questions answered from the data by rules (memory: one instance or all, since which release, which route it grows with; connection pool: who holds the connections; job backlog: more jobs, fewer workers or slower jobs; AI budget: who spends it, more calls or dearer calls, since when; thread pool; errors), the conclusion, what was ruled out, and numbered facts. When it points at a route or job, fixPrompt says what to change to prevent it.',
    inputSchema: schema({ id: { type: 'number', description: 'From list_forecasts' } }, ['id']),
    run: (db, a) => { const inv = investigateForecast(db, Number(a.id)); return inv ? { markdown: forecastInvestigationMarkdown(inv), summary: inv.summary, fixPrompt: forecastFixPrompt(inv) } : { error: 'No such forecast' }; },
  },
  {
    name: 'investigate_anomaly',
    description: 'The evidence bundle for an anomaly group (groupId from list_anomalies): numbered facts (E1, E2…) built from the data, never guessed. They cover what stands out in the unusual calls (release, instance, environment, tenant, user), which steps of each route got slower per request (spans before vs during, calls per request: an N+1, a pool wait, a slow query), releases and new error groups around it, the links between its members, and sample executions to open. Explain the anomaly from these facts and cite their ids; say what is not supported by them.',
    inputSchema: schema({ groupId: { type: 'number', description: 'From list_anomalies' } }, ['groupId']),
    run: (db, a) => evidence(db, Number(a.groupId)) ?? { error: 'No such anomaly group' },
  },
  {
    name: 'get_investigation',
    description: 'The incident investigation of an anomaly group (groupId from list_anomalies), as Markdown: the most likely cause in one sentence; hypotheses (a release, more traffic, an outbound service, the database, one tenant/user/instance, the code), each validated, ruled out or inconclusive with the facts it rests on; the suspect (the line of the app\'s own code the failing calls throw from, with its source lines, or the step that got slower); and the numbered facts (E1, E2…) with links. Start here for "why is X failing / slow" and before proposing a fix; cite the fact ids. When the suspect is specific enough, fixPrompt says what to fix, where and how to verify it.',
    inputSchema: schema({ groupId: { type: 'number', description: 'From list_anomalies' } }, ['groupId']),
    run: (db, a) => { const inv = investigation(db, Number(a.groupId)); return inv ? { markdown: investigationMarkdown(inv), state: inv.state, summary: inv.summary, fixPrompt: fixPrompt(inv) } : { error: 'No such anomaly group' }; },
  },
  {
    name: 'what_stands_out',
    description: 'For an error group (fingerprint) or an anomaly of a route or job (anomalyId): which values its failing (or slow, or rate-limited) calls share that normal calls of the same routes don\'t, per dimension (release, instance, environment, tenant, user, route), as "value in n of N unusual calls vs m of M normal ones", plus the dimensions checked that did not stand out and why.',
    inputSchema: schema({ fingerprint: { type: 'string' }, anomalyId: { type: 'number' }, minutes: { type: 'number', description: 'For an error: look-back window in minutes (default 1440)' } }),
    run: (db, a) => a.anomalyId ? anomalyStandsOutById(db, Number(a.anomalyId)) ?? { error: 'Not a route or job anomaly' }
      : a.fingerprint ? errorStandsOut(db, Q.windowOf({ range: (Number(a.minutes) || 1440) * 60000 }), String(a.fingerprint)) ?? { error: 'No such error group' }
        : { error: 'Pass fingerprint or anomalyId' },
  },
  {
    name: 'list_databases',
    description: 'The database servers the apps talk to, with their versions as the drivers learned them while connecting (PostgreSQL through pg, MySQL/MariaDB through mysql2, SQL Server through tedious), the apps using each, and the version before (an upgrade or downgrade, and when). Versions aren\'t known for postgres.js, MongoDB or apps over OpenTelemetry.',
    inputSchema: schema({ minutes: { type: 'number' }, service: { type: 'string' } }),
    run: (db, a) => { const w = Q.windowOf({ range: (Number(a.minutes) || 7 * 24 * 60) * 60000, service: a.service }); return databases(db, { from: w.from, to: w.to, service: a.service ? String(a.service) : undefined }); },
  },
  {
    name: 'did_release_fix',
    description: 'Did a release fix an error group? Judged on that release\'s own requests on the routes the error failed on, against its rate before: fixed (none where 3+ were expected), better (far rarer), not_fixed, too_early (with how many more requests would tell) or not_enough_data. Without version: every release of the app since the error began, newest first.',
    inputSchema: schema({ fingerprint: { type: 'string' }, version: { type: 'string' } }, ['fingerprint']),
    run: (db, a) => a.version ? releaseFix(db, String(a.fingerprint), String(a.version)) ?? { error: 'Unknown error group or release' } : releaseFixes(db, String(a.fingerprint)),
  },
  {
    name: 'get_history',
    description: 'Long-term daily history from roll-ups (up to the server\'s history period, usually 400 days; raw data is only kept for days). kind http/job: daily calls, failure rate, avg/p50/p95, plus per-version stats (which release was most stable) and top operations. dependency: one database/host/method by name. errors: daily unhandled errors and the top error groups with days seen and versions. runtime: daily CPU, memory and event-loop delay per service.',
    inputSchema: schema({
      kind: { type: 'string', enum: ['http', 'job', 'dependency', 'errors', 'runtime'], description: 'Default http' },
      days: { type: 'number', description: 'Days to look back (default 30)' },
      name: { type: 'string', description: 'Route/job name, dependency name, or error fingerprint' },
      service: common.service,
    }),
    run: (db, a) => history(db, { kind: (a.kind as HistoryKind) || 'http', service: a.service || null, name: a.name || null, days: Number(a.days) || 30 }),
  },
];

// 0.24.0: features (SQL Server, LLM calls) bring their own tools. 0.28.1: so does Obzerver Plus, once it's loaded
// (addTools); its tools are offered only while the license is valid.
const ALL_TOOLS: Tool[] = [...CORE_TOOLS, ...FEATURES.flatMap((f) => f.tools ?? [])];
const PLUS_TOOLS = new Set<string>();
let plusOn: () => boolean = () => false;
export function addTools(tools: Tool[], plus: boolean, isPlus: () => boolean): void {
  for (const t of tools) if (!ALL_TOOLS.some((x) => x.name === t.name)) { ALL_TOOLS.push(t); if (plus) PLUS_TOOLS.add(t.name); }
  plusOn = isPlus;
}
const tools = (): Tool[] => ALL_TOOLS.filter((t) => !PLUS_TOOLS.has(t.name) || plusOn());
export const mcpToolNames = (): string[] => tools().map((t) => t.name);
/** The same read-only tools, for the in-dashboard assistant. */
export const mcpTools = (): readonly Tool[] => tools();

/** Returns a JSON-RPC response, or null for notifications. */
/** Which plan feature a tool needs. */
const TOOL_FEATURE: Record<string, 'logs' | 'alerts' | 'slos'> = { search_logs: 'logs', list_alerts: 'alerts', list_slos: 'slos' };

export interface McpOptions {
  /** The Usage report, for get_usage. */
  usage?: () => unknown;
  /** Why a plan feature is off, or null when it is on. */
  locked?: (feature: 'logs' | 'alerts' | 'slos') => string | null;
}

/** Runs one tool for MCP or the assistant: plan features first, get_usage from the server's meter. */
export function runTool(db: Db, tool: Tool, args: Args, opts: McpOptions = {}): unknown {
  const need = TOOL_FEATURE[tool.name];
  const lock = need ? opts.locked?.(need) : null;
  if (lock) throw new Error(lock);
  return tool.name === 'get_usage' && opts.usage ? opts.usage() : tool.run(db, args);
}

export function mcpHandler(db: Db, opts: McpOptions = {}): (msg: unknown) => Promise<JsonRpcResponse | null> {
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
          instructions: 'Read-only access to Obzerver telemetry for Express/Fastify services. Typical path: get_overview → get_baseline (what is normal now) → list_operations / list_error_groups → get_operation / get_error_details → get_execution → get_trace. For something unusual: list_anomalies → investigate_anomaly (numbered evidence); for what is about to break: list_forecasts; for an error: what_stands_out and did_release_fix. Nothing can be modified over MCP. ' + DATA_NOTICE,
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: tools().map(({ run: _run, ...t }) => ({ ...t, annotations: { readOnlyHint: true } })) });
      case 'tools/call': {
        const tool = tools().find((t) => t.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`);
        try {
          const raw = runTool(db, tool, (params.arguments as Args) || {}, opts);
          // 0.26.2: telemetry is data. Invisible characters out; a warning after the result when it contains text
          // addressed to an AI (the result itself stays the same JSON, for clients that parse it).
          const sig = scanValue(raw);
          const out = cleanValue(raw);
          const text = typeof out === 'string' ? out : JSON.stringify(out ?? null, null, 1);
          const content = [{ type: 'text', text: text.length > 200000 ? `${text.slice(0, 200000)}\n…(truncated)` : text }];
          if (sig.length) content.push({ type: 'text', text: signalNotice(sig) });
          return reply({ content, isError: false });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  };
}
