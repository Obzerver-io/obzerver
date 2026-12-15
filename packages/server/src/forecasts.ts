// Forecasts (0.30.0): what is heading for a limit, before it gets there. Anomalies say what is unusual now; a
// forecast says what will break, when, and how sure we are, while there is still time to act:
//
//   memory    an instance's memory climbing toward its heap limit or its container's memory limit (out of memory)
//   pool      waits for a database connection getting longer, toward a second (requests stall, then time out)
//   slo       an SLO's error budget running out at the rate it is being spent
//   capacity  an app's busiest hours using more of its CPU (or event loop) day after day, toward 90%
//   backlog   (0.30.3) a job queue's wait getting longer, toward 15 minutes (jobs fall behind)
//   llm_budget (0.30.3) LLM spend heading past this month's budget (project, tenant or user) before the month ends
//   threadpool (0.30.4) a .NET instance's thread pool queue growing toward 100 waiting work items (starvation)
//   errors     (0.30.4) an error that happens more every hour (exponential growth), toward 100 an hour
//   disk       (0.30.4) the disk under Obzerver's own database filling up
//
// Each is a straight-line trend fitted robustly (Theil–Sen: the median of the slopes between points, so a few odd
// points don't tilt it) and projected to the limit. A forecast is made only when the trend is steady (rank
// correlation), the line fits, and there is enough history behind it; how far it projects beyond the history it
// was fitted on lowers its confidence. Memory is fitted on each 5 minutes' lowest value, so garbage collection's
// sawtooth doesn't look like growth, and a restart starts the line again.
//
// A forecast forms after 2 runs in a row, and ends as: came true (the limit was reached, or the instance stopped
// near it), went away (the trend stopped for 3 runs), or dismissed (by someone, for 24 hours). Ended forecasts are
// kept 90 days: Free shows the last 7; Obzerver Plus keeps the accuracy record and the full history.
import type { Db } from './db.js';
import { getSetting, setSetting } from './db.js';
import { DAY, HOUR } from './history.js';
import { burnRate, sloHistory, sloStatus, toSlo } from './slos.js';
import { costBy } from './llm.js';

export type ForecastKind = 'memory' | 'pool' | 'slo' | 'capacity' | 'backlog' | 'llm_budget' | 'threadpool' | 'errors' | 'disk';
export type ForecastState = 'pending' | 'forming' | 'came_true' | 'went_away' | 'dismissed';

export const KINDS: Record<ForecastKind, { label: string; unit: string }> = {
  memory: { label: 'Out of memory', unit: 'MB' },
  pool: { label: 'Connection pool saturation', unit: 'ms' },
  slo: { label: 'SLO budget runs out', unit: '%' },
  capacity: { label: 'CPU capacity', unit: '%' },
  backlog: { label: 'Job backlog', unit: 'min' },
  llm_budget: { label: 'LLM budget', unit: '$' },
  threadpool: { label: '.NET thread pool starvation', unit: 'items' },
  errors: { label: 'Growing error', unit: '/h' },
  disk: { label: "Obzerver's disk", unit: 'GB' },
};

/** Runs in a row a trend must hold before it is shown, and runs without it before it went away. */
export const FORM_AFTER = 2;
export const GONE_AFTER = 3;
/** How far ahead each kind looks: past this the forecast isn't made (too far to say). */
export const HORIZON: Record<ForecastKind, number> = { memory: 48 * HOUR, pool: 24 * HOUR, slo: 7 * DAY, capacity: 30 * DAY, backlog: 24 * HOUR, llm_budget: 31 * DAY, threadpool: 24 * HOUR, errors: 48 * HOUR, disk: 30 * DAY };
/** 0.30.4: work items waiting for a .NET thread: at this many, requests wait seconds for one. */
export const THREADPOOL_LIMIT = 100;
/** 0.30.4: an error this often (an hour) is no longer rare. */
export const ERRORS_LIMIT = 100;
/** 0.30.3: jobs waiting this long in their queue have fallen behind (emails, invoices, exports arrive late). */
export const BACKLOG_LIMIT_MIN = 15;
/** Below this a trend isn't a forecast; at or above LIKELY it is called likely (and can notify). */
export const MIN_CONFIDENCE = 0.5;
export const LIKELY = 0.7;
/** Connection waits this long: requests stall, and most pools' callers time out not long after. */
export const POOL_LIMIT_MS = 1000;
/** Memory limits are hit at this share (the process slows in garbage collection, then is killed). */
const MEM_AT = 0.95;
const CAPACITY_AT = 90;
const DISMISS_MS = DAY;
/** Ended forecasts are kept this long (Plus reads them for the accuracy record); Free lists the last 7 days. */
export const KEEP_MS = 90 * DAY;
export const FREE_HISTORY_MS = 7 * DAY;

export interface Candidate {
  kind: ForecastKind; service: string; instance: string | null; name: string;
  /** Now, the limit it heads for, and how fast (unit per hour). */
  value: number; limit: number; unit: string; slope: number;
  eta: number; confidence: number;
  /** 0.30.2: the earliest and latest plausible time (latest null: it may not get there), and when the rise began. */
  etaLo: number; etaHi: number | null; start: number | null;
  /** The points the line was fitted on [t, v], the line itself [t0, v0, t1, v1] (to the limit), and plain words. */
  points: Array<[number, number]>; line: [number, number, number, number]; basis: string;
  extra?: Record<string, unknown>;
}

export interface ForecastRow {
  id: number; key: string; kind: ForecastKind; service: string; instance: string | null; name: string; state: ForecastState;
  started: number; formed: number | null; ended: number | null; last_eval: number; hits: number; misses: number;
  value: number; limit_value: number; unit: string; slope: number; eta: number; first_eta: number; first_lo: number | null; first_hi: number | null; confidence: number;
  detail: string | null; outcome: string | null; anomaly_id: number | null; notified: number;
}

export interface ForecastTransition { kind: 'formed' | 'ended'; forecast: ForecastRow }

/** What was watched in the last run, and what couldn't be forecast yet (and why). */
export interface Coverage { at: number; watched: Record<ForecastKind, number>; waiting: Array<{ kind: ForecastKind; what: string; why: string }> }

// ---------------------------------------------------------------- statistics

/** Theil–Sen: the median of pairwise slopes, and the median intercept. Robust to a few outliers. */
export function theilSen(pts: Array<[number, number]>): { slope: number; intercept: number; slopeLo: number; slopeHi: number } {
  const slopes: number[] = [];
  // Many points: a deterministic subsample of pairs keeps it fast (pairs are O(n²)).
  const step = Math.max(1, Math.floor(pts.length / 120));
  for (let i = 0; i < pts.length; i += step) for (let j = i + 1; j < pts.length; j += step) {
    const dx = pts[j][0] - pts[i][0];
    if (dx !== 0) slopes.push((pts[j][1] - pts[i][1]) / dx);
  }
  const slope = median(slopes);
  // 0.30.2: how fast it could plausibly be going: the 20th and 80th percentile of the pairwise slopes.
  const sorted = slopes.sort((a, b) => a - b);
  const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : 0);
  return { slope, intercept: median(pts.map(([x, y]) => y - slope * x)), slopeLo: Math.min(slope, at(0.2)), slopeHi: Math.max(slope, at(0.8)) };
}

/**
 * 0.30.2: when it gets there, as a range. Early: at the fastest plausible rate; late: at the slowest (null when the
 * slowest plausible rate isn't rising at all: it may not get there).
 */
export function etaRange(now: number, gap: number, perMsLo: number, perMsHi: number): { lo: number; hi: number | null } {
  const lo = now + gap / Math.max(perMsHi, 1e-12);
  return { lo: Math.round(lo), hi: perMsLo > 0 ? Math.round(now + gap / perMsLo) : null };
}

/**
 * 0.30.2: where a rise began: a flat stretch, then a line. The break that explains the points best, when it explains
 * them clearly better than one line (null: rising for as long as there is data).
 */
export function riseStart(pts: Array<[number, number]>): number | null {
  const n = pts.length;
  if (n < 8) return null;
  const sse = (a: number, b: number, line: boolean) => {
    const seg = pts.slice(a, b);
    if (!line) { const m = seg.reduce((x, p) => x + p[1], 0) / seg.length; return seg.reduce((x, p) => x + (p[1] - m) ** 2, 0); }
    const mx = seg.reduce((x, p) => x + p[0], 0) / seg.length, my = seg.reduce((x, p) => x + p[1], 0) / seg.length;
    let sxy = 0, sxx = 0;
    for (const [x, y] of seg) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
    const b1 = sxx ? sxy / sxx : 0;
    return seg.reduce((acc, [x, y]) => acc + (y - (my + b1 * (x - mx))) ** 2, 0);
  };
  const one = sse(0, n, true);
  let best = Infinity, at = -1;
  for (let k = 3; k <= n - 4; k++) { const e = sse(0, k, false) + sse(k, n, true); if (e < best) { best = e; at = k; } }
  if (at < 0 || best > one * 0.6) return null;
  return pts[at][0];
}

export function median(v: number[]): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Spearman rank correlation of y with x: 1 = always rising. */
export function spearman(pts: Array<[number, number]>): number {
  const n = pts.length;
  if (n < 3) return 0;
  const rank = (v: number[]) => {
    const idx = v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(n);
    for (let i = 0; i < n;) { let j = i; while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; }
    return r;
  };
  const rx = rank(pts.map((p) => p[0])), ry = rank(pts.map((p) => p[1]));
  const mx = (n - 1) / 2;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - mx); dx += (rx[i] - mx) ** 2; dy += (ry[i] - mx) ** 2; }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}

/** How much of the spread the line explains (R², 0..1) for a given line. */
export function fitOf(pts: Array<[number, number]>, slope: number, intercept: number): number {
  const my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  let ss = 0, res = 0;
  for (const [x, y] of pts) { ss += (y - my) ** 2; res += (y - (slope * x + intercept)) ** 2; }
  return ss ? Math.max(0, 1 - res / ss) : 0;
}

/**
 * Confidence from how steady the trend is, how well the line fits, how much history there is (vs what the kind
 * needs), and how far beyond that history it projects (twice as far ahead as it has seen is less sure).
 */
export function confidenceOf({ rho, fit, span, need, ahead }: { rho: number; fit: number; span: number; need: number; ahead: number }): number {
  const history = Math.min(1, span / need);
  const reach = ahead <= span ? 1 : Math.sqrt(span / ahead);
  return Math.round(Math.max(0, Math.min(1, (0.55 * Math.max(0, rho) + 0.45 * fit) * (0.6 + 0.4 * history) * (0.55 + 0.45 * reach))) * 100) / 100;
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const MB = 1048576;
const human = (ms: number): string => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${Math.max(1, m)} min`;
  if (m < 48 * 60) { const hh = Math.floor(m / 60), mm = m % 60; return mm && hh < 10 ? `${hh} h ${mm} min` : `${Math.round(m / 60)} h`; }
  const h = ms / HOUR;
  return `${Math.round(h / 24)} days`;
};
export const inWords = human;

/** 0.30.2: "3–5 h", "20–40 min", "2–4 days", "40 min to 2 h", "3 h or later". */
export function rangeWords(loMs: number, hiMs: number | null): string {
  if (hiMs != null && hiMs <= 60000) return 'now';
  const lo = Math.max(60000, loMs);
  if (hiMs == null) return `${human(lo)} or later`;
  const hi = Math.max(lo, hiMs);
  const unit = (ms: number) => (ms < HOUR ? 'min' : ms < 48 * HOUR ? 'h' : 'days');
  // Over a day at the earliest and days at the latest: both in days ("2–3 days", not "47 h to 3 days").
  const u = unit(hi) === 'days' && lo >= DAY ? 'days' : unit(lo);
  if (u !== unit(hi)) return `${human(lo)} to ${human(hi)}`;
  const div = u === 'min' ? 60000 : u === 'h' ? HOUR : DAY;
  // Rounded outward (earliest down, latest up), so the range always holds both.
  const a = Math.max(1, Math.floor(lo / div)), b = Math.max(a, Math.ceil(hi / div));
  return a === b ? `${a} ${u === 'days' && a === 1 ? 'day' : u}` : `${a}–${b} ${u}`;
}

// ---------------------------------------------------------------- memory

/** Each 5 minutes' lowest and highest value. */
function buckets(rows: Array<{ ts: number; v: number }>, size: number): Array<{ t: number; lo: number; hi: number }> {
  const out = new Map<number, { t: number; lo: number; hi: number }>();
  for (const r of rows) {
    const k = Math.floor(r.ts / size);
    const b = out.get(k);
    if (!b) out.set(k, { t: k * size + size / 2, lo: r.v, hi: r.v });
    else { b.lo = Math.min(b.lo, r.v); b.hi = Math.max(b.hi, r.v); }
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

interface MemTrack { what: 'heap' | 'container'; rows: Array<{ ts: number; v: number }>; limit: number }

/** One memory track (heap vs V8's limit, or RSS vs the container's): a candidate, or why not. */
export function memoryTrend(track: MemTrack, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const size = 5 * 60000;
  let b = buckets(track.rows, size);
  // A restart (or a big release of memory) starts the line again: cut at the last drop of the floor by a third.
  let cut = false;
  for (let i = b.length - 1; i > 0; i--) if (b[i].lo < b[i - 1].lo * 0.67) { b = b.slice(i); cut = true; break; }
  const span = b.length ? b[b.length - 1].t - b[0].t : 0;
  if (b.length < 12 || span < HOUR - size) return { why: `${Math.round(span / 60000)} min of steady memory data so far; needs 1 hour` };
  // Where the rise began: a restart within the window (memory fell, then grows from there), or a flat stretch, then
  // the rise. (Data that simply starts later is a new instance: memory() uses its start.)
  const cutAt = cut ? b[0].t - size / 2 : null;
  const pts = b.map((x) => [x.t, x.lo / MB] as [number, number]);
  const { slope, intercept, slopeLo, slopeHi } = theilSen(pts);
  const perHour = slope * HOUR;
  const limit = (track.limit / MB) * MEM_AT;
  const rho = spearman(pts);
  const fit = fitOf(pts, slope, intercept);
  const rise = perHour * (span / HOUR);
  // The sawtooth above the floor: memory peaks this much higher, and the peaks are what hit the limit.
  const amp = median(b.map((x) => (x.hi - x.lo) / MB));
  const floorNow = slope * now + intercept;
  const peakNow = Math.max(b[b.length - 1].hi / MB, floorNow + amp);
  if (perHour <= 0 || rho < 0.7 || fit < 0.6 || rise < Math.max(20, (track.limit / MB) * 0.04)) return {};
  if (peakNow >= limit) return {};
  const eta = now + ((limit - floorNow - amp) / perHour) * HOUR;
  if (eta - now > HORIZON.memory) return {};
  const confidence = confidenceOf({ rho, fit, span, need: 2 * HOUR, ahead: eta - now });
  const label = track.what === 'heap' ? 'heap limit' : 'memory limit';
  const range = etaRange(now, limit - floorNow - amp, slopeLo, slopeHi);
  return {
    c: {
      value: r1(peakNow), limit: r1(limit), unit: 'MB', slope: r1(perHour), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: cutAt ?? riseStart(pts),
      points: pts.map(([t, v]) => [t, r1(v)]), line: [b[0].t, r1(slope * b[0].t + intercept + amp), Math.round(eta), r1(limit)],
      basis: `Its lowest memory after garbage collection grew ${r1(perHour)} MB an hour for the last ${human(span)}; at that rate it reaches ${Math.round(MEM_AT * 100)}% of its ${label} (${Math.round(track.limit / MB)} MB) in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}.`,
      extra: { track: track.what, limitMb: Math.round(track.limit / MB), sawtoothMb: r1(amp), floorMb: r1(floorNow), restarted: cutAt != null },
    },
  };
}

function memory(db: Db, now: number, cov: Coverage): Candidate[] {
  const from = now - 3 * HOUR;
  const rows = db.all<{ service: string; instance: string; ts: number; rss: number | null; heap_used: number | null; heap_limit: number | null; mem_limit: number | null }>(
    'SELECT service, instance, ts, rss, heap_used, heap_limit, mem_limit FROM runtime WHERE ts > ? AND ts <= ? AND instance IS NOT NULL ORDER BY ts', from, now);
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const k = `${r.service}\u0000${r.instance}`; let a = by.get(k); if (!a) { a = []; by.set(k, a); } a.push(r); }
  const out: Candidate[] = [];
  for (const [k, list] of by) {
    const [service, instance] = k.split('\u0000');
    // Gone quiet: nothing to forecast (the lifecycle decides what its last values meant).
    if (list[list.length - 1].ts < now - 10 * 60000) continue;
    cov.watched.memory++;
    const last = list[list.length - 1];
    const tracks: MemTrack[] = [];
    const heapLimit = last.heap_limit, memLimit = last.mem_limit;
    if (heapLimit && heapLimit > 0) tracks.push({ what: 'heap', limit: heapLimit, rows: list.filter((r) => r.heap_used != null).map((r) => ({ ts: r.ts, v: r.heap_used! })) });
    if (memLimit && memLimit > 0 && memLimit < 2 ** 50) tracks.push({ what: 'container', limit: memLimit, rows: list.filter((r) => r.rss != null).map((r) => ({ ts: r.ts, v: r.rss! })) });
    if (!tracks.length) { cov.waiting.push({ kind: 'memory', what: `${service} (${instance})`, why: 'no memory limit known (an older SDK, or OpenTelemetry without one)' }); continue; }
    let best: Candidate | null = null;
    let why: string | undefined;
    for (const t of tracks) {
      const r = memoryTrend(t, now);
      why ??= r.why;
      if (r.c && (!best || r.c.eta < best.eta)) best = { kind: 'memory', service, instance, name: instance, ...r.c };
    }
    // 0.30.2: where it began to grow. A restart in the window is the start; otherwise, an instance that started in the
    // last 12 hours (a deploy) and has grown since: its start. Else the break the trend found, if any.
    if (best && !best.extra?.restarted) {
      const first = db.get<{ t: number }>('SELECT MIN(ts) t FROM runtime WHERE service = ? AND instance = ? AND ts > ?', service, instance, now - 12 * HOUR)?.t;
      if (first && first > now - 12 * HOUR + 15 * 60000 && (best.start == null || best.start - first < 30 * 60000 || first < best.points[0][0])) best.start = first;
    }
    if (best) out.push(best);
    else if (why) cov.waiting.push({ kind: 'memory', what: `${service} (${instance})`, why });
  }
  return out;
}

// ---------------------------------------------------------------- connection pools

/** One pool's waits in 10-minute buckets over 3 hours: p95 wait per bucket (0 without waits). */
export function poolTrend(waits: Array<{ ts: number; d: number }>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const size = 10 * 60000, n = 18, from = now - n * size;
  const per: number[][] = Array.from({ length: n }, () => []);
  for (const w of waits) { const i = Math.floor((w.ts - from) / size); if (i >= 0 && i < n) per[i].push(w.d); }
  const withWaits = per.filter((x) => x.length).length;
  if (waits.length < 30 || withWaits < 6) return { why: `${waits.length} waits in 3 hours; needs 30 in at least an hour of it` };
  const p95 = (x: number[]) => { if (!x.length) return 0; const s = [...x].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
  const pts = per.map((x, i) => [from + i * size + size / 2, p95(x)] as [number, number]);
  const { slope, intercept, slopeLo, slopeHi } = theilSen(pts);
  const perHour = slope * HOUR;
  const rho = spearman(pts);
  const fit = fitOf(pts, slope, intercept);
  const firstHour = per.slice(0, 6).reduce((a, x) => a + x.length, 0), lastHour = per.slice(12).reduce((a, x) => a + x.length, 0);
  const nowV = Math.max(0, slope * now + intercept);
  if (perHour <= 0 || rho < 0.6 || fit < 0.5 || lastHour < Math.max(10, firstHour * 1.5) || nowV >= POOL_LIMIT_MS) return {};
  const eta = now + ((POOL_LIMIT_MS - nowV) / perHour) * HOUR;
  if (eta - now > HORIZON.pool) return {};
  const confidence = confidenceOf({ rho, fit, span: 3 * HOUR, need: 3 * HOUR, ahead: eta - now });
  const range = etaRange(now, POOL_LIMIT_MS - nowV, slopeLo, slopeHi);
  return {
    c: {
      value: Math.round(nowV), limit: POOL_LIMIT_MS, unit: 'ms', slope: Math.round(perHour), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(pts), points: pts.map(([t, v]) => [t, Math.round(v)]),
      line: [pts[0][0], Math.max(0, Math.round(slope * pts[0][0] + intercept)), Math.round(eta), POOL_LIMIT_MS],
      basis: `Calls waited for a connection ${lastHour} times in the last hour (${firstHour} in the hour 2 hours before), and the slowest waits grow ${Math.round(perHour)} ms an hour; at that rate they pass 1 second in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}.`,
      extra: { waitsLastHour: lastHour, waitsFirstHour: firstHour },
    },
  };
}

function pools(db: Db, now: number, cov: Coverage): Candidate[] {
  const rows = db.all<{ service: string; name: string; ts: number; d: number; size: number | null }>(
    "SELECT service, name, ts, duration d, pool_size size FROM spans WHERE kind = 'pool' AND ts > ? AND ts <= ?", now - 3 * HOUR, now);
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const k = `${r.service}\u0000${r.name}`; let a = by.get(k); if (!a) { a = []; by.set(k, a); } a.push(r); }
  const out: Candidate[] = [];
  for (const [k, list] of by) {
    const [service, name] = k.split('\u0000');
    cov.watched.pool++;
    const r = poolTrend(list.map((x) => ({ ts: x.ts, d: x.d })), now);
    const size = list.find((x) => x.size)?.size ?? null;
    if (r.c) out.push({ kind: 'pool', service, instance: null, name, ...r.c, extra: { ...r.c.extra, poolSize: size } });
    else if (r.why && list.length >= 5) cov.waiting.push({ kind: 'pool', what: `${service}: ${name}`, why: r.why });
  }
  return out;
}

// ---------------------------------------------------------------- SLOs

/** SLO forecasts start above 1.25× (not right at the edge, where they would come and go) and last while above 1×. */
const SLO_START = 1.25;

function slos(db: Db, now: number, cov: Coverage): Candidate[] {
  const out: Candidate[] = [];
  const held = new Set(db.all<{ name: string }>("SELECT name FROM forecasts WHERE kind = 'slo' AND state IN ('pending', 'forming')").map((r) => r.name));
  for (const row of db.all('SELECT * FROM slos')) {
    const slo = toSlo(row);
    cov.watched.slo++;
    const st = sloStatus(db, slo, now);
    const left = st.budgetRemaining;
    if (left == null) { cov.waiting.push({ kind: 'slo', what: slo.name, why: 'no events yet' }); continue; }
    if (left <= 0) continue;
    const h6 = burnRate(db, slo, 6 * HOUR, now), d1 = burnRate(db, slo, DAY, now);
    if (h6.rate == null || d1.rate == null || d1.total < 100) { cov.waiting.push({ kind: 'slo', what: slo.name, why: `${d1.total} events in the last day; needs 100` }); continue; }
    // Both the last 6 hours and the last day spend faster than the budget allows (by a margin, to start): a 1× burn spends the whole budget
    // over the SLO's window, so what is left lasts left × window ÷ burn.
    const floor = held.has(slo.name) ? 1 : SLO_START;
    if (h6.rate <= floor || d1.rate <= floor) continue;
    // 0.30.2: and still spending too fast in the last hour (a burst that is already over isn't a forecast).
    const h1 = burnRate(db, slo, HOUR, now);
    if (h1.rate != null && h1.total >= 20 && h1.rate <= 1) continue;
    const windowMs = slo.windowDays * DAY;
    const eta = now + (left * windowMs) / h6.rate;
    if (eta - now > Math.min(HORIZON.slo, windowMs)) continue;
    const agree = Math.min(h6.rate, d1.rate) / Math.max(h6.rate, d1.rate);
    const confidence = Math.round(Math.min(1, (0.45 + 0.45 * agree) * (d1.total >= 500 ? 1 : 0.8) * ((eta - now) <= DAY ? 1 : 0.9)) * 100) / 100;
    const perHour = (h6.rate / windowMs) * HOUR * 100;
    // The budget as it really went over the last two days (the SLO page's burn-down), ending at what is left now.
    const hist = sloHistory(db, slo, now).points.filter((p) => p.budget != null && p.t >= now - 2 * DAY).map((p) => [p.t, r1(p.budget!)] as [number, number]);
    // The range: at the faster and the slower of the two burns.
    const lo = Math.round(now + (left * windowMs) / Math.max(h6.rate, d1.rate)), hi = Math.round(now + (left * windowMs) / Math.min(h6.rate, d1.rate));
    out.push({
      kind: 'slo', service: slo.service || 'all apps', instance: null, name: slo.name,
      value: r1(left * 100), limit: 0, unit: '%', slope: -r1(perHour), eta: Math.round(eta), confidence, etaLo: lo, etaHi: hi,
      // Where the spending sped up: the budget's fall, flat before (turned upside down to find a rise).
      start: riseStart(hist.map(([t, v]) => [t, -v] as [number, number])),
      points: [...hist.filter((p) => p[0] < now - 60000), [now, r1(left * 100)]], line: [now, r1(left * 100), Math.round(eta), 0],
      basis: `${r1(left * 100)}% of its error budget is left, and it is being spent ${r1(h6.rate)}× faster than the SLO allows (${r1(d1.rate)}× over the last day); at that rate it runs out in ${rangeWords(lo - now, hi - now)}.`,
      extra: { sloId: slo.id, burn6h: r1(h6.rate), burn1d: r1(d1.rate), target: slo.target, windowDays: slo.windowDays },
    });
  }
  return out;
}

// ---------------------------------------------------------------- capacity

/** Daily busy-hours load (CPU share of its limit, or the event loop's busy share), per day: a candidate, or why not. */
export function capacityTrend(days: Array<[number, number]>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  if (days.length < 3) return { why: `${days.length} day${days.length === 1 ? '' : 's'} of data; needs 3` };
  const { slope, intercept, slopeLo, slopeHi } = theilSen(days);
  const perDay = slope * DAY;
  const rho = spearman(days);
  const fit = fitOf(days, slope, intercept);
  const nowV = slope * now + intercept;
  const span = days[days.length - 1][0] - days[0][0];
  if (perDay < 1 || rho < 0.8 || fit < 0.6 || perDay * (span / DAY) < 5 || nowV >= CAPACITY_AT) return {};
  const eta = now + ((CAPACITY_AT - nowV) / perDay) * DAY;
  if (eta - now > HORIZON.capacity) return {};
  const confidence = confidenceOf({ rho, fit, span, need: 7 * DAY, ahead: eta - now });
  const range = etaRange(now, CAPACITY_AT - nowV, slopeLo, slopeHi);
  return {
    c: {
      value: r1(nowV), limit: CAPACITY_AT, unit: '%', slope: r1(perDay / 24), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(days), points: days.map(([t, v]) => [t, r1(v)]),
      line: [days[0][0], r1(slope * days[0][0] + intercept), Math.round(eta), CAPACITY_AT],
      basis: `Its busiest hours use ${r1(perDay)} points more of its CPU each day (${days.length} days); at that rate they reach ${CAPACITY_AT}% in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}.`,
    },
  };
}

function capacity(db: Db, now: number, cov: Coverage): Candidate[] {
  const from = Math.floor((now - 7 * DAY) / DAY) * DAY;
  // Per hour and instance: the CPU's share of what the process may use (its container's quota, else its CPUs), or
  // the event loop's busy share, whichever is higher; per hour the busiest instance.
  const rows = db.all<{ service: string; h: number; v: number }>(
    `SELECT service, h, MAX(v) v FROM (
       SELECT service, instance, CAST(ts / ${HOUR} AS INTEGER) h,
              MAX(AVG(CASE WHEN cores > 0 THEN cpu / MIN(cores, COALESCE(NULLIF(cpu_limit, 0), cores)) END), COALESCE(AVG(elu), 0)) v
       FROM runtime WHERE ts > ? AND ts <= ? GROUP BY service, instance, h)
     WHERE v IS NOT NULL GROUP BY service, h`, from, now);
  const by = new Map<string, Map<number, number[]>>();
  for (const r of rows) {
    let m = by.get(r.service); if (!m) { m = new Map(); by.set(r.service, m); }
    const d = Math.floor((r.h * HOUR) / DAY);
    let a = m.get(d); if (!a) { a = []; m.set(d, a); } a.push(r.v);
  }
  const out: Candidate[] = [];
  const today = Math.floor(now / DAY);
  for (const [service, m] of by) {
    cov.watched.capacity++;
    // Whole days only (today is still filling), with most of their hours; the busy hours = the 90th percentile hour.
    const days = [...m.entries()].filter(([d, hs]) => d < today && hs.length >= 18).sort((a, b) => a[0] - b[0])
      .map(([d, hs]) => { const s = [...hs].sort((a, b) => a - b); return [d * DAY + DAY / 2, s[Math.floor(0.9 * (s.length - 1))]] as [number, number]; });
    const r = capacityTrend(days, now);
    if (r.c) out.push({ kind: 'capacity', service, instance: null, name: service, ...r.c });
    else if (r.why) cov.waiting.push({ kind: 'capacity', what: service, why: r.why });
  }
  return out;
}

// ---------------------------------------------------------------- job backlogs (0.30.3)

/** One queue's waits (minutes) in 10-minute buckets over 3 hours: the 95th percentile per bucket. */
export function backlogTrend(waits: Array<{ ts: number; m: number }>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const size = 10 * 60000, n = 18, from = now - n * size;
  const per: number[][] = Array.from({ length: n }, () => []);
  for (const w of waits) { const i = Math.floor((w.ts - from) / size); if (i >= 0 && i < n) per[i].push(w.m); }
  const filled = per.map((x, i) => [i, x] as const).filter(([, x]) => x.length);
  if (waits.length < 30 || filled.length < 9) return { why: `${waits.length} jobs in 3 hours; needs 30, spread over at least 1.5 hours` };
  const p95 = (x: number[]) => { const s2 = [...x].sort((a, b) => a - b); return s2[Math.min(s2.length - 1, Math.ceil(0.95 * s2.length) - 1)]; };
  // Only the buckets that ran jobs: a quiet 10 minutes says nothing about the wait.
  const pts = filled.map(([i, x]) => [from + i * size + size / 2, p95(x)] as [number, number]);
  const { slope, intercept, slopeLo, slopeHi } = theilSen(pts);
  const perHour = slope * HOUR;
  const rho = spearman(pts);
  const fit = fitOf(pts, slope, intercept);
  const half = (a: Array<[number, number]>) => median(a.map((p) => p[1]));
  const firstHour = half(pts.filter((p) => p[0] < from + HOUR)), lastHour = half(pts.filter((p) => p[0] >= now - HOUR));
  const nowV = Math.max(0, slope * now + intercept);
  if (perHour <= 0 || rho < 0.7 || fit < 0.5 || lastHour < Math.max(1, firstHour * 1.5) || nowV >= BACKLOG_LIMIT_MIN) return {};
  const eta = now + ((BACKLOG_LIMIT_MIN - nowV) / perHour) * HOUR;
  if (eta - now > HORIZON.backlog) return {};
  const confidence = confidenceOf({ rho, fit, span: pts[pts.length - 1][0] - pts[0][0], need: 3 * HOUR, ahead: eta - now });
  const range = etaRange(now, BACKLOG_LIMIT_MIN - nowV, slopeLo, slopeHi);
  return {
    c: {
      value: r1(nowV), limit: BACKLOG_LIMIT_MIN, unit: 'min', slope: r1(perHour), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(pts),
      points: pts.map(([t, v]) => [t, r1(v)]), line: [pts[0][0], r1(Math.max(0, slope * pts[0][0] + intercept)), Math.round(eta), BACKLOG_LIMIT_MIN],
      basis: `Its jobs wait longer and longer before they start: ${r1(lastHour)} min in the last hour (${r1(firstHour)} min two hours before), ${r1(perHour)} min more each hour; at that rate they wait over ${BACKLOG_LIMIT_MIN} minutes in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}.`,
      extra: { firstHourMin: r1(firstHour), lastHourMin: r1(lastHour) },
    },
  };
}

function backlogs(db: Db, now: number, cov: Coverage): Candidate[] {
  // Scheduled (cron) jobs don't wait in a queue; their "wait" is just how late the timer fired.
  const rows = db.all<{ service: string; queue: string; ts: number; w: number }>(
    "SELECT service, queue, ts, queue_wait w FROM traces WHERE kind = 'job' AND queue IS NOT NULL AND queue != 'cron' AND queue_wait IS NOT NULL AND ts > ? AND ts <= ?", now - 3 * HOUR, now);
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const k = `${r.service}\u0000${r.queue}`; let a = by.get(k); if (!a) { a = []; by.set(k, a); } a.push(r); }
  const out: Candidate[] = [];
  for (const [k, list] of by) {
    const [service, queue] = k.split('\u0000');
    cov.watched.backlog++;
    const r = backlogTrend(list.map((x) => ({ ts: x.ts, m: x.w / 60000 })), now);
    if (r.c) out.push({ kind: 'backlog', service, instance: null, name: queue, ...r.c });
    else if (r.why && list.length >= 5) cov.waiting.push({ kind: 'backlog', what: `${service}: ${queue}`, why: r.why });
  }
  return out;
}

// ---------------------------------------------------------------- LLM budgets (0.30.3)

/** The LLM budgets (Obzerver Plus sets them: Usage → LLM budget); none set, nothing to forecast. */
export function llmBudgetSetting(db: Db): { monthly: number | null; perTenant: number | null; perUser: number | null } | null {
  try {
    const b = JSON.parse(getSetting(db, 'llm_budget') || 'null') as { monthly?: number | null; perTenant?: number | null; perUser?: number | null } | null;
    if (!b || (!b.monthly && !b.perTenant && !b.perUser)) return null;
    return { monthly: b.monthly ?? null, perTenant: b.perTenant ?? null, perUser: b.perUser ?? null };
  } catch { return null; }
}

const monthStartOf = (t: number) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonthOf = (t: number) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const usd = (v: number) => `$${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`;

/**
 * Spent this month vs the budget, and the pace over the last day and the last 6 hours (and the month so far). The
 * budget is passed before the month ends at that pace: a forecast; after the month ends, the budget starts over.
 */
export function budgetTrend(o: { spent: number; budget: number; day: number; six: number; monthPace: number; points: Array<[number, number]>; covered: number }, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const { spent, budget } = o;
  if (spent >= budget || o.day <= 0) return {};
  const paces = [o.day / DAY, o.six / (6 * HOUR), o.monthPace].filter((x) => x > 0);
  const rate = o.day / DAY;
  const eta = now + (budget - spent) / rate;
  const end = nextMonthOf(now);
  if (eta >= end) return {};
  const fast = Math.max(...paces), slow = Math.min(...paces);
  const lo = Math.round(now + (budget - spent) / fast);
  const hi = Math.round(now + (budget - spent) / slow);
  const agree = slow / fast;
  const history = Math.min(1, o.covered / (3 * DAY));
  const confidence = Math.round(Math.min(1, (0.5 + 0.4 * agree) * (0.65 + 0.35 * history) * (eta - now <= 3 * DAY ? 1 : 0.9)) * 100) / 100;
  return {
    c: {
      value: Math.round(spent * 100) / 100, limit: budget, unit: '$', slope: Math.round(rate * HOUR * 100) / 100, eta: Math.round(eta), confidence,
      etaLo: lo, etaHi: hi >= end ? null : hi, start: null,
      points: o.points, line: [now, Math.round(spent * 100) / 100, Math.round(eta), budget],
      basis: `${usd(spent)} of this month's ${usd(budget)} is spent, and the last day spent ${usd(o.day)}; at that pace the budget is used up in ${rangeWords(lo - now, hi >= end ? null : hi - now)}, before the month ends (it starts over on the 1st).`,
      extra: { spentUsd: Math.round(spent * 100) / 100, budgetUsd: budget, lastDayUsd: Math.round(o.day * 100) / 100, monthEnd: end },
    },
  };
}

function llmBudgets(db: Db, now: number, cov: Coverage): Candidate[] {
  const b = llmBudgetSetting(db);
  if (!b) return [];
  const from = monthStartOf(now);
  const firstCall = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM llm_calls WHERE ts >= ?', from)?.t ?? null;
  if (firstCall == null) return [];
  const covered = now - firstCall;
  // Billed where the providers have reported (Obzerver Plus), estimated elsewhere.
  const sum = (col: string | null, a: number, z: number) => costBy(db, 'ts >= ? AND ts < ? AND cost IS NOT NULL', [a, z], col, a, z).by;
  const out: Candidate[] = [];
  const consider = (name: string, budget: number, col: string | null, key: string, month: Map<string, number>, day: Map<string, number>, six: Map<string, number>, where: string, args: Array<string>) => {
    cov.watched.llm_budget++;
    const spent = month.get(key) ?? 0;
    // Cumulative spend each hour this month (estimates, scaled to the total), for the chart.
    const hours = db.all<{ h: number; c: number }>(`SELECT CAST(ts / ${HOUR} AS INTEGER) h, SUM(cost) c FROM llm_calls WHERE ts >= ? AND ts <= ? AND cost IS NOT NULL${where} GROUP BY h ORDER BY h`, from, now, ...args);
    const est = hours.reduce((a, r) => a + r.c, 0) || 1;
    let acc = 0;
    const points = hours.map((r) => { acc += r.c; return [r.h * HOUR + HOUR, Math.round((acc / est) * spent * 100) / 100] as [number, number]; }).filter((p) => p[0] >= now - 3 * DAY);
    const r = budgetTrend({ spent, budget, day: day.get(key) ?? 0, six: six.get(key) ?? 0, monthPace: covered > 0 ? spent / covered : 0, points, covered }, now);
    if (r.c) out.push({ kind: 'llm_budget', service: 'LLM', instance: null, name, ...r.c, extra: { ...r.c.extra, scope: col == null ? 'project' : col === 'tenant_id' ? 'tenant' : 'user', who: key || null } });
  };
  const scopes: Array<[string | null, number | null]> = [[null, b.monthly], ['tenant_id', b.perTenant], ['user_id', b.perUser]];
  for (const [col, budget] of scopes) {
    if (!budget) continue;
    const month = sum(col, from, now + 1), day = sum(col, now - DAY, now + 1), six = sum(col, now - 6 * HOUR, now + 1);
    if (col == null) { consider('This month\'s LLM budget', budget, null, '', month, day, six, '', []); continue; }
    // The tenants (or users) that already spent a quarter of theirs: the ones that can pass it this month.
    const top = [...month.entries()].filter(([k, c]) => k && c >= budget * 0.25).sort((x, y) => y[1] - x[1]).slice(0, 5);
    for (const [k] of top) consider(`${col === 'tenant_id' ? 'Tenant' : 'User'} ${k}`, budget, col, k, month, day, six, ` AND ${col} = ?`, [k]);
  }
  return out;
}

// ---------------------------------------------------------------- .NET thread pools (0.30.4)

/** One instance's average thread pool queue in each 5 minutes over 3 hours. */
export function threadPoolTrend(rows: Array<{ ts: number; q: number }>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const b = new Map<number, number[]>();
  const size = 5 * 60000;
  for (const r of rows) { const k = Math.floor(r.ts / size); let a = b.get(k); if (!a) { a = []; b.set(k, a); } a.push(r.q); }
  const pts = [...b.entries()].sort((x, y) => x[0] - y[0]).map(([k, a]) => [k * size + size / 2, a.reduce((x, y) => x + y, 0) / a.length] as [number, number]);
  const span = pts.length ? pts[pts.length - 1][0] - pts[0][0] : 0;
  if (pts.length < 12 || span < HOUR - size) return { why: `${Math.round(span / 60000)} min of thread pool data so far; needs 1 hour` };
  const { slope, intercept, slopeLo, slopeHi } = theilSen(pts);
  const perHour = slope * HOUR;
  const rho = spearman(pts), fit = fitOf(pts, slope, intercept);
  const nowV = Math.max(0, slope * now + intercept);
  const rise = perHour * (span / HOUR);
  // A queue that is (almost) always empty is fine; it has to be building up.
  if (perHour <= 0 || rho < 0.7 || fit < 0.6 || rise < 10 || nowV < 3 || nowV >= THREADPOOL_LIMIT) return {};
  const eta = now + ((THREADPOOL_LIMIT - nowV) / perHour) * HOUR;
  if (eta - now > HORIZON.threadpool) return {};
  const confidence = confidenceOf({ rho, fit, span, need: 2 * HOUR, ahead: eta - now });
  const range = etaRange(now, THREADPOOL_LIMIT - nowV, slopeLo, slopeHi);
  return {
    c: {
      value: r1(nowV), limit: THREADPOOL_LIMIT, unit: 'items', slope: r1(perHour), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(pts),
      points: pts.map(([t, v]) => [t, r1(v)]), line: [pts[0][0], r1(Math.max(0, slope * pts[0][0] + intercept)), Math.round(eta), THREADPOOL_LIMIT],
      basis: `${r1(nowV)} work items wait for a thread now, ${r1(perHour)} more each hour for the last ${human(span)}; at that rate ${THREADPOOL_LIMIT} wait in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}, and requests then wait seconds for a thread.`,
    },
  };
}

function threadPools(db: Db, now: number, cov: Coverage): Candidate[] {
  const rows = db.all<{ service: string; instance: string; ts: number; q: number }>(
    "SELECT service, instance, ts, tp_queue q FROM runtime WHERE tp_queue IS NOT NULL AND instance IS NOT NULL AND ts > ? AND ts <= ? ORDER BY ts", now - 3 * HOUR, now);
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const k = `${r.service}\u0000${r.instance}`; let a = by.get(k); if (!a) { a = []; by.set(k, a); } a.push(r); }
  const out: Candidate[] = [];
  for (const [k, list] of by) {
    if (list[list.length - 1].ts < now - 10 * 60000) continue;
    const [service, instance] = k.split('\u0000');
    cov.watched.threadpool++;
    const r = threadPoolTrend(list, now);
    if (r.c) out.push({ kind: 'threadpool', service, instance, name: instance, ...r.c });
    else if (r.why) cov.waiting.push({ kind: 'threadpool', what: `${service} (${instance})`, why: r.why });
  }
  return out;
}

// ---------------------------------------------------------------- growing errors (0.30.4)

/**
 * One error's count per hour over 12 hours, growing by a factor (a straight line through the log of the counts):
 * "it happens twice as often every 7 hours".
 */
export function errorsTrend(all: Array<[number, number]>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  // From its first hour in the window: empty hours before an error appears (say, with a release) make a jump look
  // like growth.
  const first = all.findIndex((p) => p[1] > 0);
  const hourly = first < 0 ? [] : all.slice(first);
  const seen = hourly.filter((p) => p[1] > 0).length;
  const total = hourly.reduce((a, p) => a + p[1], 0);
  if (seen < 6 || total < 20) return { why: `seen in ${seen} of the last 12 hours (${total} times); needs 6 hours and 20 times` };
  // Still growing: the last 3 hours above the 3 before.
  const sum = (a: Array<[number, number]>) => a.reduce((x, p) => x + p[1], 0);
  if (sum(hourly.slice(-3)) <= sum(hourly.slice(-6, -3)) * 1.2) return {};
  const logs = hourly.map(([t, n]) => [t, Math.log(n + 1)] as [number, number]);
  const { slope, intercept, slopeLo, slopeHi } = theilSen(logs);
  const rho = spearman(logs), fit = fitOf(logs, slope, intercept);
  const doubling = slope > 0 ? Math.log(2) / slope : Infinity;
  const nowV = Math.exp(slope * now + intercept) - 1;
  const lastHour = hourly[hourly.length - 1][1];
  if (slope <= 0 || rho < 0.7 || fit < 0.6 || doubling > 24 * HOUR || nowV >= ERRORS_LIMIT || lastHour >= ERRORS_LIMIT) return {};
  const gap = Math.log(ERRORS_LIMIT + 1) - Math.log(nowV + 1);
  const eta = now + gap / slope;
  if (eta - now > HORIZON.errors) return {};
  const confidence = confidenceOf({ rho, fit, span: hourly.length * HOUR, need: 12 * HOUR, ahead: eta - now });
  const range = etaRange(now, gap, slopeLo, slopeHi);
  return {
    c: {
      value: r1(nowV), limit: ERRORS_LIMIT, unit: '/h', slope: r1(doubling / HOUR), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(logs),
      points: hourly, line: [hourly[0][0], r1(Math.exp(slope * hourly[0][0] + intercept) - 1), Math.round(eta), ERRORS_LIMIT],
      basis: `It happens twice as often every ${human(doubling)}: ${lastHour} in the last hour, ${hourly.slice(0, 3).reduce((a, p) => a + p[1], 0)} in its first 3 hours here; at that rate it reaches ${ERRORS_LIMIT} an hour in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}.`,
      extra: { doublingHours: r1(doubling / HOUR), lastHour },
    },
  };
}

function growingErrors(db: Db, now: number, cov: Coverage): Candidate[] {
  // The last 12 hours, each the 60 minutes ending at now, the 60 before, … (a clock hour still running would count
  // as a drop).
  const from = now - 12 * HOUR;
  // Errors still open, seen in the last hour, and not new in the last 3 hours (those are "new errors", alerted already).
  const groups = db.all<{ fingerprint: string; service: string | null; class: string | null; operation: string | null }>(
    "SELECT fingerprint, service, class, operation FROM error_groups WHERE status = 'open' AND last_seen > ? AND first_seen < ? ORDER BY last_seen DESC LIMIT 200", now - HOUR, now - 3 * HOUR);
  const out: Candidate[] = [];
  for (const g of groups) {
    cov.watched.errors++;
    const counts = new Map(db.all<{ h: number; n: number }>(`SELECT CAST((ts - ?) / ${HOUR} AS INTEGER) h, COUNT(*) n FROM errors WHERE fingerprint = ? AND ts > ? AND ts <= ? GROUP BY h`, from, g.fingerprint, from, now).map((r) => [Math.min(11, r.h), r.n]));
    const hourly = Array.from({ length: 12 }, (_, i) => [from + i * HOUR + HOUR / 2, counts.get(i) ?? 0] as [number, number]);
    const r = errorsTrend(hourly, now);
    const name = `${g.class || 'Error'}${g.operation ? ` in ${g.operation}` : ''}`;
    if (r.c) out.push({ kind: 'errors', service: g.service || 'unknown', instance: null, name, ...r.c, extra: { ...r.c.extra, fingerprint: g.fingerprint } });
  }
  return out;
}

// ---------------------------------------------------------------- Obzerver's own disk (0.30.4)

/** The database's file and the disk under it (null: in memory, or no file system: the browser demo). */
function diskNow(db: Db): { free: number; total: number; file: string } | null {
  try {
    const file = db.all<{ file: string }>('PRAGMA database_list').find((d) => d.file)?.file;
    if (!file || typeof process === 'undefined') return null;
    const fs = (globalThis as { process?: { getBuiltinModule?: (m: string) => unknown } }).process?.getBuiltinModule?.('node:fs') as typeof import('node:fs') | undefined;
    if (!fs?.statfsSync) return null;
    const st = fs.statfsSync(file.replace(/[^/\\]+$/, '') || '.');
    return { free: Number(st.bavail) * Number(st.bsize), total: Number(st.blocks) * Number(st.bsize), file };
  } catch { return null; }
}

/** Free space toward full: 2% of the disk or 500 MB, whichever is more (SQLite needs room to write). */
export function diskTrend(samples: Array<[number, number]>, total: number, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  const span = samples.length ? samples[samples.length - 1][0] - samples[0][0] : 0;
  if (samples.length < 12 || span < 6 * HOUR) return { why: `${human(span)} of disk samples so far; needs 6 hours` };
  const GB = 1024 ** 3;
  const limit = Math.max(total * 0.02, 0.5 * GB) / GB;
  const used = samples.map(([t, f]) => [t, (total - f) / GB] as [number, number]);
  const { slope, intercept, slopeLo, slopeHi } = theilSen(used);
  const perHour = slope * HOUR;
  const rho = spearman(used), fit = fitOf(used, slope, intercept);
  const free = samples[samples.length - 1][1] / GB;
  const nowUsed = slope * now + intercept;
  const room = total / GB - limit - nowUsed;
  if (perHour <= 0 || rho < 0.7 || fit < 0.6 || room <= 0) return {};
  const eta = now + (room / perHour) * HOUR;
  if (eta - now > HORIZON.disk) return {};
  const confidence = confidenceOf({ rho, fit, span, need: DAY, ahead: eta - now });
  const range = etaRange(now, room, slopeLo, slopeHi);
  return {
    c: {
      value: r1(free), limit: r1(limit), unit: 'GB', slope: -r1(perHour), eta: Math.round(eta), confidence, etaLo: range.lo, etaHi: range.hi, start: riseStart(used),
      points: samples.map(([t, f]) => [t, r1(f / GB)]), line: [now, r1(free), Math.round(eta), r1(limit)],
      basis: `${r1(free)} GB is free on the disk under Obzerver's database, ${r1(perHour * 24)} GB less each day; at that rate ${r1(limit)} GB are left in ${rangeWords(range.lo - now, range.hi == null ? null : range.hi - now)}, and Obzerver can't write new data.`,
      extra: { totalGb: r1(total / GB) },
    },
  };
}

function ownDisk(db: Db, now: number, cov: Coverage): Candidate[] {
  const d = diskNow(db);
  if (!d) return [];
  cov.watched.disk++;
  // Samples every 15 minutes, 7 days, kept in a setting.
  let samples: Array<[number, number]> = [];
  try { samples = JSON.parse(getSetting(db, 'forecast_disk') || '[]'); } catch { samples = []; }
  samples = samples.filter((x) => x[0] > now - 7 * DAY && x[0] <= now);
  if (!samples.length || now - samples[samples.length - 1][0] >= 15 * 60000) { samples.push([now, d.free]); setSetting(db, 'forecast_disk', JSON.stringify(samples)); }
  const r = diskTrend(samples, d.total, now);
  if (r.c) return [{ kind: 'disk', service: 'Obzerver', instance: null, name: "Obzerver's disk", ...r.c }];
  if (r.why) cov.waiting.push({ kind: 'disk', what: "Obzerver's disk", why: r.why });
  return [];
}

// ---------------------------------------------------------------- where it started (0.30.2)

/** The release a rise started with, or that it didn't start with one. */
export interface StartedWith {
  /** The version running now, and when it was first seen. */
  version: string; deployedAt: number;
  /** When the rise began (null: rising for as long as there is data, so since at least `since`). */
  start: number | null; since: number;
  /** The version came up to 12 hours before the rise began (or within 15 minutes after: the deploy itself). */
  withRelease: boolean;
  previous: string | null;
  /** Memory: did the version before it grow the same way? null: not enough data to say. */
  previousGrew: boolean | null;
  /** Memory: it restarted since the rise began (it grows again from each start). */
  restarted?: boolean;
  now: number;
}

const RELEASE_BEFORE = 12 * HOUR;
const RELEASE_AFTER = 15 * 60000;

export function startedWith(db: Db, c: Candidate, now: number): StartedWith | null {
  const version = (c.instance
    ? db.get<{ version: string }>('SELECT version FROM traces WHERE service = ? AND instance = ? AND version IS NOT NULL AND ts > ? AND ts <= ? ORDER BY ts DESC LIMIT 1', c.service, c.instance, now - DAY, now)
    : db.get<{ version: string }>('SELECT version FROM trace_versions WHERE service = ? AND first <= ? ORDER BY last DESC LIMIT 1', c.service, now))?.version;
  if (!version) return null;
  const rel = db.get<{ first: number }>('SELECT COALESCE(http_first, first) first FROM trace_versions WHERE service = ? AND version = ?', c.service, version);
  if (!rel) return null;
  const prev = db.get<{ version: string; first: number }>(
    'SELECT version, COALESCE(http_first, first) first FROM trace_versions WHERE service = ? AND version != ? AND COALESCE(http_first, first) < ? ORDER BY COALESCE(http_first, first) DESC LIMIT 1', c.service, version, rel.first);
  const since = c.start ?? c.points[0]?.[0] ?? now;
  const withRelease = rel.first <= since + RELEASE_AFTER && rel.first >= since - RELEASE_BEFORE;
  let previousGrew: boolean | null = null;
  if (withRelease && prev && c.kind === 'memory') {
    // The version before, on the same app: its lowest memory in each 15 minutes over its last (up to) 12 hours.
    const col = (c.extra?.track as string) === 'heap' ? 'heap_used' : 'rss';
    const rows = db.all<{ ts: number; v: number }>(`SELECT ts, ${col} v FROM runtime WHERE service = ? AND ts >= ? AND ts < ? AND ${col} IS NOT NULL`, c.service, Math.max(prev.first, rel.first - 12 * HOUR), rel.first)
      .map((r) => ({ ts: r.ts, v: r.v / MB }));
    const b = buckets(rows, 15 * 60000);
    if (b.length >= 8) {
      const pts = b.map((x) => [x.t, x.lo] as [number, number]);
      const t = theilSen(pts);
      const rise = t.slope * (pts[pts.length - 1][0] - pts[0][0]);
      previousGrew = rise >= 20 && spearman(pts) >= 0.7;
    }
  }
  return { version, deployedAt: rel.first, start: c.start, since, withRelease, previous: prev?.version ?? null, previousGrew, restarted: !!c.extra?.restarted, now };
}

/** "Started with 2.1.0, deployed 7 h before it began to grow; 2.0.9 didn't grow." */
export function startedWords(w: StartedWith, kind: ForecastKind): string {
  const verb = kind === 'memory' ? 'grow' : kind === 'pool' ? 'wait longer' : kind === 'slo' ? 'spend faster' : 'climb';
  if (w.withRelease && w.restarted) {
    const prev = w.previousGrew === false && w.previous ? `; ${w.previous} didn't` : '';
    return `It grows again after each restart since ${w.version} was deployed (${human(Math.max(0, w.now - w.deployedAt))} ago)${prev}.`;
  }
  if (w.withRelease) {
    const gap = w.since - w.deployedAt;
    const when = gap < 20 * 60000 ? `right after ${w.version} was deployed` : `${human(gap)} after ${w.version} was deployed`;
    const prev = w.previousGrew === false && w.previous ? `; ${w.previous} didn't` : w.previousGrew && w.previous ? `; ${w.previous} did too, so it may be older than this release` : '';
    return `It began to ${verb} ${when}${prev}.`;
  }
  return `Not with a release: ${w.start ? `it began to ${verb} at ${new Date(w.start).toISOString().slice(11, 16)} UTC` : `rising since at least ${new Date(w.since).toISOString().slice(11, 16)} UTC`}, and ${w.version} has run since ${new Date(w.deployedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC.`;
}

// ---------------------------------------------------------------- the lifecycle

export const keyOf = (c: Pick<Candidate, 'kind' | 'service' | 'name'>) => [c.kind, c.service, c.name].join('\u001f');

/** Everything heading for a limit now, and what was watched (pure reading). */
/** `kinds`: only these (0.30.4: the demo's replay checks the cheap kinds that change over its history). */
export function measure(db: Db, now: number, kinds?: ForecastKind[]): { found: Candidate[]; coverage: Coverage } {
  const coverage: Coverage = { at: now, watched: { memory: 0, pool: 0, slo: 0, capacity: 0, backlog: 0, llm_budget: 0, threadpool: 0, errors: 0, disk: 0 }, waiting: [] };
  const on = (k: ForecastKind) => !kinds || kinds.includes(k);
  const found = [
    ...(on('memory') ? memory(db, now, coverage) : []), ...(on('pool') ? pools(db, now, coverage) : []), ...(on('slo') ? slos(db, now, coverage) : []),
    ...(on('capacity') ? capacity(db, now, coverage) : []), ...(on('backlog') ? backlogs(db, now, coverage) : []), ...(on('llm_budget') ? llmBudgets(db, now, coverage) : []),
    ...(on('threadpool') ? threadPools(db, now, coverage) : []), ...(on('errors') ? growingErrors(db, now, coverage) : []), ...(on('disk') ? ownDisk(db, now, coverage) : []),
  ].filter((c) => c.confidence >= MIN_CONFIDENCE);
  // 0.30.4: "or later" (at the slowest plausible rate it doesn't get there) can't be likely: possible at most, and
  // so not sent as an alert.
  for (const c of found) if (c.etaHi == null && c.confidence >= LIKELY) c.confidence = Math.round((LIKELY - 0.01) * 100) / 100;
  return { found, coverage };
}

/** Did it happen? The limit reached, or (memory) the instance stopped near it. */
function cameTrue(db: Db, f: ForecastRow, now: number): string | null {
  if (f.kind === 'memory') {
    const d = JSON.parse(f.detail || '{}') as { track?: string; limitMb?: number };
    const col = d.track === 'heap' ? 'heap_used' : 'rss';
    const word = d.track === 'heap' ? 'heap' : 'memory';
    const limit = d.limitMb ?? f.limit_value / MEM_AT;
    // Everything since the run before (runs can be minutes apart): did it reach the line, restart near it, or stop?
    const rows = db.all<{ ts: number; v: number | null }>(`SELECT ts, ${col} v FROM runtime WHERE service = ? AND instance = ? AND ts > ? AND ts <= ? ORDER BY ts`,
      f.service, f.instance, f.last_eval - 15 * 60000, now).map((r) => ({ ts: r.ts, v: (r.v ?? 0) / MB }));
    let peak = 0;
    for (let i = 0; i < rows.length; i++) {
      // A restart (its memory fell to under 60%) right after being this close: most likely killed for it.
      if (i > 0 && rows[i].v < rows[i - 1].v * 0.6 && peak >= limit * 0.88) return `Restarted at ${Math.round((peak / limit) * 100)}% of its ${word} limit: most likely out of memory.`;
      peak = Math.max(peak, rows[i].v);
      if (peak >= f.limit_value) return `Reached ${Math.round((peak / limit) * 100)}% of its ${word} limit (${Math.round(limit)} MB).`;
    }
    const lastTs = rows.length ? rows[rows.length - 1].ts : 0;
    const before = rows.length ? peak : f.value;
    if (lastTs < now - 5 * 60000 && before >= limit * 0.88) return `Stopped at ${Math.round((before / limit) * 100)}% of its ${word} limit: most likely out of memory.`;
    return null;
  }
  if (f.kind === 'pool') {
    const s = db.all<{ d: number }>("SELECT duration d FROM spans WHERE kind = 'pool' AND service = ? AND name = ? AND ts > ? ORDER BY duration", f.service, f.name, now - 10 * 60000);
    const p95 = s.length >= 5 ? s[Math.ceil(0.95 * s.length) - 1].d : 0;
    return p95 >= POOL_LIMIT_MS ? `Waits for a connection passed ${Math.round(p95)} ms.` : null;
  }
  if (f.kind === 'slo') {
    const id = (JSON.parse(f.detail || '{}') as { sloId?: number }).sloId;
    const row = id ? db.get('SELECT * FROM slos WHERE id = ?', id) : undefined;
    if (!row) return null;
    const left = sloStatus(db, toSlo(row), now).budgetRemaining;
    return left != null && left <= 0 ? 'The error budget ran out.' : null;
  }
  if (f.kind === 'backlog') {
    const s2 = db.all<{ w: number }>("SELECT queue_wait w FROM traces WHERE kind = 'job' AND service = ? AND queue = ? AND queue_wait IS NOT NULL AND ts > ? ORDER BY queue_wait", f.service, f.name, now - 10 * 60000);
    const p95 = s2.length >= 5 ? s2[Math.ceil(0.95 * s2.length) - 1].w / 60000 : 0;
    return p95 >= BACKLOG_LIMIT_MIN ? `Jobs waited ${Math.round(p95)} minutes before they started.` : null;
  }
  if (f.kind === 'threadpool') {
    const q = db.get<{ q: number | null }>('SELECT AVG(tp_queue) q FROM runtime WHERE service = ? AND instance = ? AND ts > ?', f.service, f.instance, now - 10 * 60000)?.q ?? 0;
    return q >= THREADPOOL_LIMIT ? `${Math.round(q)} work items waited for a thread.` : null;
  }
  if (f.kind === 'errors') {
    const fp = (JSON.parse(f.detail || '{}') as { fingerprint?: string }).fingerprint;
    const n = fp ? db.get<{ n: number }>('SELECT COUNT(*) n FROM errors WHERE fingerprint = ? AND ts > ?', fp, now - HOUR)?.n ?? 0 : 0;
    return n >= ERRORS_LIMIT ? `It happened ${n} times in the last hour.` : null;
  }
  if (f.kind === 'disk') {
    const d = diskNow(db);
    return d && d.free / 1024 ** 3 <= f.limit_value ? `${(d.free / 1024 ** 3).toFixed(1)} GB was left.` : null;
  }
  if (f.kind === 'llm_budget') {
    const d = JSON.parse(f.detail || '{}') as { scope?: string; who?: string | null; monthEnd?: number };
    // The month it was about ended: the budget started over before it was used up.
    if (d.monthEnd && now >= d.monthEnd) return null;
    const col = d.scope === 'tenant' ? 'tenant_id' : d.scope === 'user' ? 'user_id' : null;
    const from = monthStartOf(now);
    const by = costBy(db, `ts >= ? AND ts < ? AND cost IS NOT NULL${col ? ` AND ${col} = ?` : ''}`, col ? [from, now + 1, d.who ?? ''] : [from, now + 1], null, from, now + 1).by;
    const spent = by.get('') ?? 0;
    return spent >= f.limit_value ? `${usd(spent)} spent: the ${usd(f.limit_value)} budget is used up.` : null;
  }
  return f.value >= CAPACITY_AT ? `Its busiest hours reached ${Math.round(f.value)}% of its CPU.` : null;
}

/** The anomaly it turned into, if one opened for the same thing while it was forming. */
function anomalyFor(db: Db, f: ForecastRow): number | null {
  const signal = f.kind === 'memory' ? 'memory' : f.kind === 'pool' ? 'pool_wait' : f.kind === 'capacity' ? 'cpu' : null;
  if (!signal) return null;
  return db.get<{ id: number }>("SELECT id FROM anomalies WHERE signal = ? AND service = ? AND state != 'pending' AND COALESCE(opened, started) >= ? ORDER BY id LIMIT 1",
    signal, f.service, f.started)?.id ?? null;
}

const COLS = 'kind, service, instance, name, value, limit_value, unit, slope, eta, confidence, detail';
const detailOf = (c: Candidate, started: StartedWith | null) => JSON.stringify({ points: c.points, line: c.line, basis: c.basis, etaLo: c.etaLo, etaHi: c.etaHi, start: c.start, started, ...c.extra });

/**
 * One run: new trends start pending, held ones form, ones that happened or stopped end. Returns what formed or ended
 * (for notifications). `stepMs`: how often it runs.
 */
export function runForecasts(db: Db, now = Date.now(), kinds?: ForecastKind[]): ForecastTransition[] {
  const lagged = now - 60000;
  const { found, coverage } = measure(db, lagged, kinds);
  const started = new Map(found.map((c) => [keyOf(c), startedWith(db, c, lagged)]));
  const byKey = new Map(found.map((c) => [keyOf(c), c]));
  // Checking only some kinds: the others' forecasts are left as they are (not counted as gone).
  const active = new Map(db.all<ForecastRow>("SELECT * FROM forecasts WHERE state IN ('pending', 'forming')").filter((r) => !kinds || kinds.includes(r.kind)).map((r) => [r.key, r]));
  const dismissed = new Set(db.all<{ key: string }>("SELECT key FROM forecasts WHERE state = 'dismissed' AND ended > ?", now - DISMISS_MS).map((r) => r.key));
  const out: ForecastTransition[] = [];
  const get = (id: number) => db.get<ForecastRow>('SELECT * FROM forecasts WHERE id = ?', id)!;
  db.tx(() => {
    for (const cur of active.values()) {
      // It happened (checked first: a trend that reached its limit no longer projects to it).
      const done = cur.state === 'forming' ? cameTrue(db, cur, lagged) : null;
      if (done) {
        db.run("UPDATE forecasts SET state = 'came_true', ended = ?, last_eval = ?, outcome = ?, anomaly_id = COALESCE(anomaly_id, ?) WHERE id = ?", lagged, now, done, anomalyFor(db, cur), cur.id);
        out.push({ kind: 'ended', forecast: get(cur.id) });
        byKey.delete(cur.key);
        continue;
      }
      const c = byKey.get(cur.key);
      if (c) {
        const hits = cur.hits + 1;
        const forms = cur.state === 'pending' && hits >= FORM_AFTER;
        db.run(`UPDATE forecasts SET state = ?, formed = COALESCE(formed, ?), last_eval = ?, hits = ?, misses = 0, value = ?, limit_value = ?, unit = ?, slope = ?, eta = ?, confidence = ?, detail = ?,
          anomaly_id = COALESCE(anomaly_id, ?) WHERE id = ?`,
        forms || cur.state === 'forming' ? 'forming' : 'pending', forms ? now : null, now, hits, c.value, c.limit, c.unit, c.slope, c.eta, c.confidence, detailOf(c, started.get(cur.key) ?? null),
        cur.state === 'forming' ? anomalyFor(db, cur) : null, cur.id);
        // Not announced yet: offered to the alerts each run (they announce it once it is likely and due soon).
        if (forms || (cur.state === 'forming' && !cur.notified)) out.push({ kind: 'formed', forecast: get(cur.id) });
        byKey.delete(cur.key);
        continue;
      }
      if (cur.state === 'pending') { db.run('DELETE FROM forecasts WHERE id = ?', cur.id); continue; }
      const misses = cur.misses + 1;
      if (misses >= GONE_AFTER) {
        const quiet = cur.kind === 'memory' && !db.get('SELECT 1 FROM runtime WHERE service = ? AND instance = ? AND ts > ?', cur.service, cur.instance, lagged - 10 * 60000);
        db.run("UPDATE forecasts SET state = 'went_away', ended = ?, last_eval = ?, misses = ?, outcome = ? WHERE id = ?", lagged, now, misses,
          quiet ? 'The instance stopped well before its limit (a restart or a deploy).' : 'The trend stopped before reaching the limit.', cur.id);
        out.push({ kind: 'ended', forecast: get(cur.id) });
      } else db.run('UPDATE forecasts SET misses = ?, last_eval = ? WHERE id = ?', misses, now, cur.id);
    }
    for (const [key, c] of byKey) {
      if (dismissed.has(key)) continue;
      db.run(`INSERT INTO forecasts(key, state, started, last_eval, hits, misses, first_eta, first_lo, first_hi, ${COLS}) VALUES(?, 'pending', ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key, lagged, now, c.eta, c.etaLo, c.etaHi, c.kind, c.service, c.instance, c.name, c.value, c.limit, c.unit, c.slope, c.eta, c.confidence, detailOf(c, started.get(key) ?? null));
    }
    db.run("DELETE FROM forecasts WHERE state IN ('came_true', 'went_away', 'dismissed') AND ended < ?", now - KEEP_MS);
  });
  if (!kinds) setSetting(db, 'forecast_coverage', JSON.stringify(coverage));
  return out;
}

export function dismiss(db: Db, id: number, by: string | null, now = Date.now()): ForecastRow | null {
  const f = db.get<ForecastRow>("SELECT * FROM forecasts WHERE id = ? AND state IN ('pending', 'forming')", id);
  if (!f) return null;
  db.run("UPDATE forecasts SET state = 'dismissed', ended = ?, outcome = ? WHERE id = ?", now, by ? `Dismissed by ${by}.` : 'Dismissed.', id);
  return db.get<ForecastRow>('SELECT * FROM forecasts WHERE id = ?', id) ?? null;
}

// ---------------------------------------------------------------- reading

export interface ForecastView {
  id: number; kind: ForecastKind; kindLabel: string; service: string; instance: string | null; name: string; state: ForecastState;
  started: number; formed: number | null; ended: number | null; eta: number; firstEta: number; inMs: number; inWords: string;
  value: number; limit: number; unit: string; slope: number; confidence: number; likely: boolean;
  title: string; what: string; plain: string; action: string; basis: string; outcome: string | null; anomalyId: number | null; link: string;
  points: Array<[number, number]>; line: [number, number, number, number] | null; extra: Record<string, unknown>;
  /** 0.30.2: when, as a range ("3–5 h"); latest null when it may not get there at the slowest plausible rate. */
  etaLo: number; etaHi: number | null; rangeWords: string;
  /** The range it first gave (for "came true within its range"). */
  firstLo: number | null; firstHi: number | null;
  /** The release it started with (or not), and in words. */
  release: StartedWith | null; releaseText: string | null;
}

const ACTIONS: Record<ForecastKind, string> = {
  memory: 'Look at what it keeps in memory (caches without a limit, listeners never removed, growing arrays or maps). A restart buys time, but it will climb again.',
  pool: 'Find the queries that hold connections longest, or what calls the database more than before; a bigger pool only helps if the database can take it.',
  slo: 'Fix what fails (or is slow) now, or pause risky deploys until the budget recovers.',
  capacity: 'Plan more instances or a bigger CPU limit before the busiest hours reach it, or find what makes each request cost more.',
  backlog: 'Add workers (or concurrency) for this queue, or find what makes each job slower or the queue busier than before: a slow dependency, retries, or more jobs per request.',
  llm_budget: 'See who and what spends it (LLM calls → spend), move heavy calls to a cheaper model or cache their answers, or raise the budget if the spend is expected.',
  threadpool: 'Find the blocking calls on async code in request paths (.Result, .Wait(), sync over async I/O): they hold threads while waiting. Raising the minimum threads (ThreadPool.SetMinThreads) buys time, not a fix.',
  errors: 'Open the error and fix it while it is still rare (Fix with AI hands the stack and the failing calls to a coding agent); see what changed for the calls that fail.',
  disk: 'Keep less raw data (Settings → Data retention), move the data folder to a bigger disk, or free space on this one.',
};

export function view(f: ForecastRow, now = Date.now()): ForecastView {
  const d = JSON.parse(f.detail || '{}') as { points?: Array<[number, number]>; line?: [number, number, number, number]; basis?: string; etaLo?: number; etaHi?: number | null; started?: StartedWith | null } & Record<string, unknown>;
  const { points = [], line = null, basis = '', etaLo = f.eta, etaHi = f.eta, started: release = null, start: _start, ...extra } = d;
  const inMs = Math.max(0, f.eta - now);
  // 0.30.2: said as a range ("in 3–5 h"), from the fastest and slowest plausible rate.
  const when0 = rangeWords(etaLo - now, etaHi == null ? null : etaHi - now);
  const when = when0 === 'now' ? 'any minute' : when0;
  const budget = f.kind === 'llm_budget' ? `$${f.limit_value >= 100 ? Math.round(f.limit_value).toLocaleString('en-US') : f.limit_value.toFixed(2)}` : '';
  const who = f.kind === 'memory' ? `${f.service} (${f.instance})` : f.kind === 'pool' ? `${f.service}'s ${f.name}` : f.kind === 'slo' ? `The SLO "${f.name}"`
    : f.kind === 'backlog' ? `${f.service}'s ${f.name} queue` : f.kind === 'llm_budget' ? (f.name.startsWith('This month') ? `This month's LLM budget (${budget})` : `${f.name}'s LLM budget (${budget} a month)`)
      : f.kind === 'threadpool' ? `${f.service} (${f.instance})` : f.kind === 'errors' ? `${f.name} (${f.service})` : f.kind === 'disk' ? "Obzerver's disk" : f.service;
  // What will happen, without when (for ended ones and messages), and the title with when.
  const what = f.kind === 'memory' ? `${who} will run out of memory`
    : f.kind === 'pool' ? `${who} will make requests wait over a second`
      : f.kind === 'slo' ? `${who} runs out of error budget`
        : f.kind === 'backlog' ? `${who} will make jobs wait over ${BACKLOG_LIMIT_MIN} minutes`
          : f.kind === 'llm_budget' ? `${who} will be used up`
            : f.kind === 'threadpool' ? `${who} will starve its .NET thread pool`
              : f.kind === 'errors' ? `${who} will happen ${ERRORS_LIMIT} times an hour`
                : f.kind === 'disk' ? `${who} will be full`
                  : `${who} will reach ${CAPACITY_AT}% CPU at its busiest hours`;
  const title = `${what} in ${when}`;
  const plain = f.kind === 'memory' ? `${f.service} keeps using more memory and will likely crash in ${when} if nothing changes.`
    : f.kind === 'pool' ? `${f.service} waits longer and longer for its database; in ${when} requests will start to stall.`
      : f.kind === 'slo' ? `"${f.name}" is failing more than its target allows; its error budget is gone in ${when}.`
        : f.kind === 'backlog' ? `${f.service}'s ${f.name} jobs fall further behind every hour; in ${when} they will start more than ${BACKLOG_LIMIT_MIN} minutes late.`
          : f.kind === 'llm_budget' ? `At the current pace, LLM calls will spend ${f.name.startsWith('This month') ? 'this month\'s' : `${f.name}'s`} ${budget} budget in ${when}, before the month is over.`
            : f.kind === 'threadpool' ? `${f.service} keeps more and more work waiting for a thread; in ${when} its requests will hang for seconds.`
              : f.kind === 'errors' ? `"${f.name}" happens more every hour; in ${when} it will happen ${ERRORS_LIMIT} times an hour if nothing changes.`
                : f.kind === 'disk' ? `The disk Obzerver keeps its data on fills up; in ${when} it can't save anything new.`
            : `${f.service} gets busier every day and will run short of CPU in ${when}.`;
  return {
    id: f.id, kind: f.kind, kindLabel: KINDS[f.kind].label, service: f.service, instance: f.instance, name: f.name, state: f.state,
    started: f.started, formed: f.formed, ended: f.ended, eta: f.eta, firstEta: f.first_eta, inMs, inWords: when,
    value: f.value, limit: f.limit_value, unit: f.unit, slope: f.slope, confidence: f.confidence, likely: f.confidence >= LIKELY,
    title, what, plain, action: ACTIONS[f.kind], basis, outcome: f.outcome, anomalyId: f.anomaly_id,
    etaLo, etaHi, rangeWords: when, firstLo: f.first_lo ?? null, firstHi: f.first_hi ?? null,
    release, releaseText: release ? startedWords(release, f.kind) : null,
    link: f.kind === 'memory' ? `/profiler?service=${encodeURIComponent(f.service)}` : f.kind === 'pool' ? '/queries' : f.kind === 'slo' ? '/slos'
      : f.kind === 'backlog' ? `/jobs?service=${encodeURIComponent(f.service)}` : f.kind === 'llm_budget' ? '/llm/spend'
        : f.kind === 'errors' ? `/errors/${encodeURIComponent(String(extra.fingerprint ?? ''))}` : f.kind === 'disk' ? '/settings?tab=data' : `/profiler?service=${encodeURIComponent(f.service)}`,
    points, line, extra,
  };
}

/** Forming now, and (Free) what ended in the last 7 days, newest first; plus what was watched. */
export function forecasts(db: Db, { history = FREE_HISTORY_MS, service }: { history?: number; service?: string | null } = {}, now = Date.now()) {
  const svc = service ? ' AND service = ?' : '';
  const args = service ? [service] : [];
  const forming = db.all<ForecastRow>(`SELECT * FROM forecasts WHERE state = 'forming'${svc} ORDER BY eta`, ...args).map((f) => view(f, now));
  const ended = db.all<ForecastRow>(`SELECT * FROM forecasts WHERE state IN ('came_true', 'went_away', 'dismissed') AND ended > ?${svc} ORDER BY ended DESC LIMIT 200`, now - history, ...args).map((f) => view(f, now));
  let coverage: Coverage | null = null;
  try { coverage = JSON.parse(getSetting(db, 'forecast_coverage') || 'null'); } catch { coverage = null; }
  return { forming, ended, coverage, historyDays: Math.round(history / DAY) };
}

/** How often forecasts came true, how far ahead, per kind (Obzerver Plus shows it). */
export function accuracy(db: Db, days = 30, now = Date.now()) {
  const rows = db.all<ForecastRow>("SELECT * FROM forecasts WHERE state IN ('came_true', 'went_away', 'dismissed') AND formed IS NOT NULL AND ended > ?", now - days * DAY);
  const of = (list: ForecastRow[]) => {
    const t = list.filter((r) => r.state === 'came_true'), g = list.filter((r) => r.state === 'went_away'), d = list.filter((r) => r.state === 'dismissed');
    const judged = t.length + g.length;
    const ahead = t.map((r) => (r.ended ?? 0) - (r.formed ?? 0)).filter((x) => x > 0);
    // How close the first estimate was: when it happened vs when it was first said.
    const off = t.map((r) => Math.abs((r.ended ?? 0) - r.first_eta)).filter((x) => x >= 0);
    // 0.30.2: came true within the range it first gave.
    const ranged = t.filter((r) => r.first_lo != null);
    const inside = ranged.filter((r) => (r.ended ?? 0) >= r.first_lo! - 15 * 60000 && (r.first_hi == null || (r.ended ?? 0) <= r.first_hi + 15 * 60000));
    return { cameTrue: t.length, wentAway: g.length, dismissed: d.length, hitRate: judged ? Math.round((t.length / judged) * 100) : null,
      warnedAheadMs: ahead.length ? Math.round(median(ahead)) : null, etaOffMs: off.length ? Math.round(median(off)) : null,
      inRange: ranged.length ? Math.round((inside.length / ranged.length) * 100) : null };
  };
  const kinds = Object.fromEntries((Object.keys(KINDS) as ForecastKind[]).map((k) => [k, of(rows.filter((r) => r.kind === k))]));
  return { days, ...of(rows), kinds };
}

/**
 * The runs that would have happened from `from` to `now`, every `stepMs` (demo data generated into the past, so
 * the demo has forecasts that formed, came true and went away). Returns the transitions, for alerts.
 */
export function replay(db: Db, from: number, now = Date.now(), stepMs = 10 * 60000, kinds?: ForecastKind[]): ForecastTransition[] {
  const out: ForecastTransition[] = [];
  // 0.30.4: with `kinds`, the past is checked for those only, then every kind at the last two runs (so the rest form
  // from what is true now). The demo replays memory and job queues (what changes over its day): 8 s → under 1 s.
  const last = kinds ? now - FORM_AFTER * stepMs : now;
  for (let t = from; t <= last; t += stepMs) out.push(...runForecasts(db, t, kinds));
  if (kinds) for (let i = FORM_AFTER - 1; i >= 0; i--) out.push(...runForecasts(db, now - i * 5 * 60000));
  return out;
}

/** What the demo replays over its past (the kinds its data changes over a day). */
export const DEMO_REPLAY: { stepMs: number; kinds: ForecastKind[] } = { stepMs: 20 * 60000, kinds: ['memory', 'backlog', 'pool', 'threadpool'] };

/** For the MCP tool and Ask Obzeri. */
export function forecastsForAi(db: Db, now = Date.now()) {
  const { forming, coverage } = forecasts(db, {}, now);
  return {
    forming: forming.map((f) => ({ id: f.id, what: f.title, kind: f.kind, service: f.service, instance: f.instance ?? undefined, in: f.rangeWords,
      between: [new Date(f.etaLo).toISOString(), f.etaHi == null ? 'or later' : new Date(f.etaHi).toISOString()], startedWith: f.releaseText ?? undefined,
      confidence: f.likely ? 'likely' : 'possible', now: `${f.value} ${f.unit}`, limit: `${f.limit} ${f.unit}`, why: f.basis, whatToDo: f.action })),
    notYet: coverage?.waiting.slice(0, 20).map((w) => `${KINDS[w.kind].label}, ${w.what}: ${w.why}`) ?? [],
  };
}
