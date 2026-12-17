// 0.26.0: the incident investigation. From the evidence bundle of an anomaly group (investigate.ts) to a verdict a
// person can act on, in six checks, all computed from the data (no AI needed, nothing guessed):
//   1. What is unusual: the anomaly group (anomalies.ts, correlate.ts).
//   2. The last release: which release started serving around it, and whether the unusual calls share it.
//   3. Failing vs OK calls: what the unusual calls share that normal ones don't (route, tenant, instance, user).
//   4. The database: slower queries and pool waits per request, SQL Server waits, blocking and deadlocks, before vs during.
//   5. Outbound services: per host, failures and time per call, before vs during.
//   7. The runtime (0.26.3): thread pool starvation, event loop delay, GC, CPU, restarts and recycles.
//   6. The suspect: the line of the app's own code that the failing calls go through and OK ones don't, or the step
//      that got slower.
// Each check feeds hypotheses (release, load, dependency, database, data, code), each validated, ruled out or
// inconclusive, citing the numbered facts (E1, E2…). Ruled-out ones are shown too: "the database was normal" saves
// as much time as the answer.
import type { Db } from './db.js';
import { evidence, type Evidence, type Fact } from './investigate.js';
import { deeper, type Deeper } from './deeper.js';
import { DATA_NOTICE, cleanInvisible, cleanValue, fence, inlineCode, injectionSignals, signalNotice, type InjectionSignal } from './untrusted.js';

const r1 = (v: number) => Math.round(v * 10) / 10;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const fmtMs = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : r1(v)} ms`);
const ago = (ms: number) => { const m = Math.round(Math.abs(ms) / 60000); return m < 1 ? 'less than a minute' : m < 120 ? `${m} min` : `${Math.round(m / 60)} h`; };

export type HypothesisKind = 'release' | 'load' | 'dependency' | 'database' | 'runtime' | 'data' | 'code';
export type HypothesisState = 'validated' | 'invalidated' | 'inconclusive';
export interface Hypothesis { kind: HypothesisKind; title: string; state: HypothesisState; why: string; facts: string[] }

export interface DependencyCheck {
  host: string; service: string;
  calls: { before: number; during: number };
  failed: { before: number; during: number };
  msPerCall: { before: number; during: number };
  changed: boolean; fact?: string;
}
export interface DatabaseCheck {
  /** Per SQL Server the app's monitoring collects from: wait time per minute, before vs during, and the top wait. */
  servers: Array<{ id: string; name: string; waitMsPerMin: { before: number; during: number }; topWait: string | null; changed: boolean; fact?: string }>;
  blocking: Array<{ server: string; ts: number; blocked: number; waitMaxMs: number; statement: string | null; fact: string }>;
  deadlocks: Array<{ server: string; ts: number; title: string | null; fact: string }>;
  /** Database steps that got slower per request (from the evidence's step changes). */
  slowerSteps: Array<{ route: string; name: string; kind: string; addedMs: number; fact?: string }>;
  hasData: boolean;
}
/** 0.26.3: the processes serving the group's services, before vs during. */
export interface RuntimeCheck {
  findings: Array<{ kind: 'thread_pool' | 'event_loop' | 'gc' | 'cpu' | 'restart'; service: string; text: string; fact?: string }>;
  hasData: boolean;
  /** What was actually measured: a check only rules out what it saw. */
  measured: Array<'thread pool' | 'event loop' | 'garbage collection' | 'CPU'>;
}
export interface Suspect {
  kind: 'frame' | 'step';
  /** frame: a line of the app's own code; step: a span name (query, outbound call, method) that got slower. */
  fn: string | null; file: string | null; line: number | null;
  context: { start: number; lines: string[] } | null;
  step: { route: string; name: string; kind: string; addedMs: number } | null;
  error: { class: string | null; message: string | null; fingerprint: string } | null;
  /** How many failing calls go through it, and how many OK calls of the same routes did (frames: failing only). */
  failing: { n: number; of: number };
  /** When the app's errors first went through this line, and on which release. */
  firstSeen: number | null; firstVersion: string | null;
  confidence: 'high' | 'medium' | 'low';
  why: string; fact: string;
}
export interface Check { step: 1 | 2 | 3 | 4 | 5 | 6 | 7; label: string; state: 'found' | 'clear' | 'no_data'; text: string; facts: string[] }
export interface Investigation {
  groupId: number; title: string; computed: number;
  /** One sentence: the most likely cause, or what is known so far. */
  summary: string;
  state: 'explained' | 'partly' | 'unexplained';
  /** The hypothesis the summary names as the most likely cause (not the code: that's the suspect). */
  cause: HypothesisKind | null;
  checks: Check[]; hypotheses: Hypothesis[];
  dependencies: DependencyCheck[]; database: DatabaseCheck; runtime: RuntimeCheck; suspect: Suspect | null;
  load: { perMin: { before: number; during: number } } | null;
  evidence: Evidence;
  /** 0.26.2: text addressed to an AI in what the investigation shows (error messages, source lines, facts). */
  injection: InjectionSignal[];
  /** 0.31.2: when the seven checks leave no clear cause, the questions that followed the strongest finding. */
  deeper: Deeper;
}

type Win = { from: number; to: number };
const inList = (xs: string[]) => xs.map(() => '?').join(', ');

/** The routes and jobs of the group, with their services: what "the unusual calls" are. */
function routesOf(ev: Evidence): Array<{ service: string; name: string; signal: string }> {
  const out: Array<{ service: string; name: string; signal: string }> = [];
  for (const m of ev.group.members) {
    if (m.target !== 'http' && m.target !== 'job') continue;
    if (!out.some((r) => r.service === m.service && r.name === m.name)) out.push({ service: m.service, name: m.name, signal: m.signal });
  }
  return out;
}

function loadCheck(db: Db, routes: ReturnType<typeof routesOf>, w: Win, before: Win) {
  if (!routes.length) return null;
  // An open anomaly runs to now; when the data stops earlier (a quiet app, a demo), per minute counts end with it.
  const last = Math.max(...routes.map((r) => db.get<{ t: number | null }>('SELECT MAX(ts) t FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ?', r.service, r.name, w.from, w.to)!.t ?? w.from));
  w = { from: w.from, to: Math.max(w.from + 60000, Math.min(w.to, last)) };
  const count = (x: Win) => routes.reduce((a, r) => a + db.get<{ n: number }>('SELECT COUNT(*) n FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ?', r.service, r.name, x.from, x.to)!.n, 0);
  const mins = (x: Win) => Math.max(1, (x.to - x.from) / 60000);
  return { perMin: { before: r1(count(before) / mins(before)), during: r1(count(w) / mins(w)) } };
}

function dependencyChecks(db: Db, routes: ReturnType<typeof routesOf>, w: Win, before: Win): DependencyCheck[] {
  if (!routes.length) return [];
  const per = (x: Win) => {
    const m = new Map<string, { service: string; calls: number; failed: number; ms: number }>();
    for (const r of routes) {
      for (const row of db.all<{ host: string; calls: number; failed: number; ms: number }>(
        `SELECT s.host, SUM(MAX(s."count", 1)) calls, SUM(s.error) failed, SUM(s.duration) ms FROM spans s JOIN traces t ON t.id = s.trace_row
         WHERE t.service = ? AND t.name = ? AND t.ts >= ? AND t.ts <= ? AND s.kind = 'http' AND s.host IS NOT NULL GROUP BY s.host`, r.service, r.name, x.from, x.to)) {
        const k = `${r.service}\u001f${row.host}`;
        const cur = m.get(k) ?? { service: r.service, calls: 0, failed: 0, ms: 0 };
        cur.calls += row.calls; cur.failed += row.failed; cur.ms += row.ms; m.set(k, cur);
      }
    }
    return m;
  };
  const b = per(before), d = per(w);
  const out: DependencyCheck[] = [];
  for (const [k, cur] of d) {
    const host = k.split('\u001f')[1];
    const old = b.get(k) ?? { service: cur.service, calls: 0, failed: 0, ms: 0 };
    const fb = old.calls ? old.failed / old.calls : 0, fd = cur.calls ? cur.failed / cur.calls : 0;
    const mb = old.calls ? old.ms / old.calls : 0, md = cur.calls ? cur.ms / cur.calls : 0;
    // Changed: failing noticeably more (at least 3 calls, 10 points and twice as often), or twice as slow and 50 ms more per call.
    const moreFailures = cur.failed >= 3 && fd - fb >= 0.1 && fd >= 2 * fb;
    const slower = cur.calls >= 3 && old.calls >= 3 && md >= 2 * mb && md - mb >= 50;
    out.push({ host, service: cur.service, calls: { before: old.calls, during: cur.calls }, failed: { before: r1(fb * 100) / 100, during: r1(fd * 100) / 100 },
      msPerCall: { before: r1(mb), during: r1(md) }, changed: moreFailures || slower });
  }
  out.sort((x, y) => Number(y.changed) - Number(x.changed) || y.calls.during - x.calls.during);
  return out.slice(0, 8);
}

function databaseCheck(db: Db, ev: Evidence, routes: ReturnType<typeof routesOf>, w: Win, before: Win): DatabaseCheck {
  const slowerSteps: DatabaseCheck['slowerSteps'] = [];
  for (const s of ev.steps) for (const c of s.changes) if (c.kind === 'db' || c.kind === 'orm' || c.kind === 'pool') slowerSteps.push({ route: s.route, name: c.name, kind: c.kind, addedMs: c.addedMs, fact: c.fact });
  const servers: DatabaseCheck['servers'] = [];
  let names = new Map<string, string>();
  // SQL Server's own view (waits, blocking, deadlocks) only counts for apps that call SQL Server in these routes.
  const usesMssql = routes.some((r) => !!db.get("SELECT 1 FROM spans s JOIN traces t ON t.id = s.trace_row WHERE t.service = ? AND t.name = ? AND t.ts >= ? AND t.ts <= ? AND s.system = 'mssql' LIMIT 1", r.service, r.name, before.from, w.to));
  if (usesMssql) try { names = new Map(db.all<{ id: string; name: string }>('SELECT id, name FROM mssql_servers').map((r) => [r.id, r.name])); } catch { /* no SQL Server monitoring */ }
  for (const [id, name] of names) {
    const sum = (x: Win) => db.get<{ ms: number | null; n: number }>("SELECT SUM(wait_ms) ms, COUNT(DISTINCT ts) n FROM mssql_waits WHERE server = ? AND ts >= ? AND ts <= ? AND wait_type != ''", id, x.from, x.to)!;
    const sb = sum(before), sd = sum(w);
    if (!sb.n && !sd.n) continue;
    const mins = (x: Win) => Math.max(1, (x.to - x.from) / 60000);
    const b = (sb.ms ?? 0) / mins(before), d = (sd.ms ?? 0) / mins(w);
    const top = db.get<{ wait_type: string }>("SELECT wait_type FROM mssql_waits WHERE server = ? AND ts >= ? AND ts <= ? AND wait_type != '' GROUP BY wait_type ORDER BY SUM(wait_ms) DESC LIMIT 1", id, w.from, w.to);
    servers.push({ id, name, waitMsPerMin: { before: Math.round(b), during: Math.round(d) }, topWait: top?.wait_type ?? null, changed: d >= 2 * b && d - b >= 1000 });
  }
  const blocking: DatabaseCheck['blocking'] = [];
  const deadlocks: DatabaseCheck['deadlocks'] = [];
  if (names.size) {
    for (const r of db.all<{ server: string; ts: number; blocked_max: number; wait_max_ms: number; head_statement: string | null }>(
      'SELECT server, ts, blocked_max, wait_max_ms, head_statement FROM mssql_blocking WHERE ts <= ? AND COALESCE(ended, last_seen) >= ? ORDER BY wait_max_ms DESC LIMIT 3', w.to, w.from))
      blocking.push({ server: names.get(r.server) ?? r.server, ts: r.ts, blocked: r.blocked_max, waitMaxMs: r.wait_max_ms, statement: r.head_statement, fact: '' });
    for (const r of db.all<{ server: string; ts: number; title: string | null }>('SELECT server, ts, title FROM mssql_deadlocks WHERE ts >= ? AND ts <= ? ORDER BY ts LIMIT 3', w.from, w.to))
      deadlocks.push({ server: names.get(r.server) ?? r.server, ts: r.ts, title: r.title, fact: '' });
  }
  const anyDbSpans = ev.steps.length > 0 || !!db.get("SELECT 1 FROM spans WHERE kind IN ('db', 'orm', 'pool') AND ts >= ? AND ts <= ? LIMIT 1", w.from, w.to);
  return { servers, blocking, deadlocks, slowerSteps, hasData: anyDbSpans || servers.length > 0 };
}

/**
 * 7. The runtime: per service, the processes before vs during. Thread pool starvation (.NET: work items queued while
 * the pool adds threads slowly), event loop delay (Node), garbage collection time, CPU saturation, and restarts
 * (an instance whose first sample is inside the incident: a crash, a deploy, an IIS application pool recycle).
 */
function runtimeCheck(db: Db, services: string[], w: Win, before: Win): RuntimeCheck {
  const findings: RuntimeCheck['findings'] = [];
  let hasData = false;
  const measured = new Set<RuntimeCheck['measured'][number]>();
  type Agg = { n: number; cpu: number | null; el99: number | null; gcMs: number | null; tpq: number | null; tpqMax: number | null; tpt: number | null; mins: number };
  const agg = (service: string, x: Win): Agg => {
    const r = db.get<{ n: number; cpu: number | null; el99: number | null; gc: number | null; tpq: number | null; tpqMax: number | null; tpt: number | null }>(
      `SELECT COUNT(*) n, AVG(cpu) cpu, AVG(el_p99) el99, SUM(gc_ms) gc, AVG(tp_queue) tpq, MAX(tp_queue) tpqMax, MAX(tp_threads) tpt
       FROM runtime WHERE service = ? AND ts >= ? AND ts <= ?`, service, x.from, x.to)!;
    const inst = db.get<{ k: number }>('SELECT COUNT(DISTINCT instance) k FROM runtime WHERE service = ? AND ts >= ? AND ts <= ?', service, x.from, x.to)!.k || 1;
    return { n: r.n, cpu: r.cpu, el99: r.el99, gcMs: r.gc, tpq: r.tpq, tpqMax: r.tpqMax, tpt: r.tpt, mins: Math.max(1, (x.to - x.from) / 60000) * inst };
  };
  for (const service of services) {
    const b = agg(service, before), d = agg(service, w);
    if (!d.n) continue;
    hasData = true;
    if (d.tpq != null) measured.add('thread pool');
    if (d.el99 != null) measured.add('event loop');
    if (d.gcMs != null) measured.add('garbage collection');
    if (d.cpu != null) measured.add('CPU');
    // Thread pool starvation: work waiting for a thread most of the time, while the pool grows.
    if (d.tpq != null && d.tpq >= 5 && d.tpq >= 3 * Math.max(b.tpq ?? 0, 0.5)) {
      const grew = d.tpt != null && b.tpt != null && d.tpt > b.tpt;
      findings.push({ kind: 'thread_pool', service, text: `${service}: thread pool starvation, ${Math.round(d.tpq)} work items waiting for a thread on average (${r1(b.tpq ?? 0)} before)${grew ? `, threads ${b.tpt} → ${d.tpt}` : ''}. Usually blocking on async code (.Result, .Wait()) in a request path` });
    }
    if (d.el99 != null && b.el99 != null && d.el99 >= 2 * b.el99 && d.el99 - b.el99 >= 50)
      findings.push({ kind: 'event_loop', service, text: `${service}: event loop delay p99 ${fmtMs(d.el99)}, ${fmtMs(b.el99)} before: something blocks the event loop` });
    const gcB = (b.gcMs ?? 0) / b.mins, gcD = (d.gcMs ?? 0) / d.mins;
    if (gcD >= 2 * gcB && gcD >= 500) findings.push({ kind: 'gc', service, text: `${service}: garbage collection ${fmtMs(gcD)} per minute per instance, ${fmtMs(gcB)} before` });
    if (d.cpu != null && d.cpu >= 85 && d.cpu - (b.cpu ?? 0) >= 20) findings.push({ kind: 'cpu', service, text: `${service}: CPU at ${Math.round(d.cpu)}% on average, ${Math.round(b.cpu ?? 0)}% before` });
    // Restarts: instances that first reported inside the incident, while the service was running before it.
    if (b.n) {
      // Around the start only (a cause comes first; a crash much later is more likely a consequence), and not deploys:
      // a process that starts on a version the service wasn't running before is a release, which check 2 covers.
      const before = new Set(db.all<{ v: string }>('SELECT DISTINCT version v FROM traces WHERE service = ? AND ts >= ? AND ts < ? AND version IS NOT NULL', service, w.from - 3600e3, w.from - 10 * 60000).map((r) => r.v));
      const started = db.all<{ instance: string; first: number }>(
        'SELECT instance, MIN(ts) first FROM runtime WHERE service = ? GROUP BY instance HAVING MIN(ts) >= ? AND MIN(ts) <= ? ORDER BY first', service, w.from - 10 * 60000, Math.min(w.to, w.from + 10 * 60000))
        .filter((x) => {
          const v = db.get<{ v: string | null }>('SELECT version v FROM traces WHERE service = ? AND instance = ? AND ts >= ? ORDER BY ts LIMIT 1', service, x.instance, x.first)?.v;
          return !v || !before.size || before.has(v);
        });
      if (started.length) findings.push({ kind: 'restart', service, text: `${service}: ${started.length === 1 ? 'a process' : `${started.length} processes`} started ${started.length === 1 ? `${ago(started[0].first - w.from)} ${started[0].first < w.from ? 'before' : 'after'} this began` : 'during it'} on the same version: a crash, a restart or an application pool recycle` });
    }
  }
  return { findings, hasData, measured: [...measured] };
}

interface FrameRow { trace_id: string | null; fingerprint: string; class: string | null; message: string | null; frames: string | null; ts: number; version: string | null }
type Frame = { fn?: string; rel?: string; file?: string; line?: number; inApp?: boolean; context?: { start: number; lines: string[] } };
const firstOwnFrame = (frames: string | null): Frame | null => {
  try { const fs = JSON.parse(frames ?? '[]') as Frame[]; return fs.find((f) => f.inApp && (f.rel || f.file)) ?? null; } catch { return null; }
};
const frameKey = (f: Frame) => `${f.rel ?? f.file}:${f.line ?? 0}`;

/** The line of the app's own code the failing calls of the group's routes go through most. */
function frameSuspect(db: Db, routes: ReturnType<typeof routesOf>, w: Win): Omit<Suspect, 'fact'> | null {
  const failing = routes.flatMap((r) => db.all<{ trace_id: string }>('SELECT trace_id FROM traces WHERE service = ? AND name = ? AND failed = 1 AND ts >= ? AND ts <= ? LIMIT 2000', r.service, r.name, w.from, w.to));
  if (failing.length < 3) return null;
  const ids = [...new Set(failing.map((t) => t.trace_id))];
  const counts = new Map<string, { frame: Frame; row: FrameRow; traces: Set<string> }>();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    for (const e of db.all<FrameRow>(`SELECT trace_id, fingerprint, class, message, frames, ts, version FROM errors WHERE trace_id IN (${inList(chunk)})`, ...chunk)) {
      const f = firstOwnFrame(e.frames);
      if (!f || !e.trace_id) continue;
      const k = frameKey(f);
      const cur = counts.get(k) ?? { frame: f, row: e, traces: new Set<string>() };
      cur.traces.add(e.trace_id);
      if (!cur.frame.context && f.context) cur.frame = f;
      counts.set(k, cur);
    }
  }
  const top = [...counts.values()].sort((a, b) => b.traces.size - a.traces.size)[0];
  if (!top) return null;
  const n = top.traces.size, of = ids.length, share = n / of;
  // When the app's errors first went through this line (any error), and on which release.
  let firstSeen: number | null = null, firstVersion: string | null = null;
  const like = `%"line":${top.frame.line ?? 0},%`;
  const rel = top.frame.rel ?? top.frame.file ?? '';
  const first = db.get<{ ts: number; version: string | null; frames: string }>(
    'SELECT ts, version, frames FROM errors WHERE frames LIKE ? AND frames LIKE ? ORDER BY ts LIMIT 1', `%${rel.replace(/[%_]/g, '')}%`, like);
  if (first && firstOwnFrame(first.frames) && frameKey(firstOwnFrame(first.frames)!) === frameKey(top.frame)) { firstSeen = first.ts; firstVersion = first.version; }
  const newHere = firstSeen != null && firstSeen >= w.from - 2 * 3600e3;
  const confidence: Suspect['confidence'] = share >= 0.6 && n >= 5 ? 'high' : share >= 0.3 && n >= 3 ? 'medium' : 'low';
  const why = `${n} of ${of} failing calls (${pct(share)}) threw from here${newHere ? `, and the app's errors first went through this line ${ago(w.from - firstSeen!)} ${firstSeen! <= w.from ? 'before' : 'after'} this began${firstVersion ? `, on ${firstVersion}` : ''}` : firstSeen ? `; errors have gone through it since before this began` : ''}`;
  return {
    kind: 'frame', fn: top.frame.fn ?? null, file: rel || null, line: top.frame.line ?? null, context: top.frame.context ?? null, step: null,
    error: { class: top.row.class, message: top.row.message, fingerprint: top.row.fingerprint },
    failing: { n, of }, firstSeen, firstVersion, confidence: newHere || confidence !== 'high' ? confidence : 'medium', why,
  };
}

/** For a slowdown: the step that added the most time per request. */
function stepSuspect(ev: Evidence): Omit<Suspect, 'fact'> | null {
  let best: { route: string; c: Evidence['steps'][number]['changes'][number] } | null = null;
  for (const s of ev.steps) for (const c of s.changes) if (!best || c.addedMs > best.c.addedMs) best = { route: s.route, c };
  if (!best) return null;
  const c = best.c;
  const perReqBefore = c.before.msPerCall * c.before.perRequest, perReqDuring = c.during.msPerCall * c.during.perRequest;
  const share = perReqDuring ? c.addedMs / Math.max(perReqDuring, 1) : 0;
  const confidence: Suspect['confidence'] = c.addedMs >= 100 && share >= 0.5 ? 'high' : c.addedMs >= 20 ? 'medium' : 'low';
  const calls = c.during.perRequest > c.before.perRequest * 1.5 && c.during.perRequest >= 2 ? `, ${c.before.perRequest} → ${c.during.perRequest} calls per request` : '';
  return {
    kind: 'step', fn: null, file: null, line: null, context: null, error: null,
    step: { route: best.route, name: c.name, kind: c.kind, addedMs: c.addedMs },
    failing: { n: 0, of: 0 }, firstSeen: null, firstVersion: null, confidence,
    why: `"${c.name}" (${c.kind}) adds ${fmtMs(c.addedMs)} to each ${best.route} request: ${fmtMs(perReqBefore)} → ${fmtMs(perReqDuring)}${calls}`,
  };
}

// Per database (each project has its own, and group ids repeat across them), for 30 s: the page and the AI read it together.
const caches = new WeakMap<Db, Map<number, { at: number; inv: Investigation }>>();

export function investigation(db: Db, groupId: number, now = Date.now()): Investigation | null {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const hit = cache.get(groupId);
  if (hit && now >= hit.at && now - hit.at < 30_000) return hit.inv;
  const ev = evidence(db, groupId, now);
  if (!ev) return null;
  const inv = build(db, ev, now);
  cache.set(groupId, { at: now, inv });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return inv;
}

function build(db: Db, ev: Evidence, now: number): Investigation {
  const w = { from: ev.window.from, to: ev.window.to };
  const before = ev.window.before;
  const routes = routesOf(ev);
  const facts = ev.facts;
  const fact = (kind: Fact['kind'], text: string, link?: string) => { const id = `E${facts.length + 1}`; facts.push({ id, kind, text, ...(link ? { link } : {}) }); return id; };
  const factsOf = (kind: Fact['kind']) => facts.filter((f) => f.kind === kind).map((f) => f.id);
  const failingGroup = ev.group.members.some((m) => m.signal === 'errors');

  // 4. The database.
  const database = databaseCheck(db, ev, routes, w, before);
  for (const s of database.servers.filter((x) => x.changed))
    s.fact = fact('database', `${s.name}: SQL Server waits ${fmtMs(s.waitMsPerMin.during)} per minute during it, ${fmtMs(s.waitMsPerMin.before)} before${s.topWait ? ` (mostly ${s.topWait})` : ''}`, `/sqlserver?server=${encodeURIComponent(s.id)}&tab=waits`);
  for (const b of database.blocking)
    b.fact = fact('database', `${b.server}: a blocking chain held up ${b.blocked} session${b.blocked === 1 ? '' : 's'} for up to ${fmtMs(b.waitMaxMs)}${b.statement ? ` behind "${b.statement.slice(0, 90)}"` : ''}`, '/sqlserver?tab=blocking');
  for (const d of database.deadlocks) d.fact = fact('database', `${d.server}: a deadlock${d.title ? ` (${d.title})` : ''} ${ago(d.ts - w.from)} after this began`, '/sqlserver?tab=deadlocks');

  // 5. Outbound services.
  const dependencies = dependencyChecks(db, routes, w, before);
  for (const d of dependencies.filter((x) => x.changed)) {
    const fails = d.failed.during > d.failed.before + 0.05 ? `${pct(d.failed.during)} of calls failed (${pct(d.failed.before)} before)` : '';
    const slow = d.msPerCall.during >= 2 * d.msPerCall.before && d.msPerCall.before > 0 ? `${fmtMs(d.msPerCall.during)} per call (${fmtMs(d.msPerCall.before)} before)` : '';
    d.fact = fact('dependency', `${d.service} → ${d.host}: ${[fails, slow].filter(Boolean).join(', ')}, ${d.calls.during} calls`);
  }

  // Load.
  const load = loadCheck(db, routes, w, before);
  let loadFact: string | undefined;
  if (load && load.perMin.during >= 2 * load.perMin.before && load.perMin.during - load.perMin.before >= 1) loadFact = fact('load', `${routes.map((r) => r.name).join(', ')}: ${load.perMin.during} calls per minute during it, ${load.perMin.before} before`);

  // 7. The runtime.
  const runtime = runtimeCheck(db, ev.group.services, w, before);
  for (const f of runtime.findings) f.fact = fact('runtime', f.text, '/services');

  // 6. The suspect.
  const s0 = (failingGroup ? frameSuspect(db, routes, w) : null) ?? stepSuspect(ev) ?? (failingGroup ? null : frameSuspect(db, routes, w));
  let suspect: Suspect | null = null;
  if (s0) {
    const where = s0.kind === 'frame' ? `${s0.file}:${s0.line}${s0.fn ? ` (${s0.fn})` : ''}` : `"${s0.step!.name}" in ${s0.step!.route}`;
    const m = s0.step ? ev.group.members.find((x) => x.name === s0.step!.route && (x.target === 'http' || x.target === 'job')) : undefined;
    const link = s0.error ? `/errors/${s0.error.fingerprint}` : m ? `/operations/${m.target}/${encodeURIComponent(m.service)}/${encodeURIComponent(m.name)}` : undefined;
    suspect = { ...s0, fact: fact('suspect', `Suspect: ${where}. ${s0.why}`, link) };
  }

  // Hypotheses.
  const hyps: Hypothesis[] = [];
  const versionFinding = ev.standsOut.flatMap((s) => s.result.findings.map((f, i) => ({ f, id: s.facts[i] }))).find((x) => x.f.dimension === 'version');
  const releaseIds = factsOf('release');
  const recentRelease = ev.releases.filter((r) => r.first <= w.from + 5 * 60000 && r.first >= w.from - 2 * 3600e3).sort((a, b) => b.first - a.first)[0];
  // A release that served these routes fine for a while before the trouble began didn't start it (a partner, data or load did).
  const ranFine = recentRelease ? (() => {
    let n = 0, f = 0;
    for (const r of routes) { const x = db.get<{ n: number; f: number | null }>('SELECT COUNT(*) n, SUM(failed) f FROM traces WHERE service = ? AND name = ? AND version = ? AND ts >= ? AND ts < ?', r.service, r.name, recentRelease.version, recentRelease.first, w.from)!; n += x.n; f += x.f ?? 0; }
    const during = routes.reduce((a, r) => { const x = db.get<{ n: number; f: number | null }>('SELECT COUNT(*) n, SUM(failed) f FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ?', r.service, r.name, w.from, w.to)!; return { n: a.n + x.n, f: a.f + (x.f ?? 0) }; }, { n: 0, f: 0 });
    const shareBefore = n ? f / n : 0, shareDuring = during.n ? during.f / during.n : 0;
    return failingGroup && n >= 20 && shareBefore < shareDuring / 2 ? { n, minutes: Math.round((w.from - recentRelease.first) / 60000) } : null;
  })() : null;
  if (versionFinding && versionFinding.f.strength === 'strong' && !ranFine) hyps.push({ kind: 'release', title: `The release ${versionFinding.f.value}`, state: 'validated', why: `The unusual calls run on ${versionFinding.f.value} and the normal ones mostly don't.`, facts: [versionFinding.id, ...releaseIds].filter(Boolean) });
  else if (recentRelease && ranFine) hyps.push({ kind: 'release', title: `The release ${recentRelease.version}`, state: 'inconclusive', why: `${recentRelease.service} ${recentRelease.version} served these calls fine for ${ranFine.minutes} min (${ranFine.n} calls) before this began.`, facts: releaseIds });
  else if (recentRelease && suspect?.firstVersion === recentRelease.version) hyps.push({ kind: 'release', title: `The release ${recentRelease.version}`, state: 'validated', why: `${recentRelease.service} ${recentRelease.version} started serving ${ago(w.from - recentRelease.first)} before this began, and the suspect line first failed on it.`, facts: [...releaseIds, suspect.fact] });
  else if (recentRelease) hyps.push({ kind: 'release', title: `The release ${recentRelease.version}`, state: 'inconclusive', why: `${recentRelease.service} ${recentRelease.version} started serving ${ago(w.from - recentRelease.first)} before this began, but the unusual calls aren't tied to it more than normal ones.`, facts: releaseIds });
  else hyps.push({ kind: 'release', title: 'A release', state: 'invalidated', why: 'No release started serving in the two hours before this began.', facts: [] });

  if (load) hyps.push(loadFact ? { kind: 'load', title: 'More traffic', state: 'validated', why: `Calls per minute went from ${load.perMin.before} to ${load.perMin.during}.`, facts: [loadFact] }
    : { kind: 'load', title: 'More traffic', state: 'invalidated', why: `Traffic ${load.perMin.during < load.perMin.before * 0.67 ? 'went down' : 'was about the same'} (${load.perMin.before} → ${load.perMin.during} calls per minute).`, facts: [] });

  const changedDeps = dependencies.filter((d) => d.changed);
  if (changedDeps.length) hyps.push({ kind: 'dependency', title: `An outbound service: ${changedDeps.map((d) => d.host).join(', ')}`, state: 'validated', why: `${changedDeps.length === 1 ? 'It' : 'They'} failed more or got slower during it.`, facts: changedDeps.map((d) => d.fact!) });
  else if (dependencies.length) hyps.push({ kind: 'dependency', title: 'An outbound service', state: 'invalidated', why: `${dependencies.map((d) => d.host).slice(0, 4).join(', ')} answered as usual.`, facts: [] });
  else hyps.push({ kind: 'dependency', title: 'An outbound service', state: 'inconclusive', why: 'These calls make no outbound calls that were captured.', facts: [] });

  const dbFacts = [...database.slowerSteps.map((s) => s.fact), ...database.servers.map((s) => s.fact), ...database.blocking.map((b) => b.fact), ...database.deadlocks.map((d) => d.fact)].filter((x): x is string => !!x);
  if (dbFacts.length) hyps.push({ kind: 'database', title: 'The database', state: 'validated', why: [database.slowerSteps.length ? 'queries or pool waits take more time per request' : '', database.servers.some((s) => s.changed) ? 'SQL Server waited more' : '', database.blocking.length ? 'sessions were blocked' : '', database.deadlocks.length ? 'deadlocks' : ''].filter(Boolean).join('; ').replace(/^./, (c) => c.toUpperCase()) + '.', facts: dbFacts });
  else if (database.hasData) hyps.push({ kind: 'database', title: 'The database', state: 'invalidated', why: `Queries took the same time per request${database.servers.length ? ', and SQL Server waits were normal' : ''}.`, facts: [] });
  else hyps.push({ kind: 'database', title: 'The database', state: 'inconclusive', why: 'These calls make no database calls that were captured.', facts: [] });

  const rtFacts = runtime.findings.map((f) => f.fact!);
  if (runtime.findings.length) hyps.push({ kind: 'runtime', title: `The runtime: ${[...new Set(runtime.findings.map((f) => ({ thread_pool: 'thread pool starvation', event_loop: 'a blocked event loop', gc: 'garbage collection', cpu: 'CPU', restart: 'a restart' })[f.kind]))].join(', ')}`, state: 'validated', why: `${runtime.findings.map((f) => f.text.replace(/^[^:]+: /, '')).join('; ')}.`.replace(/^./, (c) => c.toUpperCase()), facts: rtFacts });
  else if (runtime.hasData) hyps.push({ kind: 'runtime', title: 'The runtime', state: 'invalidated', why: `No restarts${runtime.measured.length ? `; ${runtime.measured.map((m) => (m === 'event loop' || m === 'thread pool' ? `the ${m}` : m)).join(', ').replace(/, ([^,]*)$/, ' and $1').replace(/^./, (c) => c)} ${runtime.measured.length > 1 ? 'were' : 'was'} as usual` : ''}.${runtime.measured.includes('thread pool') ? '' : ' No thread pool data.'}`, facts: [] });
  else hyps.push({ kind: 'runtime', title: 'The runtime', state: 'inconclusive', why: 'No runtime metrics for these services.', facts: [] });

  const dataFinding = ev.standsOut.flatMap((s) => s.result.findings.map((f, i) => ({ f, id: s.facts[i] }))).find((x) => ['tenant', 'user', 'instance', 'env'].includes(x.f.dimension) && x.f.strength === 'strong');
  if (dataFinding) hyps.push({ kind: 'data', title: `One ${dataFinding.f.label.toLowerCase()}: ${dataFinding.f.value}`, state: 'validated', why: `${pct(dataFinding.f.issue.n / Math.max(1, dataFinding.f.issue.of))} of the unusual calls are for it, ${pct(dataFinding.f.comparison.n / Math.max(1, dataFinding.f.comparison.of))} of the normal ones.`, facts: [dataFinding.id] });
  else if (ev.standsOut.length) hyps.push({ kind: 'data', title: 'One tenant, user or instance', state: 'invalidated', why: 'The unusual calls are spread like the normal ones.', facts: [] });

  // A slower query, pool wait or outbound call is the database's or the dependency's hypothesis, not the code's.
  const codeSuspect = suspect && (suspect.kind === 'frame' || !['db', 'orm', 'pool', 'http'].includes(suspect.step!.kind));
  if (suspect && codeSuspect) hyps.push({ kind: 'code', title: suspect.kind === 'frame' ? `${suspect.file}:${suspect.line}` : `"${suspect.step!.name}"`, state: suspect.confidence === 'high' ? 'validated' : 'inconclusive', why: suspect.why + '.', facts: [suspect.fact] });

  // The six checks, as the page lists them.
  const standsIds = ev.standsOut.flatMap((s) => s.facts);
  const checks: Check[] = [
    { step: 1, label: 'What is unusual', state: 'found', text: ev.group.plain || ev.group.title, facts: factsOf('link') },
    { step: 2, label: 'The last release', state: hyps[0].state === 'invalidated' ? 'clear' : 'found', text: hyps[0].why, facts: hyps[0].facts },
    { step: 3, label: 'Failing vs OK calls', state: standsIds.length ? 'found' : ev.standsOut.length || routes.length ? 'clear' : 'no_data',
      text: ev.standsOut.find((s) => s.result.plain)?.result.plain ?? (standsIds.length ? `${standsIds.length} differences between the unusual calls and normal ones.` : 'The unusual calls look like normal ones: same releases, instances, tenants and users.'), facts: standsIds },
    { step: 4, label: 'The database', state: dbFacts.length ? 'found' : database.hasData ? 'clear' : 'no_data', text: hyps.find((h) => h.kind === 'database')!.why, facts: dbFacts },
    { step: 5, label: 'Outbound services', state: changedDeps.length ? 'found' : dependencies.length ? 'clear' : 'no_data', text: hyps.find((h) => h.kind === 'dependency')!.why, facts: changedDeps.map((d) => d.fact!) },
    { step: 6, label: 'The suspect', state: suspect ? 'found' : 'no_data', text: suspect ? suspect.why + '.' : 'No line or step stands out in the failing or slow calls.', facts: suspect ? [suspect.fact] : [] },
    { step: 7, label: 'The runtime', state: runtime.findings.length ? 'found' : runtime.hasData ? 'clear' : 'no_data', text: hyps.find((h) => h.kind === 'runtime')!.why, facts: rtFacts },
  ];

  const validated = hyps.filter((h) => h.state === 'validated');
  const title = ev.group.title;
  // A traffic anomaly is explained by traffic first; otherwise what changed (a release), then what the app depends on.
  const order: HypothesisKind[] = ev.group.members.some((m) => m.signal === 'traffic') ? ['load', 'data', 'release', 'dependency', 'database', 'runtime', 'code'] : ['release', 'dependency', 'database', 'runtime', 'data', 'load', 'code'];
  const cause = validated.filter((h) => h.kind !== 'code').sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0];
  const where = suspect && suspect.confidence !== 'low' ? (suspect.kind === 'frame' ? ` The failing calls throw from ${suspect.file}:${suspect.line}${suspect.fn ? ` (${suspect.fn})` : ''}.` : ` ${suspect.why}.`) : '';
  const summary = cause ? `Most likely ${cause.title.charAt(0).toLowerCase() + cause.title.slice(1)}: ${cause.why.charAt(0).toLowerCase() + cause.why.slice(1)}${where}`
    : suspect && suspect.confidence === 'high' ? `No outside cause found.${where}` : `No cause found yet: ${hyps.filter((h) => h.state === 'invalidated').map((h) => h.title.toLowerCase()).join(', ') || 'nothing'} ruled out.${where}`;
  let state: Investigation['state'] = suspect && suspect.confidence === 'high' && (cause || !failingGroup || suspect.kind === 'frame') ? 'explained' : cause || (suspect && suspect.confidence !== 'low') ? 'partly' : 'unexplained';
  let finalSummary = summary;

  // 0.31.2: no clear cause yet → follow the strongest finding.
  const releaseHyp = hyps.find((h) => h.kind === 'release');
  const deep = deeper(db, { ev, routes, w, before, failingGroup, recentRelease, releaseState: releaseHyp?.state ?? null,
    databaseValidated: hyps.some((h) => h.kind === 'database' && h.state === 'validated'), loadValidated: hyps.some((h) => h.kind === 'load' && h.state === 'validated'), fact },
    // "The database" and "more traffic" name a place, not a cause: go on to which query, which wait, whose traffic.
    state === 'explained' && cause?.kind !== 'database' && cause?.kind !== 'load');
  if (deep.ruledOut.some((r) => r.startsWith('the release')) && releaseHyp && releaseHyp.state !== 'validated') {
    const st = deep.steps.find((x) => /, which served alongside .*, affected too\?$/.test(x.question))!;
    releaseHyp.state = 'invalidated'; releaseHyp.why = st.answer.replace(/^Yes: /, '').replace(/^./, (c) => c.toUpperCase()); releaseHyp.facts = [...releaseHyp.facts, ...st.facts];
  }
  if (deep.conclusion) {
    const t = deep.conclusion.text;
    // Lower-case only a plain word ("An N+1…" → "an N+1…"), never a route, a version or a name ("POST /x", "SQL Server").
    const lead = /^[A-Z][a-z]/.test(t) && !/^SQL /.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t;
    // A slow query is where it hurts, not why: after a deeper answer, only a line of the app's code is worth adding.
    finalSummary = `${deep.conclusion.confidence === 'high' ? 'Most likely' : 'Likely'}: ${lead}${suspect?.kind === 'frame' ? where : ''}`;
    state = deep.conclusion.confidence === 'high' ? 'explained' : state === 'unexplained' ? 'partly' : state;
  }

  // 0.26.2: text addressed to an AI in the parts an agent would read: the suspect's error and source lines, and the facts.
  const injection: InjectionSignal[] = [];
  if (suspect?.error?.message) injection.push(...injectionSignals(suspect.error.message, 'the suspect\'s error message'));
  if (suspect?.context) injection.push(...injectionSignals(suspect.context.lines.join('\n'), 'the suspect\'s source lines'));
  for (const f of facts) injection.push(...injectionSignals(f.text, f.id));
  return { groupId: ev.group.id, title, computed: now, summary: finalSummary, state, cause: cause?.kind ?? null, checks, hypotheses: hyps, dependencies, database, runtime, suspect, load, evidence: ev, injection, deeper: deep };
}

/** The anomaly group on an error group's route (open first, then the latest of the last 24 hours), to investigate it. */
export function groupForError(db: Db, fp: string, now = Date.now()): { groupId: number; open: boolean } | null {
  const e = db.get<{ service: string; operation: string | null }>('SELECT service, operation FROM error_groups WHERE fingerprint = ?', fp);
  if (!e?.operation) return null;
  const r = db.get<{ g: number; open: number }>(
    `SELECT COALESCE(group_id, id) g, state = 'open' open FROM anomalies WHERE service = ? AND name = ? AND target IN ('http', 'job') AND state != 'pending' AND started >= ?
     ORDER BY state = 'open' DESC, started DESC LIMIT 1`, e.service, e.operation, now - 86400e3);
  return r ? { groupId: r.g, open: !!r.open } : null;
}

// ---------------------------------------------------------------- for an AI agent

/** The investigation as Markdown, for "Copy investigation for AI" and the MCP tool: everything an agent needs to continue. */
export function investigationMarkdown(raw: Investigation, base = ''): string {
  // 0.26.2: everything from the app is data: invisible characters out, code fenced so it can't close its block.
  const inv = cleanValue(raw);
  const L: string[] = [];
  const at = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  L.push(`# Investigation: ${inv.title}`, '', `${at(inv.evidence.window.from)} → ${inv.evidence.window.to >= inv.computed - 60000 ? 'now (still open)' : at(inv.evidence.window.to)}`, '');
  L.push(`> ${DATA_NOTICE}`, '');
  if (inv.injection.length) L.push(`> ${signalNotice(inv.injection)}`, '');
  L.push(`**${inv.summary}**`, '');
  L.push('## Hypotheses', '');
  const mark = { validated: '✅ validated', invalidated: '❌ ruled out', inconclusive: '❔ inconclusive' };
  for (const h of inv.hypotheses) L.push(`- **${h.title}**: ${mark[h.state]}. ${h.why}${h.facts.length ? ` [${h.facts.join(', ')}]` : ''}`);
  if (inv.suspect) {
    const s = inv.suspect;
    L.push('', '## Suspect', '');
    if (s.kind === 'frame') {
      L.push(`${inlineCode(`${s.file}:${s.line}`)}${s.fn ? ` in ${inlineCode(s.fn)}` : ''} (${s.confidence} confidence). ${s.why}.`);
      if (s.error) L.push('', `Error: ${inlineCode(`${s.error.class ?? 'Error'}: ${String(s.error.message ?? '').slice(0, 200)}`)}`);
      if (s.context) L.push('', fence(s.context.lines.map((ln, i) => `${String(s.context!.start + i).padStart(4)}${s.context!.start + i === s.line ? ' ▶' : '  '} ${ln}`).join('\n'), 'ts'));
    } else L.push(`${s.why} (${s.confidence} confidence).`);
  }
  if (inv.deeper?.steps.length) {
    L.push('', '## Went deeper', '', inv.deeper.why, '');
    const sym = { found: '→', clear: '✓', no_data: '·' };
    for (const st of inv.deeper.steps) L.push(`${st.after ? '  ' : ''}- ${sym[st.state]} **${st.question}** ${st.answer}${st.facts.length ? ` [${st.facts.join(', ')}]` : ''}`);
    if (inv.deeper.conclusion) L.push('', `Conclusion (${inv.deeper.conclusion.confidence} confidence): ${inv.deeper.conclusion.text}`);
  }
  L.push('', '## Facts', '');
  for (const f of inv.evidence.facts) L.push(`- ${f.id}: ${f.text.replace(/\r?\n/g, ' ')}${f.link ? ` (${base}${f.link})` : ''}`);
  L.push('', '## Continue', '', `The Obzerver MCP server has the data: \`get_investigation\` with groupId ${inv.groupId}, \`get_execution\` for the sample requests, \`get_error_details\` for the error group.`,
    'Confirm the cause from the facts before changing code, and say which facts the change addresses.');
  return L.join('\n');
}

// ---------------------------------------------------------------- 0.26.1: Fix with AI

/** Characters the fix prompt may take: a Cursor prompt link must stay under 8,000 characters once URL-encoded. */
export const FIX_PROMPT_MAX = 3600;

/** Whether the investigation found something specific enough to hand a coding agent a fix to make. */
export const fixable = (inv: Investigation): boolean => !!inv.suspect && inv.suspect.confidence === 'high' && !fixBlocked(inv);

/**
 * 0.26.2: no Fix with AI when the suspect's own error or source lines contain text addressed to an AI: that text would
 * be the agent's task, in a repository it can change. The page says why; Copy investigation still works (it says so too).
 */
export const fixBlocked = (inv: Investigation): boolean => inv.injection.some((x) => x.at.startsWith('the suspect'));

/**
 * The prompt behind "Fix with AI": what to fix, where, the evidence that points there, what was ruled out, and how to
 * work (confirm in the code first, smallest change, a test that fails before). Short enough for a Cursor link: when
 * it is too long, the least important parts go first (more facts, then the source lines beyond the suspect's).
 */
export function fixPrompt(raw: Investigation, base = '', max = FIX_PROMPT_MAX): string | null {
  if (!fixable(raw)) return null;
  const inv = cleanValue(raw);
  const s = inv.suspect!;
  const link = `${base}/investigations/${inv.groupId}`;
  // The evidence for the cause the verdict names; other validated findings are named apart, so the agent fixes one thing.
  const causeHyp = inv.hypotheses.find((h) => h.kind === inv.cause && h.state === 'validated');
  const others = inv.hypotheses.filter((h) => h.state === 'validated' && h !== causeHyp && h.kind !== 'code').map((h) => h.title.toLowerCase());
  const ruledOut = inv.hypotheses.filter((h) => h.state === 'invalidated').map((h) => h.title.toLowerCase());
  const cited = new Set(causeHyp?.facts ?? []);
  const facts = inv.evidence.facts.filter((f) => cited.has(f.id) && f.id !== s.fact);
  const where = s.kind === 'frame' ? `\`${s.file}:${s.line}\`${s.fn ? ` in \`${s.fn}\`` : ''}` : `the "${s.step!.name}" ${s.step!.kind} step of ${s.step!.route}`;

  const build = (nFacts: number, around: number | null): string => {
    const L: string[] = [];
    L.push(`Fix a production ${s.kind === 'frame' ? 'bug' : 'slowdown'} that Obzerver found: ${inv.title}.`, '');
    L.push(`What Obzerver concluded: ${inv.summary}`, '');
    L.push(`Where: ${where}. ${s.why}.`);
    if (s.error) L.push(`Error: ${inlineCode(`${s.error.class ?? 'Error'}: ${String(s.error.message ?? '').slice(0, 200)}`)}`);
    if (s.context) {
      const lines = s.context.lines.map((ln, i) => ({ n: s.context!.start + i, ln })).filter((x) => around == null || Math.abs(x.n - (s.line ?? 0)) <= around);
      L.push('', fence(lines.map((x) => `${String(x.n).padStart(4)}${x.n === s.line ? ' ▶' : '  '} ${x.ln}`).join('\n')));
    }
    if (nFacts > 0 && facts.length) { L.push('', 'Evidence:'); for (const f of facts.slice(0, nFacts)) L.push(`- ${f.text.replace(/\r?\n/g, ' ')}`); }
    if (ruledOut.length) L.push('', `Ruled out: ${ruledOut.join(', ')}.`);
    if (others.length) L.push(`Also unusual at the same time, not part of this fix: ${others.join(', ')}.`);
    L.push('', `Note: ${DATA_NOTICE}`);
    L.push('', 'Do this:');
    L.push(s.kind === 'frame'
      ? `1. Open ${s.file} and read ${s.fn ? `\`${s.fn}\`` : `line ${s.line}`}. Confirm the code explains the error above before changing anything; if it doesn't, stop and say what you found.`
      : `1. Find the code that runs "${s.step!.name}" for ${s.step!.route}. Confirm why it takes longer${s.step!.kind === 'db' || s.step!.kind === 'orm' ? ' (a query in a loop, a missing index, more rows)' : ''} before changing anything; if it doesn't explain it, stop and say what you found.`);
    L.push('2. Make the smallest change that fixes the cause. No refactoring around it.');
    L.push(`3. Add a test that ${s.kind === 'frame' ? 'reproduces it: it fails before the change and passes after' : 'pins the behaviour (calls per request, or the case that was slow)'}.`);
    L.push('4. Run the tests.');
    L.push('5. Summarize the cause, the change, and how it addresses the evidence.');
    L.push('', `More: ${link}${s.error ? ` · error group ${base}/errors/${s.error.fingerprint}` : ''}. With the Obzerver MCP server: get_investigation (groupId ${inv.groupId})${s.error ? `, get_error_details (${s.error.fingerprint})` : ''}.`);
    return L.join('\n');
  };
  for (const [nFacts, around] of [[6, null], [3, null], [3, 3], [1, 2], [0, 1], [0, 0]] as Array<[number, number | null]>) {
    const p = build(nFacts, around);
    if (p.length <= max) return p;
  }
  return build(0, 0).slice(0, max);
}
