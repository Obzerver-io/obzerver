// 0.31.4: investigate a forecast before it happens. A Forming card says what will run out and when; this asks why, with
// the same rules-in-code questions as the incident investigation goes deeper (deeper.ts), each answer deciding the next:
//   memory      → one instance or all of them? → since which release? → which route does it grow with?
//   thread pool → since which release? → which route does the queue follow?
//   pool        → who holds the connections? → since which release does it hold them longer, or does it run more often?
//   backlog     → more jobs coming in, fewer workers, or each job slower? → slower: which job, since which release?
//   LLM budget  → who spends it (route, model, tenant, user)? → more calls, or each call costs more? → since when?
//   errors      → which route throws it? → since which release?
// No AI, at most MAX_STEPS steps; a question with no data says so. When the answer points at code (a route or a job,
// usually with the release it began with), "Fix with AI" hands it to a coding agent.
import type { Db } from './db.js';
import { connectionHolds, holdsByVersion, MAX_STEPS, type DeepStep } from './deeper.js';
import { view, spearman, type ForecastRow, type StartedWith } from './forecasts.js';
import { DATA_NOTICE, cleanValue, injectionSignals } from './untrusted.js';

const HOUR = 3600000;
const r1 = (v: number) => Math.round(v * 10) / 10;
const pct = (v: number) => `${v < 0.1 && v > 0 ? r1(v * 100) : Math.round(v * 100)}%`;
const fmtMs = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : r1(v)} ms`);
const money = (v: number) => `$${v >= 100 ? Math.round(v) : v.toFixed(2)}`;
const clock = (ts: number) => `${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const opLink = (service: string, name: string, kind = 'http') => `/operations/${kind}/${encodeURIComponent(service)}/${encodeURIComponent(name)}`;

export interface ForecastFact { id: string; kind: 'release' | 'runtime' | 'database' | 'load' | 'step' | 'link'; text: string; link?: string }
export interface ForecastInvestigation {
  id: number; kind: string; title: string; service: string; instance: string | null; state: string; computed: number;
  /** The card's own words: what will run out, when, and why the line points there. */
  forecast: { what: string; rangeWords: string; basis: string; releaseText: string | null; link: string };
  ran: boolean; why: string;
  steps: DeepStep[];
  conclusion: { text: string; confidence: 'high' | 'medium' } | null;
  ruledOut: string[];
  facts: ForecastFact[];
  /** What a fix would change: a route or a job, and the release it began with (null: nothing specific enough). */
  target: { kind: 'route' | 'job'; service: string; name: string; version: string | null; why: string } | null;
  summary: string;
}

/** Buckets of `size` ms from `from` to `to`, oldest first. */
const bucketsOf = (from: number, to: number, size: number) => { const n = Math.max(1, Math.floor((to - from) / size)); return Array.from({ length: n }, (_, i) => from + i * size); };

/**
 * The route whose calls go with a series: per bucket, its number of calls against the series' value. 6+ buckets, 20+
 * calls, Spearman's rho 0.6 or more; the best one. A leak grows in the buckets where the leaking route runs; a starved
 * thread pool queues when the blocking route runs.
 */
function routeThatFollows(db: Db, service: string, instance: string | null, edges: number[], size: number, series: Array<number | null>) {
  if (edges.length < 6) return null;
  const inst = instance ? ' AND instance = ?' : '';
  const rows = db.all<{ name: string; ts: number }>(`SELECT name, ts FROM traces WHERE service = ?${inst} AND kind = 'http' AND ts >= ? AND ts < ?`,
    ...[service, ...(instance ? [instance] : []), edges[0], edges[edges.length - 1] + size]);
  const per = new Map<string, number[]>();
  for (const r of rows) {
    const i = Math.floor((r.ts - edges[0]) / size); if (i < 0 || i >= edges.length) continue;
    let a = per.get(r.name); if (!a) { a = new Array(edges.length).fill(0); per.set(r.name, a); } a[i]++;
  }
  let best: { name: string; rho: number; calls: number } | null = null;
  for (const [name, counts] of per) {
    const calls = counts.reduce((a, b) => a + b, 0);
    if (calls < 20) continue;
    const pts = counts.map((c, i) => [c, series[i]] as [number, number | null]).filter((p): p is [number, number] => p[1] != null);
    if (pts.length < 6) continue;
    const rho = spearman(pts);
    if (rho >= 0.6 && (!best || rho > best.rho)) best = { name, rho, calls };
  }
  return best;
}

/** The version a service ran at a time (the latest first seen before it). */
const versionAt = (db: Db, service: string, ts: number) =>
  db.get<{ version: string; first: number }>('SELECT version, COALESCE(http_first, first) first FROM trace_versions WHERE service = ? AND COALESCE(http_first, first) <= ? ORDER BY COALESCE(http_first, first) DESC LIMIT 1', service, ts);

export function investigateForecast(db: Db, id: number, now = Date.now()): ForecastInvestigation | null {
  const row = db.get<ForecastRow>('SELECT * FROM forecasts WHERE id = ?', id);
  if (!row) return null;
  const f = view(row, now);
  const d = JSON.parse(row.detail || '{}') as { points?: Array<[number, number]>; start?: number | null; started?: StartedWith | null } & Record<string, unknown>;
  const rise = d.start ?? d.points?.[0]?.[0] ?? now - 3 * HOUR;
  const span = Math.min(24 * HOUR, Math.max(HOUR, now - rise));
  const w = { from: rise, to: now }, before = { from: rise - span, to: rise - 1 };
  const started = d.started ?? null;

  const facts: ForecastFact[] = [];
  const fact = (kind: ForecastFact['kind'], text: string, link?: string) => { const fid = `E${facts.length + 1}`; facts.push({ id: fid, kind, text, ...(link ? { link } : {}) }); return fid; };
  const steps: DeepStep[] = [];
  let conclusion: ForecastInvestigation['conclusion'] = null;
  let target: ForecastInvestigation['target'] = null;
  const ruledOut: string[] = [];
  const step = (after: string | null, question: string, state: DeepStep['state'], answer: string, kind: ForecastFact['kind'] = 'step', link?: string): string | null => {
    if (steps.length >= MAX_STEPS) return null;
    const sid = `D${steps.length + 1}`;
    steps.push({ id: sid, after, question, answer, state, facts: state === 'no_data' ? [] : [fact(kind, answer, link)], ...(link ? { link } : {}) });
    return sid;
  };
  const conclude = (text: string, confidence: 'high' | 'medium') => { if (!conclusion) conclusion = { text, confidence }; };

  // The release question every kind with a release line asks: from the card's own "started with" record.
  const releaseStep = (after: string | null, verb: string): string | null => {
    if (!started) return step(after, 'Since which release?', 'no_data', 'No version is known for it, so there is no release to compare.');
    if (started.withRelease) {
      const prev = started.previousGrew === false && started.previous ? `; ${started.previous} didn't` : started.previousGrew && started.previous ? `; ${started.previous} did too, so it may be older than this release` : '';
      if (started.previousGrew) ruledOut.push(`the release ${started.version} alone`);
      return step(after, 'Since which release?', 'found', `${started.version}: it began to ${verb} ${started.start && started.start - started.deployedAt < 20 * 60000 ? 'right after it was deployed' : 'after it was deployed'}${prev}.`, 'release', `/releases?service=${encodeURIComponent(row.service)}`);
    }
    ruledOut.push(`a release (${started.version} ran before it began)`);
    return step(after, 'Since which release?', 'clear', `Not with a release: ${started.version} has run since ${clock(started.deployedAt)}, before it began to ${verb}.`, 'release', `/releases?service=${encodeURIComponent(row.service)}`);
  };
  const newRelease = () => (started?.withRelease && !started.previousGrew ? started.version : null);

  let why = 'Each answer decides the next question; rules in code, no AI, and no data means "no data", never a guess.';
  switch (row.kind) {
    case 'memory': {
      const col = d.track === 'heap' ? 'heap_used' : 'rss';
      const MB = 1024 * 1024;
      // 1. One instance, or all of them? Growth: the lowest in the last hour against the lowest in the first.
      const growth = (inst: string) => {
        const lo = (a: number, b: number) => db.get<{ v: number | null }>(`SELECT MIN(${col}) v FROM runtime WHERE service = ? AND instance = ? AND ts >= ? AND ts < ?`, row.service, inst, a, b)?.v;
        const a = lo(w.from, Math.min(w.to, w.from + HOUR)), b = lo(Math.max(w.from, w.to - HOUR), w.to + 1);
        return a == null || b == null ? null : (b - a) / MB;
      };
      const others = db.all<{ instance: string }>(`SELECT DISTINCT instance FROM runtime WHERE service = ? AND instance IS NOT NULL AND instance != ? AND ts >= ? AND ts <= ? AND ${col} IS NOT NULL`, row.service, row.instance ?? '', w.from, w.to).map((r) => r.instance);
      const mine = row.instance ? growth(row.instance) : null;
      const theirs = others.map((i) => ({ i, g: growth(i) })).filter((x): x is { i: string; g: number } => x.g != null);
      const q1 = `Only ${row.instance ?? row.service}, or every instance of ${row.service}?`;
      let s1: string | null;
      if (!theirs.length || mine == null) s1 = step(null, q1, 'no_data', `${row.instance ?? row.service} is the only instance with memory samples in this time.`);
      else {
        const alike = theirs.filter((x) => x.g >= Math.max(20, mine * 0.5));
        s1 = alike.length
          ? step(null, q1, 'found', `Every instance: ${row.instance} grew ${Math.round(mine)} MB, and ${alike.length} of ${theirs.length} others grew alike (${alike.slice(0, 3).map((x) => `${x.i} ${Math.round(x.g)} MB`).join(', ')}). It is the code, not one machine.`, 'runtime', `/profiler?service=${encodeURIComponent(row.service)}`)
          : step(null, q1, 'clear', `Only ${row.instance}: it grew ${Math.round(mine)} MB while ${theirs.length === 1 ? theirs[0].i : `the ${theirs.length} others`} stayed flat (${theirs.slice(0, 3).map((x) => `${x.i} ${x.g >= 0 ? '+' : ''}${Math.round(x.g)} MB`).join(', ')}). Something only it does: a job it runs, its own traffic.`, 'runtime', `/profiler?service=${encodeURIComponent(row.service)}`);
      }
      const s2 = releaseStep(s1, 'grow');
      // 3. Which route does it grow with? Memory added per 15 minutes against each route's calls in those 15 minutes.
      const size = 15 * 60000, edges = bucketsOf(w.from, w.to, size);
      const lows = edges.map((e) => db.get<{ v: number | null }>(`SELECT MIN(${col}) v FROM runtime WHERE service = ?${row.instance ? ' AND instance = ?' : ''} AND ts >= ? AND ts < ?`, ...[row.service, ...(row.instance ? [row.instance] : []), e, e + size])?.v ?? null);
      const added = lows.map((v, i) => (i === 0 || v == null || lows[i - 1] == null ? null : (v - lows[i - 1]!) / MB));
      const r = routeThatFollows(db, row.service, row.instance, edges, size, added);
      const q3 = 'Which route does it grow with?';
      if (edges.length < 6) step(s2 ?? s1, q3, 'no_data', `It has risen for ${Math.round((w.to - w.from) / 60000)} min; matching it against routes needs 90 min or more.`);
      else if (!r) step(s2 ?? s1, q3, 'clear', 'None: no route\'s calls rise and fall with the memory it adds. Look for something that runs on a timer, or a cache that only grows.');
      else {
        step(s2 ?? s1, q3, 'found', `${r.name}: memory grows in the quarter-hours it runs most (ρ ${r.rho.toFixed(2)}, ${r.calls} calls).`, 'step', opLink(row.service, r.name));
        const v = newRelease();
        target = { kind: 'route', service: row.service, name: r.name, version: v, why: `memory grows with its calls${v ? ` since ${v}` : ''}` };
        conclude(`${row.instance ?? row.service} keeps memory each time ${r.name} runs${v ? `, since ${v}` : ''}: a leak in that route (a cache, a listener or a list that only grows).`, v ? 'high' : 'medium');
      }
      const v = newRelease();
      if (v) conclude(`Memory began to grow with ${v}${started?.previous ? `, and ${started.previous} didn't` : ''}: look at what ${v} changed.`, 'medium');
      break;
    }
    case 'threadpool': {
      const s1 = releaseStep(null, 'queue');
      const size = 15 * 60000, edges = bucketsOf(w.from, w.to, size);
      const qs = edges.map((e) => db.get<{ v: number | null }>(`SELECT AVG(tp_queue) v FROM runtime WHERE service = ?${row.instance ? ' AND instance = ?' : ''} AND ts >= ? AND ts < ?`, ...[row.service, ...(row.instance ? [row.instance] : []), e, e + size])?.v ?? null);
      const r = routeThatFollows(db, row.service, row.instance, edges, size, qs);
      const q = 'Which route does the queue follow?';
      if (edges.length < 6) step(s1, q, 'no_data', `The queue has grown for ${Math.round((w.to - w.from) / 60000)} min; matching it against routes needs 90 min or more.`);
      else if (!r) step(s1, q, 'clear', 'None: no route\'s calls rise and fall with the queue. Look for a timer or a background loop that blocks threads.');
      else {
        step(s1, q, 'found', `${r.name}: the queue is longest in the quarter-hours it runs most (ρ ${r.rho.toFixed(2)}, ${r.calls} calls).`, 'step', opLink(row.service, r.name));
        const v = newRelease();
        target = { kind: 'route', service: row.service, name: r.name, version: v, why: `the thread pool queue follows its calls${v ? ` since ${v}` : ''}` };
        conclude(`${r.name} blocks thread-pool threads${v ? ` since ${v}` : ''}: work queues when it runs. Usually sync-over-async (.Result, .Wait()) or blocking I/O in it.`, v ? 'high' : 'medium');
      }
      const v = newRelease();
      if (v) conclude(`The thread pool began to queue with ${v}: look at what ${v} changed for blocking calls.`, 'medium');
      break;
    }
    case 'pool': {
      const hd = connectionHolds(db, [row.service], w), hb = connectionHolds(db, [row.service], before);
      const all = hd.reduce((a, x) => a + x.total, 0);
      const top = hd.sort((a, b) => b.total - a.total)[0];
      const q1 = `Waits for ${row.name} grow: who holds the connections?`;
      if (!top || all <= 0) { step(null, q1, 'no_data', 'No database calls were sampled in this time, so who holds the connections is unknown.'); break; }
      const share = top.total / all;
      const was = hb.find((r) => r.name === top.name);
      const s1 = step(null, q1, share >= 0.3 ? 'found' : 'clear', `${top.name} holds one ${fmtMs(top.avg)} per request${was ? ` (${fmtMs(was.avg)} before it began)` : ''}: ${pct(share)} of all connection time.`, 'database', opLink(row.service, top.name));
      if (share < 0.3) { conclude('No one route holds most connections: the pool is short for the load, or the database got slower for everyone.', 'medium'); break; }
      const mins = (x: { from: number; to: number }) => Math.max(1, (x.to - x.from) / 60000);
      if (was && top.avg >= 1.5 * was.avg && top.avg - was.avg >= 20) {
        const vs = holdsByVersion(db, row.service, top.name, { from: before.from, to: w.to });
        let jump: string | null = null;
        for (let i = 1; i < vs.length; i++) if (vs[i][1].held / vs[i][1].n >= 1.5 * (vs[i - 1][1].held / vs[i - 1][1].n)) { jump = vs[i][0]; step(s1, 'Since which release does it hold them longer?', 'found', `${jump}: ${fmtMs(vs[i][1].held / vs[i][1].n)} a request, ${fmtMs(vs[i - 1][1].held / vs[i - 1][1].n)} on ${vs[i - 1][0]}.`, 'release', `/releases?service=${encodeURIComponent(row.service)}`); break; }
        if (!jump) step(s1, 'Since which release does it hold them longer?', vs.length >= 2 ? 'clear' : 'no_data', vs.length >= 2 ? 'Every version holds them about as long: its queries take longer (more rows, a missing index), or it calls out while a connection is open.' : 'Only one version ran in this time.');
        target = { kind: 'route', service: row.service, name: top.name, version: jump, why: `it holds a database connection ${fmtMs(top.avg)} per request (${fmtMs(was.avg)} before)` };
        conclude(`${top.name} holds a database connection ${fmtMs(top.avg)} per request (${fmtMs(was.avg)} before)${jump ? ` since ${jump}` : ''}, ${pct(share)} of all connection time: at this rate the pool runs out.`, 'high');
      } else if (was && top.calls / mins(w) >= 1.5 * (was.calls / mins(before))) {
        step(s1, `Does ${top.name} run more often?`, 'found', `Yes: ${r1(top.calls / mins(w))} per minute, ${r1(was.calls / mins(before))} before it began.`, 'load', opLink(row.service, top.name));
        conclude(`${top.name} runs ${r1((top.calls / mins(w)) / (was.calls / mins(before)))}× as often and holds a connection ${fmtMs(top.avg)} each time: more traffic than the pool is sized for.`, 'medium');
      } else conclude(`${top.name} holds the most connection time: ${fmtMs(top.avg)} per request, ${pct(share)} of the total.`, 'medium');
      break;
    }
    case 'backlog': {
      const q = row.name;
      const stats = (x: { from: number; to: number }) => db.get<{ n: number; d: number | null; inst: number }>(
        "SELECT COUNT(*) n, AVG(duration) d, COUNT(DISTINCT instance) inst FROM traces WHERE kind = 'job' AND service = ? AND queue = ? AND ts >= ? AND ts <= ?", row.service, q, x.from, x.to)!;
      const a = stats(before), b = stats(w);
      const perH = (n: number, x: { from: number; to: number }) => n / Math.max(1 / 60, (x.to - x.from) / HOUR);
      const q1 = `Jobs on ${q} wait longer: more coming in, fewer workers, or each job slower?`;
      if (a.n < 5 || b.n < 5) { step(null, q1, 'no_data', `Too few jobs ran on ${q} to compare (${a.n} before it began, ${b.n} since).`); break; }
      const rateUp = perH(b.n, w) >= 1.5 * perH(a.n, before), slower = b.d != null && a.d != null && b.d >= 1.5 * a.d, fewer = b.inst < a.inst;
      if (slower) {
        const s1 = step(null, q1, 'found', `Each job is slower: ${fmtMs(b.d!)}, ${fmtMs(a.d!)} before it began (${r1(perH(b.n, w))} an hour, ${r1(perH(a.n, before))} before).`, 'step', `/jobs?service=${encodeURIComponent(row.service)}`);
        const per = (x: { from: number; to: number }) => new Map(db.all<{ name: string; d: number; n: number }>("SELECT name, AVG(duration) d, COUNT(*) n FROM traces WHERE kind = 'job' AND service = ? AND queue = ? AND ts >= ? AND ts <= ? GROUP BY name", row.service, q, x.from, x.to).map((r) => [r.name, r]));
        const pa = per(before), pb = per(w);
        const job = [...pb.values()].filter((r) => pa.get(r.name) && r.n >= 3).map((r) => ({ ...r, grew: r.d - pa.get(r.name)!.d, was: pa.get(r.name)!.d })).sort((x, y) => y.grew * y.n - x.grew * x.n)[0];
        if (job && job.d >= 1.5 * job.was) {
          const s2 = step(s1, 'Which job?', 'found', `${job.name}: ${fmtMs(job.d)} a run, ${fmtMs(job.was)} before.`, 'step', opLink(row.service, job.name, 'job'));
          const vs = db.all<{ version: string; d: number; n: number; first: number }>("SELECT version, AVG(duration) d, COUNT(*) n, MIN(ts) first FROM traces WHERE kind = 'job' AND service = ? AND name = ? AND version IS NOT NULL AND ts >= ? AND ts <= ? GROUP BY version HAVING n >= 3 ORDER BY first", row.service, job.name, before.from, w.to);
          let jump: string | null = null;
          for (let i = 1; i < vs.length; i++) if (vs[i].d >= 1.5 * vs[i - 1].d) { jump = vs[i].version; step(s2, 'Since which release?', 'found', `${jump}: ${fmtMs(vs[i].d)} a run, ${fmtMs(vs[i - 1].d)} on ${vs[i - 1].version}.`, 'release', `/releases?service=${encodeURIComponent(row.service)}`); break; }
          if (!jump) step(s2, 'Since which release?', vs.length >= 2 ? 'clear' : 'no_data', vs.length >= 2 ? 'Every version runs it about as slowly: what it works on grew, or something it calls got slower.' : 'Only one version ran it in this time.');
          target = { kind: 'job', service: row.service, name: job.name, version: jump, why: `each run takes ${fmtMs(job.d)} (${fmtMs(job.was)} before)` };
          conclude(`${job.name} got slower${jump ? ` with ${jump}` : ''}: ${fmtMs(job.d)} a run (${fmtMs(job.was)} before), so the workers fall behind on ${q}.`, jump ? 'high' : 'medium');
        }
      } else if (rateUp) {
        step(null, q1, 'found', `More coming in: ${r1(perH(b.n, w))} jobs an hour, ${r1(perH(a.n, before))} before it began; each still takes ${fmtMs(b.d ?? 0)}.`, 'load', `/jobs?service=${encodeURIComponent(row.service)}`);
        conclude(`More jobs arrive on ${q} than the workers finish (${r1(perH(b.n, w))} an hour, ${r1(perH(a.n, before))} before): add workers, or find what enqueues more.`, 'medium');
      } else if (fewer) {
        step(null, q1, 'found', `Fewer workers: ${b.inst} instance${b.inst === 1 ? '' : 's'} ran its jobs, ${a.inst} before it began.`, 'runtime', `/services`);
        conclude(`Fewer workers take jobs from ${q} (${b.inst}, ${a.inst} before): one stopped, or was scaled down.`, 'medium');
      } else step(null, q1, 'clear', `None of them: about as many jobs (${r1(perH(b.n, w))} an hour), as many workers, each as fast. The wait may come from the broker, or from jobs that retry.`);
      break;
    }
    case 'llm_budget': {
      const scope = d.scope as string | undefined, who = d.who as string | null | undefined;
      const where = scope === 'tenant' && who ? ' AND tenant_id = ?' : scope === 'user' && who ? ' AND user_id = ?' : '';
      const wargs = where ? [who!] : [];
      // The rise may be the month itself: compare the last day against the six before it.
      const dw = { from: Math.max(w.from, now - 24 * HOUR), to: now }, db0 = { from: dw.from - 6 * 24 * HOUR, to: dw.from - 1 };
      const perH = (x: { from: number; to: number }) => Math.max(1, (x.to - x.from) / HOUR);
      const dims: Array<[string, string]> = [['operation', 'route'], ['model', 'model'], ...(scope === 'tenant' ? [] : [['tenant_id', 'tenant'] as [string, string]]), ...(scope === 'user' ? [] : [['user_id', 'user'] as [string, string]])];
      type Best = { col: string; label: string; key: string; now: number; was: number; calls: number; callsWas: number };
      let best: Best | null = null, route: Best | null = null;
      for (const [col, label] of dims) {
        const q = (x: { from: number; to: number }) => new Map(db.all<{ k: string | null; c: number; n: number }>(`SELECT ${col} k, SUM(cost) c, COUNT(*) n FROM llm_calls WHERE ts >= ? AND ts <= ?${where} GROUP BY ${col}`, x.from, x.to, ...wargs).filter((r) => r.k).map((r) => [r.k!, r]));
        const a = q(db0), b = q(dw);
        for (const [k, r] of b) {
          const nowH = (r.c ?? 0) / perH(dw), wasH = (a.get(k)?.c ?? 0) / perH(db0);
          const cand = { col, label, key: k, now: nowH, was: wasH, calls: r.n / perH(dw), callsWas: (a.get(k)?.n ?? 0) / perH(db0) };
          if (nowH - wasH > (best ? best.now - best.was : 0)) best = cand;
          if (col === 'operation' && nowH - wasH > (route ? route.now - route.was : 0)) route = cand;
        }
      }
      // A route is what a fix changes: prefer it when it carries most of the rise (a model or a user then shows up in its answers).
      if (best && route && route.now - route.was >= 0.7 * (best.now - best.was)) best = route;
      const q1 = `Who spends ${scope === 'tenant' && who ? `${who}'s` : scope === 'user' && who ? `${who}'s` : 'the'} AI budget faster?`;
      if (!best || best.now < 1.3 * best.was || best.now - best.was < 0.01) { step(null, q1, best ? 'clear' : 'no_data', best ? 'No one more than before: the last day spent at the pace of the week before it. The budget is small for the usual spend.' : 'No priced AI calls in the last week.'); if (best) ruledOut.push('a change in spending'); break; }
      const s1 = step(null, q1, 'found', `The ${best.label} ${best.key}: ${money(best.now)} an hour in the last day, ${money(best.was)} before.`, 'load', '/llm/spend');
      const more = best.calls >= 1.5 * Math.max(best.callsWas, 0.01), dearer = best.calls > 0 && best.callsWas > 0 && best.now / best.calls >= 1.5 * (best.was / best.callsWas);
      const mix = (x: { from: number; to: number }) => db.get<{ m: string | null }>(`SELECT model m FROM llm_calls WHERE ${best!.col} = ? AND ts >= ? AND ts <= ?${where} GROUP BY model ORDER BY SUM(cost) DESC LIMIT 1`, best!.key, x.from, x.to, ...wargs)?.m;
      const mNow = best.col === 'model' ? null : mix(dw), mWas = best.col === 'model' ? null : mix(db0);
      const switched = mNow && mWas && mNow !== mWas ? ` It moved to ${mNow} (mostly ${mWas} before).` : '';
      const s2 = step(s1, 'More calls, or each call costs more?', 'found', best.callsWas === 0 ? `New: no AI calls before; ${r1(best.calls)} an hour now, ${money(best.now / Math.max(best.calls, 0.01))} each.`
        : dearer ? `Each call costs more: ${money(best.now / best.calls)} a call, ${money(best.was / best.callsWas)} before${more ? `, and ${r1(best.calls / best.callsWas)}× as many calls` : ''}.${switched}`
        : more ? `More calls: ${r1(best.calls)} an hour, ${r1(best.callsWas)} before, at about the same cost each.`
 : `Both a little: ${r1(best.calls)} calls an hour (${r1(best.callsWas)} before), ${money(best.now / Math.max(best.calls, 0.01))} a call.`, 'load', '/llm/calls');
      // Since when: the first hour of the last week its cost passed twice its earlier pace.
      const hours = db.all<{ h: number; c: number }>(`SELECT CAST(ts / ${HOUR} AS INTEGER) h, SUM(cost) c FROM llm_calls WHERE ${best.col} = ? AND ts >= ? AND ts <= ?${where} GROUP BY h ORDER BY h`, best.key, db0.from, now, ...wargs);
      const first = hours.find((h) => h.c >= 2 * Math.max(best!.was, 0.001));
      let v: { version: string; first: number } | undefined;
      if (first && s2) {
        const at = first.h * HOUR;
        const svc = best.col === 'operation' ? db.get<{ service: string }>('SELECT service FROM llm_calls WHERE operation = ? AND service IS NOT NULL LIMIT 1', best.key)?.service : undefined;
        v = svc ? versionAt(db, svc, at + HOUR) : undefined;
        const tied = v && v.first >= at - 2 * HOUR && v.first <= at + HOUR;
        step(s2, 'Since when?', 'found', `Since ${clock(at)}${tied ? `, when ${v!.version} came up` : ''}.`, tied ? 'release' : 'load', tied ? `/releases?service=${encodeURIComponent(svc!)}` : undefined);
        if (!tied) v = undefined;
        if (best.col === 'operation' && svc) target = { kind: 'route', service: svc, name: best.key, version: v?.version ?? null, why: dearer ? `each AI call it makes costs ${money(best.now / best.calls)} (${money(best.was / best.callsWas)} before)` : `it makes ${r1(best.calls)} AI calls an hour (${r1(best.callsWas)} before)` };
      }
      conclude(`The ${best.label} ${best.key} spends ${money(best.now)} an hour (${money(best.was)} before)${dearer ? `, each call costing more${mNow && mWas && mNow !== mWas ? ` on ${mNow}` : ''}` : more ? ', with more calls' : ''}${v ? ` since ${v.version}` : first ? ` since ${clock(first.h * HOUR)}` : ''}.`, v || best.label !== 'route' ? 'high' : 'medium');
      break;
    }
    case 'errors': {
      const fp = d.fingerprint as string | undefined;
      if (!fp) { why = 'No error group is recorded for it.'; break; }
      const routes = db.all<{ name: string; n: number }>('SELECT name, COUNT(*) n FROM traces WHERE fingerprint = ? AND ts >= ? AND ts <= ? GROUP BY name ORDER BY n DESC LIMIT 3', fp, w.from, w.to);
      const total = routes.reduce((a, r) => a + r.n, 0);
      const s1 = routes.length
        ? step(null, 'Which route throws it?', 'found', `${routes[0].name}: ${routes[0].n} of the ${total} in this time${routes.length > 1 ? `; also ${routes.slice(1).map((r) => r.name).join(', ')}` : ''}.`, 'step', opLink(row.service, routes[0].name))
        : step(null, 'Which route throws it?', 'no_data', 'No traced request carries it in this time.');
      const s2 = releaseStep(s1, 'climb');
      step(s2 ?? s1, 'What does the error investigation say?', 'found', 'It has the suspect line and Fix with AI for this error.', 'link', `/errors/${encodeURIComponent(fp)}`);
      if (routes.length) { const v = newRelease(); target = null; conclude(`${routes[0].name} throws it more and more${v ? ` since ${v}` : ''}: open the error for the line it throws from.`, 'medium'); }
      break;
    }
    default:
      why = 'No deeper questions for this kind yet: the card\'s Why says what the line rests on.';
  }

  const ran = steps.length > 0;
  const c = conclusion as ForecastInvestigation['conclusion'];
  const summary = c ? `Most likely: ${c.text.charAt(0).toLowerCase() === c.text.charAt(0) || /^[A-Z]{2,}|^(GET|POST|PUT|PATCH|DELETE) /.test(c.text) ? c.text : c.text.charAt(0).toLowerCase() + c.text.slice(1)}` : ran ? 'No cause found yet: nothing was guessed, and what could not be answered says "no data".' : why;
  return {
    id: row.id, kind: row.kind, title: f.title, service: row.service, instance: row.instance, state: row.state, computed: now,
    forecast: { what: f.what, rangeWords: f.rangeWords, basis: f.basis, releaseText: f.releaseText ?? null, link: f.link },
    ran, why: ran ? why : why, steps, conclusion: c, ruledOut, facts, target: c ? target : null, summary,
  };
}

/** Characters the prompt may take (a Cursor prompt link stays under 8,000 once URL-encoded). */
const FIX_MAX = 3600;

/** 0.31.4: Fix with AI on a forecast: prevent it, in the route or job the investigation pointed at. */
export function forecastFixPrompt(raw: ForecastInvestigation, base = ''): string | null {
  if (!raw.target || !raw.conclusion) return null;
  // Text addressed to an AI in what the agent would act on (a route name, a fact): no prompt, the same rule as incidents.
  if (injectionSignals([raw.target.name, raw.conclusion.text, ...raw.facts.map((f) => f.text)].join('\n')).length) return null;
  const inv = cleanValue(raw);
  const t = inv.target!;
  const L: string[] = [];
  L.push(`Prevent a production problem that Obzerver forecasts: ${inv.title}.`, '');
  L.push(`What Obzerver concluded: ${inv.conclusion!.text}`, '');
  L.push(`Where: the ${t.kind === 'job' ? 'job' : 'route'} ${t.name} in ${t.service}${t.version ? `, since release ${t.version}` : ''}: ${t.why}.`);
  L.push('', 'Evidence:');
  for (const f of inv.facts.slice(0, 6)) L.push(`- ${f.text.replace(/\r?\n/g, ' ')}`);
  if (inv.ruledOut.length) L.push('', `Ruled out: ${inv.ruledOut.join(', ')}.`);
  L.push('', `Why it is forecast: ${inv.forecast.basis}`);
  L.push('', `Note: ${DATA_NOTICE}`);
  L.push('', 'Do this:');
  const look = { memory: 'what it keeps after the request ends (a cache with no limit, listeners added per call, a list or map that only grows)', threadpool: 'blocking calls on thread-pool threads (.Result, .Wait(), synchronous I/O, locks held across awaits)', pool: 'how long it keeps a database connection (queries in a loop, a transaction held across other calls, a missing index)', backlog: 'why each run takes longer (more data per run, a slower query or call, work that could be batched)', llm_budget: 'its AI calls (calls in a loop, prompts that grew, a costlier model, retries)' }[inv.kind as 'memory'] ?? 'the cause above';
  L.push(`1. Find the code for ${t.name}${t.version ? ` and what ${t.version} changed in it` : ''}. Look at ${look}. Confirm it explains the evidence before changing anything; if it doesn't, stop and say what you found.`);
  L.push('2. Make the smallest change that removes the cause. No refactoring around it.');
  L.push('3. Add a test that pins it (memory or calls per request, the time per run, the cost per call).');
  L.push('4. Run the tests.');
  L.push('5. Summarize the cause, the change, and how it addresses the evidence.');
  L.push('', `More: ${base}/forecasts/${inv.id}/investigate. With the Obzerver MCP server: get_forecast_investigation (id ${inv.id}).`);
  const p = L.join('\n');
  return p.length <= FIX_MAX ? p : p.slice(0, FIX_MAX);
}

/** Markdown for "Copy investigation for AI". */
export function forecastInvestigationMarkdown(raw: ForecastInvestigation): string {
  const inv = cleanValue(raw);
  const L: string[] = [`# Forecast investigation: ${inv.title}`, '', `> ${DATA_NOTICE}`, '', inv.summary, '', `## The forecast`, '', inv.forecast.basis];
  if (inv.forecast.releaseText) L.push('', inv.forecast.releaseText);
  if (inv.steps.length) {
    L.push('', '## Questions');
    for (const s of inv.steps) L.push(`- ${s.after ? '  ' : ''}**${s.question}** ${s.answer}${s.facts.length ? ` (${s.facts.join(', ')})` : ''}`);
  }
  if (inv.conclusion) L.push('', `**${inv.conclusion.confidence === 'high' ? 'Found' : 'Likely'}:** ${inv.conclusion.text}`);
  if (inv.ruledOut.length) L.push('', `Ruled out: ${inv.ruledOut.join(', ')}.`);
  if (inv.facts.length) { L.push('', '## Evidence'); for (const f of inv.facts) L.push(`- ${f.id}: ${f.text}`); }
  return L.join('\n');
}
