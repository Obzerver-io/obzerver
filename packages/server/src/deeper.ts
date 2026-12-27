// 0.31.2: the investigation goes deeper. The seven checks (investigation.ts) always run first; when they leave no clear
// cause, this follows the strongest finding with questions, each answer deciding the next one:
//   the release   → is the version before it affected too? (if so, the release is ruled out)
//   a slower query → more calls per request, or slower calls?
//                    more calls  → since which release? (an N+1 query a release brought in, or the data)
//                    slower calls → slower only in this route, or everywhere it runs? (the database side)
//   SQL Server     → which kind of wait grew? lock waits → who held the locks? → which request was it? → did that route change?
//   0.31.3: pool waits → who holds the connections → since when; a tenant or user flooding → who, on what;
//   a job running twice → since when; a slower LLM provider → everywhere or only here; a starved .NET thread pool.
// Rules in code, no AI, at most MAX_STEPS steps. Every answer is a fact the page can show and the assistant can cite; a
// question with no data to answer it says so instead of guessing.
import type { Db } from './db.js';
import type { Evidence, Fact } from './investigate.js';

export interface DeepStep {
  id: string;
  /** The step whose answer asked this question (null: a finding of the seven checks). */
  after: string | null;
  question: string; answer: string;
  state: 'found' | 'clear' | 'no_data';
  facts: string[]; link?: string;
}
export interface Deeper {
  ran: boolean;
  /** Why it ran, or why it didn't. */
  why: string;
  steps: DeepStep[];
  conclusion: { text: string; confidence: 'high' | 'medium' } | null;
  /** What the steps cleared, in words: "the release 2.1.0". */
  ruledOut: string[];
}
export const MAX_STEPS = 8;

type Win = { from: number; to: number };
type Route = { service: string; name: string; signal: string };
export interface DeeperInput {
  ev: Evidence; routes: Route[]; w: Win; before: Win; failingGroup: boolean;
  recentRelease: { service: string; version: string; first: number } | undefined;
  releaseState: 'validated' | 'invalidated' | 'inconclusive' | null;
  databaseValidated: boolean;
  /** 0.31.3: traffic went up (the load hypothesis held). */
  loadValidated?: boolean;
  fact: (kind: Fact['kind'], text: string, link?: string) => string;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const pct = (v: number) => `${v < 0.1 && v > 0 ? r1(v * 100) : Math.round(v * 100)}%`;
const fmtMs = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : r1(v)} ms`);
const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const opLink = (service: string, name: string) => `/operations/http/${encodeURIComponent(service)}/${encodeURIComponent(name)}`;

/** SQL Server wait types by what they mean. */
const WAIT_KIND: Array<{ kind: 'lock' | 'io' | 'cpu' | 'memory' | 'network'; label: string; test: RegExp }> = [
  { kind: 'lock', label: 'lock waits', test: /^LCK_M_/ },
  { kind: 'io', label: 'disk waits', test: /^(PAGEIOLATCH_|WRITELOG|IO_COMPLETION|ASYNC_IO_COMPLETION)/ },
  { kind: 'cpu', label: 'CPU waits', test: /^(SOS_SCHEDULER_YIELD|CXPACKET|CXCONSUMER|THREADPOOL)/ },
  { kind: 'memory', label: 'memory grant waits', test: /^(RESOURCE_SEMAPHORE|CMEMTHREAD)/ },
  { kind: 'network', label: 'waits on the app reading results', test: /^ASYNC_NETWORK_IO/ },
];

/** 0.31.3: per route, how long a request holds a database connection (its first to its last database call), and how much in all. */
export function connectionHolds(db: Db, svcs: string[], win: Win) {
  const inSvc = svcs.map(() => '?').join(', ');
  const per = new Map<string, { service: string; name: string; held: number; n: number }>();
  for (const r of db.all<{ service: string; name: string; a: number; z: number }>(
    `SELECT t.service, t.name, MIN(s.start) a, MAX(s.start + s.duration) z FROM spans s JOIN traces t ON t.id = s.trace_row
     WHERE s.kind IN ('db', 'orm') AND t.sampled = 1 AND t.service IN (${inSvc}) AND t.ts >= ? AND t.ts <= ? GROUP BY t.id`, ...svcs, win.from, win.to)) {
    const k = `${r.service}\u0000${r.name}`;
    const e = per.get(k) ?? { service: r.service, name: r.name, held: 0, n: 0 };
    e.held += Math.max(0, r.z - r.a); e.n++; per.set(k, e);
  }
  const calls = new Map(db.all<{ service: string; name: string; n: number }>(`SELECT service, name, COUNT(*) n FROM traces WHERE service IN (${inSvc}) AND ts >= ? AND ts <= ? GROUP BY service, name`, ...svcs, win.from, win.to).map((c) => [`${c.service}\u0000${c.name}`, c.n]));
  return [...per.entries()].map(([k, e]) => ({ ...e, avg: e.held / e.n, total: (e.held / e.n) * (calls.get(k) ?? e.n), calls: calls.get(k) ?? e.n }));
}

/** 0.31.3: how long one route holds a connection per request, per version, oldest version first (5+ requests each). */
export function holdsByVersion(db: Db, service: string, name: string, win: Win): Array<[string, { first: number; held: number; n: number }]> {
  const pv = db.all<{ version: string; first: number; a: number; z: number }>(
    `SELECT t.version, MIN(t.ts) first, MIN(s.start) a, MAX(s.start + s.duration) z FROM spans s JOIN traces t ON t.id = s.trace_row
     WHERE s.kind IN ('db', 'orm') AND t.sampled = 1 AND t.service = ? AND t.name = ? AND t.ts >= ? AND t.ts <= ? AND t.version IS NOT NULL GROUP BY t.id`,
    service, name, win.from, win.to);
  const byV = new Map<string, { first: number; held: number; n: number }>();
  for (const r of pv) { const e = byV.get(r.version) ?? { first: r.first, held: 0, n: 0 }; e.first = Math.min(e.first, r.first); e.held += r.z - r.a; e.n++; byV.set(r.version, e); }
  return [...byV.entries()].filter(([, e]) => e.n >= 5).sort((a, b) => a[1].first - b[1].first);
}

/** Jobs that started on two or more instances within a minute. `rows` must be ordered by name, then ts.
 *  One pass: comparing every run with every other one froze the server for minutes on busy job queues. */
export function doubleRuns(rows: Array<{ name: string; service: string; instance: string | null; ts: number }>) {
  const out: Array<{ name: string; service: string; ts: number; instances: string[] }> = [];
  // For each run, the next one of the same job on another (known) instance, or -1.
  const other = new Int32Array(rows.length).fill(-1);
  let known = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (known >= 0 && rows[known].name !== rows[i].name) known = -1;
    if (known >= 0) other[i] = rows[known].instance !== rows[i].instance ? known : other[known];
    if (rows[i].instance) known = i;
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], j = other[i], last = out[out.length - 1];
    if (j < 0 || rows[j].ts - r.ts > 60000) continue;
    if (last && last.name === r.name && r.ts - last.ts <= 60000) continue;
    const instances = [r.instance ?? '?'];
    for (let k = j; k < rows.length && rows[k].name === r.name && rows[k].ts - r.ts <= 60000; k++) {
      const inst = rows[k].instance;
      if (inst && inst !== r.instance) instances.push(inst);
    }
    out.push({ name: r.name, service: r.service, ts: r.ts, instances });
  }
  return out;
}

export function deeper(db: Db, x: DeeperInput, explained: boolean): Deeper {
  if (explained) return { ran: false, why: 'The seven checks found a clear cause.', steps: [], conclusion: null, ruledOut: [] };
  const steps: DeepStep[] = [];
  const ruledOut: string[] = [];
  let conclusion: Deeper['conclusion'] = null;
  const conclude = (text: string, confidence: 'high' | 'medium') => { if (!conclusion || (confidence === 'high' && conclusion.confidence !== 'high')) conclusion = { text, confidence }; };
  const step = (after: string | null, question: string, state: DeepStep['state'], answer: string, kind: Fact['kind'] = 'step', link?: string): string | null => {
    if (steps.length >= MAX_STEPS) return null;
    const id = `D${steps.length + 1}`;
    const facts = state === 'no_data' ? [] : [x.fact(kind, `${question} ${answer}`, link)];
    steps.push({ id, after, question, answer, state, facts, ...(link ? { link } : {}) });
    return id;
  };

  // ---- the release: is the version before it affected too?
  if (x.recentRelease && x.releaseState !== 'validated' && x.routes.length) {
    const v = x.recentRelease.version;
    const per = db.all<{ version: string; n: number; f: number; d: number }>(
      `SELECT version, COUNT(*) n, SUM(failed) f, AVG(duration) d FROM traces WHERE ${x.routes.map(() => '(service = ? AND name = ?)').join(' OR ')}
       AND ts >= ? AND ts <= ? AND version IS NOT NULL GROUP BY version`, ...x.routes.flatMap((r) => [r.service, r.name]), x.w.from, x.w.to);
    const cur = per.find((p) => p.version === v);
    const old = per.filter((p) => p.version !== v).sort((a, b) => b.n - a.n)[0];
    const q = old ? `Is ${old.version}, which served alongside ${v}, affected too?` : `Is another version affected too?`;
    // One version served it all: nothing to compare, and nothing worth a step on the page.
    if (cur && old && cur.n >= 10 && old.n >= 10) {
      const a = x.failingGroup ? cur.f / cur.n : cur.d, b = x.failingGroup ? old.f / old.n : old.d;
      const say = (p: typeof cur) => (x.failingGroup ? `${pct(p.f / p.n)} of calls fail on ${p.version} (${p.n} calls)` : `${fmtMs(p.d)} on average on ${p.version} (${p.n} calls)`);
      if (a >= 2 * b && (x.failingGroup ? a - b >= 0.05 : a - b >= 50)) {
        step(null, q, 'found', `No: ${say(cur)}, ${say(old)}. It is ${v}.`, 'release', '/releases');
        conclude(`The release ${v}: during the same minutes, ${say(cur)} and ${say(old)}.`, 'high');
      } else if (a <= 1.5 * b + (x.failingGroup ? 0.02 : 20)) {
        step(null, q, 'clear', `Yes: ${say(cur)}, ${say(old)}. Both versions are hit alike, so the release did not cause it.`, 'release', '/releases');
        ruledOut.push(`the release ${v}`);
      } else {
        step(null, q, 'clear', `Somewhat more on ${v}: ${say(cur)}, ${say(old)}. Not enough to blame the release.`, 'release', '/releases');
      }
    }
  }

  // ---- the database: follow the step that added the most time.
  const dbSteps = x.ev.steps.flatMap((s) => s.changes.filter((c) => c.kind === 'db' || c.kind === 'orm').map((c) => ({ ...c, route: s.route, service: s.service }))).sort((a, b) => b.addedMs - a.addedMs);
  const top = dbSteps[0];
  if (top && steps.length < MAX_STEPS) {
    const name = short(top.name);
    const more = top.before.perRequest > 0 && top.during.perRequest >= 2 * top.before.perRequest;
    const slower = top.before.msPerCall > 0 && top.during.msPerCall >= 2 * top.before.msPerCall;
    const q1 = `"${name}" takes ${fmtMs(top.addedMs)} more per request in ${top.route}: more calls, or slower calls?`;
    if (more) {
      const s1 = step(null, q1, 'found', `More calls: ${r1(top.during.perRequest)} per request now, ${r1(top.before.perRequest)} before, each about as fast. The same query in a loop.`, 'step', opLink(top.service, top.route));
      // Since which release? Calls per request of that query, per version, over both windows.
      const pv = db.all<{ version: string; first: number; reqs: number; calls: number }>(
        `SELECT t.version, MIN(t.ts) first, COUNT(DISTINCT t.id) reqs, SUM(CASE WHEN s.name = ? THEN MAX(s."count", 1) ELSE 0 END) calls
         FROM traces t LEFT JOIN spans s ON s.trace_row = t.id
         WHERE t.service = ? AND t.name = ? AND t.sampled = 1 AND t.ts >= ? AND t.ts <= ? AND t.version IS NOT NULL GROUP BY t.version ORDER BY first`,
        top.name, top.service, top.route, x.before.from, x.w.to).filter((p) => p.reqs >= 5);
      const q2 = 'Since which release?';
      let jump: { v: string; prev: string; a: number; b: number } | null = null;
      for (let i = 1; i < pv.length; i++) {
        const a = pv[i].calls / pv[i].reqs, b = pv[i - 1].calls / pv[i - 1].reqs;
        if (b > 0 && a >= 2 * b) { jump = { v: pv[i].version, prev: pv[i - 1].version, a, b }; break; }
      }
      if (jump) {
        step(s1, q2, 'found', `${jump.v}: ${r1(jump.a)} calls per request on it, ${r1(jump.b)} on ${jump.prev}.`, 'release', '/releases');
        conclude(`An N+1 query that ${jump.v} brought in: ${top.route} runs "${name}" ${r1(jump.a)} times per request on it, ${r1(jump.b)} on ${jump.prev}.`, 'high');
      } else if (pv.length >= 2) {
        step(s1, q2, 'clear', `None: every version runs it as often per request, so the extra calls come from the data (more items per request), not a release.`);
        if (ruledOut.indexOf('a release') < 0) ruledOut.push('a release (for the extra calls)');
        conclude(`More data per request: ${top.route} runs "${name}" ${r1(top.during.perRequest)} times per request now, ${r1(top.before.perRequest)} before, on the same code.`, 'medium');
      } else {
        step(s1, q2, 'no_data', 'Only one version ran in this time, so there is no release to compare.');
        conclude(`${top.route} runs "${name}" ${r1(top.during.perRequest)} times per request now, ${r1(top.before.perRequest)} before.`, 'medium');
      }
    } else if (slower) {
      const s1 = step(null, q1, 'found', `Slower calls: ${fmtMs(top.during.msPerCall)} each now, ${fmtMs(top.before.msPerCall)} before, as many per request.`, 'step', opLink(top.service, top.route));
      // Slower only here, or for every route that runs it?
      const elsewhere = (win: Win) => db.get<{ n: number | null; ms: number | null }>(
        `SELECT SUM(MAX(s."count", 1)) n, SUM(s.self) ms FROM spans s JOIN traces t ON t.id = s.trace_row
         WHERE s.name = ? AND NOT (t.service = ? AND t.name = ?) AND t.ts >= ? AND t.ts <= ?`, top.name, top.service, top.route, win.from, win.to)!;
      const eb = elsewhere(x.before), ed = elsewhere(x.w);
      const q2 = 'Slower only in this route, or everywhere it runs?';
      if ((eb.n ?? 0) >= 5 && (ed.n ?? 0) >= 5) {
        const b = (eb.ms ?? 0) / eb.n!, d = (ed.ms ?? 0) / ed.n!;
        if (d >= 1.5 * b && d - b >= 5) {
          step(s1, q2, 'found', `Everywhere: other routes wait ${fmtMs(d)} for it too, ${fmtMs(b)} before. The database answers it slower.`);
          conclude(`The database answers "${name}" slower for every route that runs it: ${fmtMs(top.during.msPerCall)} a call, ${fmtMs(top.before.msPerCall)} before.`, 'medium');
        } else {
          step(s1, q2, 'found', `Only here: other routes still get it in ${fmtMs(d)} (${fmtMs(b)} before). What ${top.route} passes to it changed: other parameters, or more rows.`);
          conclude(`"${name}" is slower only in ${top.route}: ${fmtMs(top.during.msPerCall)} a call there, ${fmtMs(d)} elsewhere. Look at what this route passes to it.`, 'medium');
        }
      } else step(s1, q2, 'no_data', 'No other route runs it, so there is nothing to compare with.');
    }
  }

  // ---- SQL Server: which kind of wait grew, and who held the locks.
  let servers: Array<{ id: string; name: string }> = [];
  try { servers = db.all<{ id: string; name: string }>('SELECT id, name FROM mssql_servers'); } catch { /* no SQL Server monitoring */ }
  if (x.databaseValidated && servers.length && steps.length < MAX_STEPS) {
    const mins = (win: Win) => Math.max(1, (win.to - win.from) / 60000);
    const byKind = (win: Win) => {
      const m = new Map<string, number>();
      for (const r of db.all<{ wait_type: string; ms: number }>("SELECT wait_type, SUM(wait_ms) ms FROM mssql_waits WHERE ts >= ? AND ts <= ? AND wait_type != '' GROUP BY wait_type", win.from, win.to)) {
        const k = WAIT_KIND.find((w) => w.test.test(r.wait_type));
        if (k) m.set(k.kind, (m.get(k.kind) ?? 0) + r.ms / mins(win));
      }
      return m;
    };
    const wb = byKind(x.before), wd = byKind(x.w);
    const grew = WAIT_KIND.map((k) => ({ ...k, b: wb.get(k.kind) ?? 0, d: wd.get(k.kind) ?? 0 })).filter((k) => k.d >= 2 * k.b && k.d - k.b >= 1000).sort((a, b) => b.d - b.b - (a.d - a.b))[0];
    const blocks = db.all<{ server: string; head_session: number; head_statement: string | null; head_req_start: number | null; head_program: string | null; head_host: string | null; blocked_max: number; wait_total_ms: number }>(
      'SELECT server, head_session, head_statement, head_req_start, head_program, head_host, blocked_max, wait_total_ms FROM mssql_blocking WHERE ts <= ? AND COALESCE(ended, last_seen) >= ? ORDER BY wait_total_ms DESC, wait_max_ms DESC LIMIT 1', x.w.to, x.w.from);
    const q1 = 'Which kind of SQL Server wait grew?';
    let s1: string | null = null;
    if (grew) s1 = step(null, q1, 'found', `${grew.label[0].toUpperCase()}${grew.label.slice(1)}: ${fmtMs(grew.d)} per minute during it, ${fmtMs(grew.b)} before.`, 'database', '/sqlserver?tab=waits');
    else if (blocks.length) s1 = step(null, q1, 'found', 'Sessions were blocked during it.', 'database', '/sqlserver?tab=blocking');
    else step(null, q1, 'no_data', 'The wait stats show no kind of wait that grew enough to explain it.');
    if (s1 && (grew?.kind === 'lock' || (!grew && blocks.length))) {
      const b = blocks[0];
      if (!b) step(s1, 'Who held the locks?', 'no_data', 'No blocking chain was captured in this time.');
      else {
        const stmt = b.head_statement ? `"${short(b.head_statement)}"` : 'a statement it no longer showed';
        // Which request was it? The app's database spans carry the session id (SPID) they ran on.
        const linked = b.head_req_start != null ? db.get<{ id: number; service: string; name: string }>(
          `SELECT t.id, t.service, t.name FROM spans s JOIN traces t ON t.id = s.trace_row WHERE s.session_id = ? AND s.ts BETWEEN ? AND ? AND s.kind = 'db'
           ORDER BY ABS(s.ts + COALESCE(s.start, 0) - ?) LIMIT 1`, b.head_session, b.head_req_start - 3000, b.head_req_start + 3000, b.head_req_start) : undefined;
        const s2 = step(s1, 'Who held the locks?', 'found', `Session ${b.head_session}, running ${stmt}, held up ${b.blocked_max} session${b.blocked_max === 1 ? '' : 's'}.`, 'database', '/sqlserver?tab=blocking');
        if (!linked) {
          step(s2, 'Which request was it?', 'no_data', `No traced request matched session ${b.head_session}${b.head_program ? ` (${b.head_program}${b.head_host ? ` on ${b.head_host}` : ''})` : ''}: it may be a job, a script or another app.`);
          conclude(`Session ${b.head_session}, running ${stmt}, blocked the others${b.head_program ? ` (${b.head_program})` : ''}.`, 'medium');
        } else {
          const s3 = step(s2, 'Which request was it?', 'found', `${linked.name} (${linked.service}).`, 'database', `/executions/${linked.id}`);
          // Did that route change? How often it ran, before vs during.
          const runs = (win: Win) => db.get<{ n: number }>('SELECT COUNT(*) n FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ?', linked.service, linked.name, win.from, win.to)!.n / mins(win);
          const rb = runs(x.before), rd = runs(x.w);
          if (rb > 0 && rd >= 2 * rb) {
            step(s3, `Did ${linked.name} change?`, 'found', `It runs ${r1(rd / rb)}× as often: ${r1(rd)} per minute, ${r1(rb)} before.`, 'load', opLink(linked.service, linked.name));
            conclude(`${linked.name} holds locks that block the others, and it runs ${r1(rd / rb)}× as often as before (${r1(rb)} → ${r1(rd)} per minute).`, 'high');
          } else {
            step(s3, `Did ${linked.name} change?`, 'clear', `It runs as often as before (${r1(rb)} → ${r1(rd)} per minute): each run holds its locks longer.`, 'load', opLink(linked.service, linked.name));
            conclude(`${linked.name} holds locks that block the others: ${stmt} keeps them longer than before.`, 'high');
          }
        }
      }
    } else if (grew && grew.kind !== 'lock') {
      conclude({ io: 'SQL Server waits on its disk: reads and writes take longer.', cpu: 'SQL Server is short of CPU: queries wait for a scheduler.', memory: 'SQL Server is short of memory for queries: they wait for a memory grant.', network: 'SQL Server waits on the app to read its results: large result sets, or a busy app.' }[grew.kind as 'io' | 'cpu' | 'memory' | 'network'], 'medium');
    }
  }

  const svcs = [...new Set(x.routes.map((r) => r.service))];
  const inSvc = svcs.map(() => '?').join(', ');
  const mins = (win: Win) => Math.max(1, (win.to - win.from) / 60000);

  // ---- 0.31.3: pool waits → who holds the connections?
  const pool = x.ev.steps.flatMap((st) => st.changes.filter((c) => c.kind === 'pool').map((c) => ({ ...c, route: st.route, service: st.service }))).sort((a, b) => b.addedMs - a.addedMs)[0];
  if (pool && svcs.length && steps.length < MAX_STEPS) {
    // A connection is held from a request's first database call to the end of its last one.
    const holds = (win: Win) => connectionHolds(db, svcs, win);
    const hd = holds(x.w), hb = holds(x.before);
    const all = hd.reduce((a, r) => a + r.total, 0);
    const top = hd.sort((a, b) => b.total - a.total)[0];
    const q1 = `Requests in ${pool.route} wait ${fmtMs(pool.during.msPerCall)} for a database connection: who holds the connections?`;
    if (!top || all <= 0) step(null, q1, 'no_data', 'No database calls were sampled in this time, so who held the connections is unknown.');
    else {
      const share = top.total / all;
      const was = hb.find((r) => r.service === top.service && r.name === top.name);
      const s1 = step(null, q1, share >= 0.3 ? 'found' : 'clear',
        `${top.name} holds one ${fmtMs(top.avg)} per request${was ? ` (${fmtMs(was.avg)} before)` : ''}: ${pct(share)} of all connection time.`, 'database', opLink(top.service, top.name));
      if (share >= 0.3) {
        const longer = was && top.avg >= 2 * was.avg && top.avg - was.avg >= 50;
        const moreRuns = was && top.calls / mins(x.w) >= 2 * (was.calls / mins(x.before));
        if (longer) {
          // Since which release does it hold them longer?
          const vs = holdsByVersion(db, top.service, top.name, { from: x.before.from, to: x.w.to });
          let jump: string | null = null;
          for (let i = 1; i < vs.length; i++) if (vs[i][1].held / vs[i][1].n >= 2 * (vs[i - 1][1].held / vs[i - 1][1].n)) { jump = `${vs[i][0]}: ${fmtMs(vs[i][1].held / vs[i][1].n)} a request, ${fmtMs(vs[i - 1][1].held / vs[i - 1][1].n)} on ${vs[i - 1][0]}`; conclude(`${top.name} holds a database connection ${fmtMs(top.avg)} per request since ${vs[i][0]} (${fmtMs(vs[i - 1][1].held / vs[i - 1][1].n)} on ${vs[i - 1][0]}), ${pct(share)} of all connection time: the pool runs out.`, 'high'); break; }
          if (jump) step(s1, 'Since which release does it hold them longer?', 'found', `${jump}.`, 'release', '/releases');
          else {
            step(s1, 'Since which release does it hold them longer?', vs.length >= 2 ? 'clear' : 'no_data', vs.length >= 2 ? 'Every version holds them about as long: what it does with them takes longer (slower queries, or a call made while a connection is open).' : 'Only one version ran in this time.');
            conclude(`${top.name} holds a database connection ${fmtMs(top.avg)} per request (${fmtMs(was!.avg)} before), ${pct(share)} of all connection time: the pool runs out.`, 'high');
          }
        } else if (moreRuns) {
          step(s1, `Does ${top.name} run more often?`, 'found', `Yes: ${r1(top.calls / mins(x.w))} per minute, ${r1(was!.calls / mins(x.before))} before.`, 'load', opLink(top.service, top.name));
          conclude(`${top.name} runs ${r1((top.calls / mins(x.w)) / (was!.calls / mins(x.before)))}× as often and holds a connection ${fmtMs(top.avg)} each time: ${pct(share)} of all connection time, so the pool runs out.`, 'high');
        } else conclude(`${top.name} holds the most connection time: ${fmtMs(top.avg)} per request, ${pct(share)} of the total.`, 'medium');
      }
    }
  }

  // ---- 0.31.3: one tenant or user flooding the system.
  if (svcs.length && steps.length < MAX_STEPS && (x.loadValidated || !conclusion)) {
    for (const col of ['tenant_id', 'user_id'] as const) {
      const share = (win: Win) => {
        const rows = db.all<{ k: string | null; n: number }>(`SELECT ${col} k, COUNT(*) n FROM traces WHERE service IN (${inSvc}) AND ts >= ? AND ts <= ? GROUP BY ${col}`, ...svcs, win.from, win.to);
        const total = rows.reduce((a, r) => a + r.n, 0);
        return { total, rows: rows.filter((r) => r.k).map((r) => ({ k: r.k!, n: r.n, share: total ? r.n / total : 0 })) };
      };
      const d = share(x.w), b = share(x.before);
      if (!d.rows.length) continue;
      const big = d.rows.sort((p, q) => q.n - p.n)[0];
      const was = b.rows.find((r) => r.k === big.k)?.share ?? 0;
      const who = col === 'tenant_id' ? 'tenant' : 'user';
      const q = `Is one ${who} flooding the system?`;
      if (big.share >= 0.3 && big.share >= 3 * Math.max(was, 0.01) && big.n >= 30) {
        const s1 = step(null, q, 'found', `Yes: ${big.k} makes ${pct(big.share)} of the calls, ${pct(was)} before (${big.n} calls).`, 'load', col === 'tenant_id' ? `/tenants/${encodeURIComponent(big.k)}` : `/users/${encodeURIComponent(big.k)}`);
        const on = db.get<{ name: string; n: number; u: string | null }>(
          `SELECT name, COUNT(*) n, ${col === 'tenant_id' ? 'MAX(user_id)' : 'NULL'} u FROM traces WHERE service IN (${inSvc}) AND ${col} = ? AND ts >= ? AND ts <= ? GROUP BY name ORDER BY n DESC LIMIT 1`, ...svcs, big.k, x.w.from, x.w.to);
        if (on) {
          const by = col === 'tenant_id' ? db.get<{ u: string | null; n: number }>(`SELECT user_id u, COUNT(*) n FROM traces WHERE service IN (${inSvc}) AND tenant_id = ? AND ts >= ? AND ts <= ? GROUP BY user_id ORDER BY n DESC LIMIT 1`, ...svcs, big.k, x.w.from, x.w.to) : undefined;
          const one = by && by.u && by.n >= 0.6 * big.n;
          step(s1, 'On what?', 'found', `Mostly ${on.name} (${pct(on.n / big.n)} of ${big.k}'s calls)${one ? `, nearly all from one user, ${by!.u}` : ''}.`, 'load', opLink(svcs[0], on.name));
          conclude(`${who === 'tenant' ? 'The tenant' : 'The user'} ${big.k} floods the system: ${pct(big.share)} of the calls (${pct(was)} before), mostly ${on.name}${one ? `, nearly all from ${by!.u}` : ''}.`, 'high');
        }
        break;
      } else if (col === 'tenant_id' && x.loadValidated) {
        step(null, q, 'clear', `No: the biggest, ${big.k}, makes ${pct(big.share)} of the calls (${pct(was)} before). The growth is spread out.`);
        break;
      }
    }
  }

  // ---- 0.31.3: a job that runs twice (one run per instance, after a scale-up).
  if (steps.length < MAX_STEPS && (x.loadValidated || x.databaseValidated || !conclusion)) {
    const runs = (win: Win) => db.all<{ name: string; service: string; instance: string | null; ts: number }>("SELECT name, service, instance, ts FROM traces WHERE kind = 'job' AND ts >= ? AND ts <= ? ORDER BY name, ts", win.from, win.to);
    const doubles = doubleRuns;
    const dd = doubles(runs(x.w)), db0 = doubles(runs(x.before));
    const dup = dd.find((d) => !db0.some((b) => b.name === d.name));
    if (dup) {
      const at = new Date(dup.ts).toISOString().slice(11, 16);
      const s1 = step(null, `Did a scheduled job run more than once?`, 'found', `Yes: ${dup.name} started on ${dup.instances.length} instances at ${at} UTC (${dup.instances.join(', ')}).`, 'load', `/operations/job/${encodeURIComponent(dup.service)}/${encodeURIComponent(dup.name)}`);
      // Since when? The newest of those instances' first appearance.
      const firsts = dup.instances.map((i) => db.get<{ f: number | null }>('SELECT MIN(ts) f FROM traces WHERE instance = ?', i)?.f ?? 0);
      const newest = Math.max(...firsts);
      const newInst = dup.instances[firsts.indexOf(newest)];
      step(s1, 'Since when?', 'found', `Since ${new Date(newest).toISOString().slice(0, 16).replace('T', ' ')} UTC, when ${newInst} first appeared: each instance runs its own schedule.`, 'load');
      conclude(`${dup.name} runs once per instance: ${dup.instances.length} runs at ${at} UTC since ${newInst} came up. Run scheduled jobs on one instance only (a lock or a leader).`, 'high');
    }
  }

  // ---- 0.31.3: a slower LLM provider.
  if (x.routes.length && steps.length < MAX_STEPS) {
    const ops = x.routes.map((r) => r.name);
    const q = (win: Win, here: boolean) => db.all<{ provider: string; n: number; d: number; tok: number | null; rl: number }>(
      `SELECT provider, COUNT(*) n, AVG(duration) d, AVG(input_tokens) tok, SUM(status = 429) rl FROM llm_calls WHERE ts >= ? AND ts <= ? AND provider IS NOT NULL
       AND ${here ? '' : 'NOT '}(operation IN (${ops.map(() => '?').join(', ')})) GROUP BY provider`, win.from, win.to, ...ops);
    let hd: ReturnType<typeof q> = [], hb: ReturnType<typeof q> = [];
    try { hd = q(x.w, true); hb = q(x.before, true); } catch { /* no LLM data */ }
    const slow = hd.map((r) => ({ ...r, b: hb.find((p) => p.provider === r.provider) })).filter((r) => r.b && r.n >= 5 && r.d >= 1.5 * r.b.d && r.d - r.b.d >= 500).sort((a, b) => b.d - b.b!.d - (a.d - a.b!.d))[0];
    if (slow) {
      const s1 = step(null, `Did the AI calls in ${x.routes[0].name} get slower?`, 'found', `Yes: calls to ${slow.provider} take ${fmtMs(slow.d)}, ${fmtMs(slow.b!.d)} before${slow.rl ? `; ${slow.rl} hit its rate limit` : ''}.`, 'step', '/llm');
      const od = q(x.w, false).find((r) => r.provider === slow.provider), ob = q(x.before, false).find((r) => r.provider === slow.provider);
      if (od && ob && od.n >= 5) {
        if (od.d >= 1.5 * ob.d) {
          step(s1, 'Slower everywhere, or only here?', 'found', `Everywhere: ${slow.provider} answers other routes in ${fmtMs(od.d)} too (${fmtMs(ob.d)} before).`, 'dependency', '/llm');
          conclude(`${slow.provider} got slower for every route: ${fmtMs(slow.d)} a call, ${fmtMs(slow.b!.d)} before. It is the provider, not your code.`, 'high');
        } else {
          const more = slow.tok && slow.b!.tok && slow.tok >= 1.5 * slow.b!.tok;
          step(s1, 'Slower everywhere, or only here?', 'found', `Only here: other routes still get ${slow.provider} in ${fmtMs(od.d)}.${more ? ` This route sends more text: ${Math.round(slow.tok!)} input tokens a call, ${Math.round(slow.b!.tok!)} before.` : ''}`, 'step', '/llm');
          conclude(more ? `${x.routes[0].name} sends ${slow.provider} more text: ${Math.round(slow.tok!)} input tokens a call (${Math.round(slow.b!.tok!)} before), so each call takes ${fmtMs(slow.d)}.` : `Calls to ${slow.provider} from ${x.routes[0].name} got slower (${fmtMs(slow.d)}, ${fmtMs(slow.b!.d)} before) while other routes did not.`, more ? 'high' : 'medium');
        }
      } else {
        step(s1, 'Slower everywhere, or only here?', 'no_data', `No other route calls ${slow.provider}, so there is nothing to compare with.`);
        conclude(`Calls to ${slow.provider} got slower: ${fmtMs(slow.d)}, ${fmtMs(slow.b!.d)} before.`, 'medium');
      }
    }
  }

  // ---- 0.31.3: a starved .NET thread pool.
  if (svcs.length && steps.length < MAX_STEPS) {
    const tp = (win: Win) => db.get<{ q: number | null; t: number | null; n: number }>(`SELECT AVG(tp_queue) q, AVG(tp_threads) t, COUNT(tp_queue) n FROM runtime WHERE service IN (${inSvc}) AND ts >= ? AND ts <= ?`, ...svcs, win.from, win.to);
    let d: ReturnType<typeof tp>, b: ReturnType<typeof tp>;
    try { d = tp(x.w); b = tp(x.before); } catch { d = undefined; b = undefined; }
    if (d && d.n && d.q != null && d.q >= 10 && d.q >= 3 * Math.max(b?.q ?? 0, 1)) {
      const s1 = step(null, 'Is the .NET thread pool starved?', 'found', `Yes: ${Math.round(d.q)} work items wait for a thread on average (${Math.round(b?.q ?? 0)} before)${d.t != null && b?.t != null ? `, and threads grew from ${Math.round(b.t)} to ${Math.round(d.t)}` : ''}.`, 'runtime', '/profiler');
      // Since which release? The version the services ran when the queue first grew.
      const first = db.get<{ ts: number | null }>(`SELECT MIN(ts) ts FROM runtime WHERE service IN (${inSvc}) AND tp_queue >= ? AND ts >= ?`, ...svcs, Math.max(10, d.q / 3), x.before.from);
      const ver = first?.ts ? db.get<{ version: string | null; since: number | null }>(`SELECT version, (SELECT MIN(ts) FROM traces t2 WHERE t2.version = traces.version AND t2.service = traces.service) since FROM traces WHERE service IN (${inSvc}) AND ts <= ? AND version IS NOT NULL ORDER BY ts DESC LIMIT 1`, ...svcs, first.ts) : undefined;
      const tied = ver?.version && ver.since != null && first?.ts != null && first.ts - ver.since <= 2 * 3600000;
      step(s1, 'Since which release?', tied ? 'found' : 'clear', tied ? `${ver!.version}: the queue grew within ${Math.max(1, Math.round((first!.ts! - ver!.since!) / 60000))} min of it starting.` : `The queue grew on a version that had run fine before, so not a release.`, 'release', '/releases');
      conclude(`The .NET thread pool is starved: ${Math.round(d.q)} work items wait for a thread${tied ? ` since ${ver!.version}` : ''}. Something blocks threads: usually sync-over-async (.Result, .Wait()) or blocking I/O.`, tied ? 'high' : 'medium');
    }
  }

  const why = steps.length ? 'The seven checks left no clear cause (or pointed only at the database or at more traffic), so the investigation followed the strongest finding.' : 'The seven checks left no clear cause, and no finding had a deeper question to follow.';
  return { ran: true, why, steps, conclusion, ruledOut };
}
