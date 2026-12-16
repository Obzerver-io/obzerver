// 0.31.2: the investigation goes deeper. The seven checks (investigation.ts) always run first; when they leave no clear
// cause, this follows the strongest finding with questions, each answer deciding the next one:
//   the release   → is the version before it affected too? (if so, the release is ruled out)
//   a slower query → more calls per request, or slower calls?
//                    more calls  → since which release? (an N+1 query a release brought in, or the data)
//                    slower calls → slower only in this route, or everywhere it runs? (the database side)
//   SQL Server     → which kind of wait grew? lock waits → who held the locks? → which request was it? → did that route change?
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

  const why = steps.length ? 'The seven checks left no clear cause (or pointed only at the database), so the investigation followed the strongest finding.' : 'The seven checks left no clear cause, and no finding had a deeper question to follow.';
  return { ran: true, why, steps, conclusion, ruledOut };
}
