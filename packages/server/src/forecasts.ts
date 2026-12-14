// Forecasts (0.30.0): what is heading for a limit, before it gets there. Anomalies say what is unusual now; a
// forecast says what will break, when, and how sure we are, while there is still time to act:
//
//   memory    an instance's memory climbing toward its heap limit or its container's memory limit (out of memory)
//   pool      waits for a database connection getting longer, toward a second (requests stall, then time out)
//   slo       an SLO's error budget running out at the rate it is being spent
//   capacity  an app's busiest hours using more of its CPU (or event loop) day after day, toward 90%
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

export type ForecastKind = 'memory' | 'pool' | 'slo' | 'capacity';
export type ForecastState = 'pending' | 'forming' | 'came_true' | 'went_away' | 'dismissed';

export const KINDS: Record<ForecastKind, { label: string; unit: string }> = {
  memory: { label: 'Out of memory', unit: 'MB' },
  pool: { label: 'Connection pool saturation', unit: 'ms' },
  slo: { label: 'SLO budget runs out', unit: '%' },
  capacity: { label: 'CPU capacity', unit: '%' },
};

/** Runs in a row a trend must hold before it is shown, and runs without it before it went away. */
export const FORM_AFTER = 2;
export const GONE_AFTER = 3;
/** How far ahead each kind looks: past this the forecast isn't made (too far to say). */
export const HORIZON: Record<ForecastKind, number> = { memory: 48 * HOUR, pool: 24 * HOUR, slo: 7 * DAY, capacity: 30 * DAY };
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
  /** The points the line was fitted on [t, v], the line itself [t0, v0, t1, v1] (to the limit), and plain words. */
  points: Array<[number, number]>; line: [number, number, number, number]; basis: string;
  extra?: Record<string, unknown>;
}

export interface ForecastRow {
  id: number; key: string; kind: ForecastKind; service: string; instance: string | null; name: string; state: ForecastState;
  started: number; formed: number | null; ended: number | null; last_eval: number; hits: number; misses: number;
  value: number; limit_value: number; unit: string; slope: number; eta: number; first_eta: number; confidence: number;
  detail: string | null; outcome: string | null; anomaly_id: number | null; notified: number;
}

export interface ForecastTransition { kind: 'formed' | 'ended'; forecast: ForecastRow }

/** What was watched in the last run, and what couldn't be forecast yet (and why). */
export interface Coverage { at: number; watched: Record<ForecastKind, number>; waiting: Array<{ kind: ForecastKind; what: string; why: string }> }

// ---------------------------------------------------------------- statistics

/** Theil–Sen: the median of pairwise slopes, and the median intercept. Robust to a few outliers. */
export function theilSen(pts: Array<[number, number]>): { slope: number; intercept: number } {
  const slopes: number[] = [];
  // Many points: a deterministic subsample of pairs keeps it fast (pairs are O(n²)).
  const step = Math.max(1, Math.floor(pts.length / 120));
  for (let i = 0; i < pts.length; i += step) for (let j = i + 1; j < pts.length; j += step) {
    const dx = pts[j][0] - pts[i][0];
    if (dx !== 0) slopes.push((pts[j][1] - pts[i][1]) / dx);
  }
  const slope = median(slopes);
  return { slope, intercept: median(pts.map(([x, y]) => y - slope * x)) };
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
  const h = ms / HOUR;
  if (h < 48) { const hh = Math.floor(h), mm = Math.round((h - hh) * 60); return mm && hh < 10 ? `${hh} h ${mm} min` : `${Math.round(h)} h`; }
  return `${Math.round(h / 24)} days`;
};
export const inWords = human;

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
  for (let i = b.length - 1; i > 0; i--) if (b[i].lo < b[i - 1].lo * 0.67) { b = b.slice(i); break; }
  const span = b.length ? b[b.length - 1].t - b[0].t : 0;
  if (b.length < 12 || span < HOUR - size) return { why: `${Math.round(span / 60000)} min of steady memory data so far; needs 1 hour` };
  const pts = b.map((x) => [x.t, x.lo / MB] as [number, number]);
  const { slope, intercept } = theilSen(pts);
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
  return {
    c: {
      value: r1(peakNow), limit: r1(limit), unit: 'MB', slope: r1(perHour), eta: Math.round(eta), confidence,
      points: pts.map(([t, v]) => [t, r1(v)]), line: [b[0].t, r1(slope * b[0].t + intercept + amp), Math.round(eta), r1(limit)],
      basis: `Its lowest memory after garbage collection grew ${r1(perHour)} MB an hour for the last ${human(span)}; at that rate it reaches ${Math.round(MEM_AT * 100)}% of its ${label} (${Math.round(track.limit / MB)} MB) in ${human(eta - now)}.`,
      extra: { track: track.what, limitMb: Math.round(track.limit / MB), sawtoothMb: r1(amp), floorMb: r1(floorNow) },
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
  const { slope, intercept } = theilSen(pts);
  const perHour = slope * HOUR;
  const rho = spearman(pts);
  const fit = fitOf(pts, slope, intercept);
  const firstHour = per.slice(0, 6).reduce((a, x) => a + x.length, 0), lastHour = per.slice(12).reduce((a, x) => a + x.length, 0);
  const nowV = Math.max(0, slope * now + intercept);
  if (perHour <= 0 || rho < 0.6 || fit < 0.5 || lastHour < Math.max(10, firstHour * 1.5) || nowV >= POOL_LIMIT_MS) return {};
  const eta = now + ((POOL_LIMIT_MS - nowV) / perHour) * HOUR;
  if (eta - now > HORIZON.pool) return {};
  const confidence = confidenceOf({ rho, fit, span: 3 * HOUR, need: 3 * HOUR, ahead: eta - now });
  return {
    c: {
      value: Math.round(nowV), limit: POOL_LIMIT_MS, unit: 'ms', slope: Math.round(perHour), eta: Math.round(eta), confidence, points: pts.map(([t, v]) => [t, Math.round(v)]),
      line: [pts[0][0], Math.max(0, Math.round(slope * pts[0][0] + intercept)), Math.round(eta), POOL_LIMIT_MS],
      basis: `Calls waited for a connection ${lastHour} times in the last hour (${firstHour} in the hour 2 hours before), and the slowest waits grow ${Math.round(perHour)} ms an hour; at that rate they pass 1 second in ${human(eta - now)}.`,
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
    const windowMs = slo.windowDays * DAY;
    const eta = now + (left * windowMs) / h6.rate;
    if (eta - now > Math.min(HORIZON.slo, windowMs)) continue;
    const agree = Math.min(h6.rate, d1.rate) / Math.max(h6.rate, d1.rate);
    const confidence = Math.round(Math.min(1, (0.45 + 0.45 * agree) * (d1.total >= 500 ? 1 : 0.8) * ((eta - now) <= DAY ? 1 : 0.9)) * 100) / 100;
    const perHour = (h6.rate / windowMs) * HOUR * 100;
    // The budget as it really went over the last two days (the SLO page's burn-down), ending at what is left now.
    const hist = sloHistory(db, slo, now).points.filter((p) => p.budget != null && p.t >= now - 2 * DAY).map((p) => [p.t, r1(p.budget!)] as [number, number]);
    out.push({
      kind: 'slo', service: slo.service || 'all apps', instance: null, name: slo.name,
      value: r1(left * 100), limit: 0, unit: '%', slope: -r1(perHour), eta: Math.round(eta), confidence,
      points: [...hist.filter((p) => p[0] < now - 60000), [now, r1(left * 100)]], line: [now, r1(left * 100), Math.round(eta), 0],
      basis: `${r1(left * 100)}% of its error budget is left, and it is being spent ${r1(h6.rate)}× faster than the SLO allows (${r1(d1.rate)}× over the last day); at that rate it runs out in ${human(eta - now)}.`,
      extra: { sloId: slo.id, burn6h: r1(h6.rate), burn1d: r1(d1.rate), target: slo.target, windowDays: slo.windowDays },
    });
  }
  return out;
}

// ---------------------------------------------------------------- capacity

/** Daily busy-hours load (CPU share of its limit, or the event loop's busy share), per day: a candidate, or why not. */
export function capacityTrend(days: Array<[number, number]>, now: number): { c?: Omit<Candidate, 'kind' | 'service' | 'instance' | 'name'>; why?: string } {
  if (days.length < 3) return { why: `${days.length} day${days.length === 1 ? '' : 's'} of data; needs 3` };
  const { slope, intercept } = theilSen(days);
  const perDay = slope * DAY;
  const rho = spearman(days);
  const fit = fitOf(days, slope, intercept);
  const nowV = slope * now + intercept;
  const span = days[days.length - 1][0] - days[0][0];
  if (perDay < 1 || rho < 0.8 || fit < 0.6 || perDay * (span / DAY) < 5 || nowV >= CAPACITY_AT) return {};
  const eta = now + ((CAPACITY_AT - nowV) / perDay) * DAY;
  if (eta - now > HORIZON.capacity) return {};
  const confidence = confidenceOf({ rho, fit, span, need: 7 * DAY, ahead: eta - now });
  return {
    c: {
      value: r1(nowV), limit: CAPACITY_AT, unit: '%', slope: r1(perDay / 24), eta: Math.round(eta), confidence, points: days.map(([t, v]) => [t, r1(v)]),
      line: [days[0][0], r1(slope * days[0][0] + intercept), Math.round(eta), CAPACITY_AT],
      basis: `Its busiest hours use ${r1(perDay)} points more of its CPU each day (${days.length} days); at that rate they reach ${CAPACITY_AT}% in ${human(eta - now)}.`,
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

// ---------------------------------------------------------------- the lifecycle

export const keyOf = (c: Pick<Candidate, 'kind' | 'service' | 'name'>) => [c.kind, c.service, c.name].join('\u001f');

/** Everything heading for a limit now, and what was watched (pure reading). */
export function measure(db: Db, now: number): { found: Candidate[]; coverage: Coverage } {
  const coverage: Coverage = { at: now, watched: { memory: 0, pool: 0, slo: 0, capacity: 0 }, waiting: [] };
  const found = [...memory(db, now, coverage), ...pools(db, now, coverage), ...slos(db, now, coverage), ...capacity(db, now, coverage)]
    .filter((c) => c.confidence >= MIN_CONFIDENCE);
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
const detailOf = (c: Candidate) => JSON.stringify({ points: c.points, line: c.line, basis: c.basis, ...c.extra });

/**
 * One run: new trends start pending, held ones form, ones that happened or stopped end. Returns what formed or ended
 * (for notifications). `stepMs`: how often it runs.
 */
export function runForecasts(db: Db, now = Date.now()): ForecastTransition[] {
  const lagged = now - 60000;
  const { found, coverage } = measure(db, lagged);
  const byKey = new Map(found.map((c) => [keyOf(c), c]));
  const active = new Map(db.all<ForecastRow>("SELECT * FROM forecasts WHERE state IN ('pending', 'forming')").map((r) => [r.key, r]));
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
        forms || cur.state === 'forming' ? 'forming' : 'pending', forms ? now : null, now, hits, c.value, c.limit, c.unit, c.slope, c.eta, c.confidence, detailOf(c),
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
      db.run(`INSERT INTO forecasts(key, state, started, last_eval, hits, misses, first_eta, ${COLS}) VALUES(?, 'pending', ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key, lagged, now, c.eta, c.kind, c.service, c.instance, c.name, c.value, c.limit, c.unit, c.slope, c.eta, c.confidence, detailOf(c));
    }
    db.run("DELETE FROM forecasts WHERE state IN ('came_true', 'went_away', 'dismissed') AND ended < ?", now - KEEP_MS);
  });
  setSetting(db, 'forecast_coverage', JSON.stringify(coverage));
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
  title: string; plain: string; action: string; basis: string; outcome: string | null; anomalyId: number | null; link: string;
  points: Array<[number, number]>; line: [number, number, number, number] | null; extra: Record<string, unknown>;
}

const ACTIONS: Record<ForecastKind, string> = {
  memory: 'Look at what it keeps in memory (caches without a limit, listeners never removed, growing arrays or maps). A restart buys time, but it will climb again.',
  pool: 'Find the queries that hold connections longest, or what calls the database more than before; a bigger pool only helps if the database can take it.',
  slo: 'Fix what fails (or is slow) now, or pause risky deploys until the budget recovers.',
  capacity: 'Plan more instances or a bigger CPU limit before the busiest hours reach it, or find what makes each request cost more.',
};

export function view(f: ForecastRow, now = Date.now()): ForecastView {
  const d = JSON.parse(f.detail || '{}') as { points?: Array<[number, number]>; line?: [number, number, number, number]; basis?: string } & Record<string, unknown>;
  const { points = [], line = null, basis = '', ...extra } = d;
  const inMs = Math.max(0, f.eta - now);
  const when = human(inMs);
  const who = f.kind === 'memory' ? `${f.service} (${f.instance})` : f.kind === 'pool' ? `${f.service}'s ${f.name}` : f.kind === 'slo' ? `The SLO "${f.name}"` : f.service;
  const title = f.kind === 'memory' ? `${who} will run out of memory in about ${when}`
    : f.kind === 'pool' ? `${who} will make requests wait over a second in about ${when}`
      : f.kind === 'slo' ? `${who} runs out of error budget in about ${when}`
        : `${who} will reach ${CAPACITY_AT}% CPU at its busiest hours in about ${when}`;
  const plain = f.kind === 'memory' ? `${f.service} keeps using more memory and will likely crash in about ${when} if nothing changes.`
    : f.kind === 'pool' ? `${f.service} waits longer and longer for its database; in about ${when} requests will start to stall.`
      : f.kind === 'slo' ? `"${f.name}" is failing more than its target allows; its error budget is gone in about ${when}.`
        : `${f.service} gets busier every day and will run short of CPU in about ${when}.`;
  return {
    id: f.id, kind: f.kind, kindLabel: KINDS[f.kind].label, service: f.service, instance: f.instance, name: f.name, state: f.state,
    started: f.started, formed: f.formed, ended: f.ended, eta: f.eta, firstEta: f.first_eta, inMs, inWords: when,
    value: f.value, limit: f.limit_value, unit: f.unit, slope: f.slope, confidence: f.confidence, likely: f.confidence >= LIKELY,
    title, plain, action: ACTIONS[f.kind], basis, outcome: f.outcome, anomalyId: f.anomaly_id,
    link: f.kind === 'memory' ? `/profiler?service=${encodeURIComponent(f.service)}` : f.kind === 'pool' ? '/queries' : f.kind === 'slo' ? '/slos' : `/profiler?service=${encodeURIComponent(f.service)}`,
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
    return { cameTrue: t.length, wentAway: g.length, dismissed: d.length, hitRate: judged ? Math.round((t.length / judged) * 100) : null,
      warnedAheadMs: ahead.length ? Math.round(median(ahead)) : null, etaOffMs: off.length ? Math.round(median(off)) : null };
  };
  const kinds = Object.fromEntries((Object.keys(KINDS) as ForecastKind[]).map((k) => [k, of(rows.filter((r) => r.kind === k))]));
  return { days, ...of(rows), kinds };
}

/**
 * The runs that would have happened from `from` to `now`, every `stepMs` (demo data generated into the past, so
 * the demo has forecasts that formed, came true and went away). Returns the transitions, for alerts.
 */
export function replay(db: Db, from: number, now = Date.now(), stepMs = 10 * 60000): ForecastTransition[] {
  const out: ForecastTransition[] = [];
  for (let t = from; t <= now; t += stepMs) out.push(...runForecasts(db, t));
  return out;
}

/** For the MCP tool and Ask Obzeri. */
export function forecastsForAi(db: Db, now = Date.now()) {
  const { forming, coverage } = forecasts(db, {}, now);
  return {
    forming: forming.map((f) => ({ id: f.id, what: f.title, kind: f.kind, service: f.service, instance: f.instance ?? undefined, in: f.inWords, at: new Date(f.eta).toISOString(),
      confidence: f.likely ? 'likely' : 'possible', now: `${f.value} ${f.unit}`, limit: `${f.limit} ${f.unit}`, why: f.basis, whatToDo: f.action })),
    notYet: coverage?.waiting.slice(0, 20).map((w) => `${KINDS[w.kind].label}, ${w.what}: ${w.why}`) ?? [],
  };
}
