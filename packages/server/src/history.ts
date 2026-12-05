// Long-term memory: hourly roll-ups of raw telemetry that outlive raw retention, merged into daily
// roll-ups after `hourlyDays`, and seasonal baselines ("what is normal for this hour") computed from them.
//
// Latency is kept as a log-bucketed histogram (relative error ~5%), so hours merge into days and
// percentiles stay correct after merging. Roll-ups never store payloads, ids or user data.
import { maxOf, minOf } from './mathutil.js';
import { Db, getSetting, setSetting } from './db.js';

export const HOUR = 3600e3;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

const GAMMA = 1.1;
const LN_G = Math.log(GAMMA);
const MIN_BUCKET = -49; // everything <= 0.01 ms
/** SQL expression for the histogram bucket of a millisecond value. */
const BUCKET = (col: string) => `CASE WHEN ${col} <= 0.01 THEN ${MIN_BUCKET} ELSE CAST(ceil(ln(${col}) / ${LN_G}) AS INTEGER) END`;
/** Raw data younger than this may still be arriving from SDK buffers; its hour is rolled up later. */
const GRACE_MS = 5 * 60000;

export type Hist = Record<string, number>;
/** 'tot' = all routes (or jobs) of a service merged: what baselines read when no route is named. */
export type Series = 'op' | 'tot' | 'dep' | 'sql' | 'err' | 'rt';

export interface HRow {
  res: 'h' | 'd'; series: Series; t: number; service: string; kind: string; name: string; version: string;
  n: number; failed: number; sum: number; max: number | null; hist: Hist; x: Record<string, any>;
}

// ---------------------------------------------------------------- histograms

export const bucketOf = (v: number): number => (v <= 0.01 ? MIN_BUCKET : Math.ceil(Math.log(v) / LN_G));
const valueOf = (b: number): number => (b <= MIN_BUCKET ? 0.01 : (2 * GAMMA ** b) / (GAMMA + 1));

export function histAdd(h: Hist, v: number, c = 1): Hist { const k = String(bucketOf(v)); h[k] = (h[k] || 0) + c; return h; }
export function histMerge(a: Hist, b: Hist): Hist { for (const [k, c] of Object.entries(b)) a[k] = (a[k] || 0) + c; return a; }
export function quantile(h: Hist, q: number, max?: number | null): number | null {
  const keys = Object.keys(h).map(Number).sort((a, b) => a - b);
  const total = keys.reduce((s, k) => s + h[k], 0);
  if (!total) return null;
  const target = (q / 100) * total;
  let acc = 0;
  for (const k of keys) {
    acc += h[k];
    if (acc >= target) { const v = valueOf(k); return max != null ? Math.min(v, max) : v; }
  }
  return valueOf(keys[keys.length - 1]);
}

const r1 = (v: number | null | undefined, d = 1): number | null => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

// ---------------------------------------------------------------- merging

function mergeX(a: Record<string, any>, b: Record<string, any>): Record<string, any> {
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'number') a[k] = k.endsWith('Max') ? Math.max(a[k] ?? -Infinity, v) : (a[k] || 0) + v;
    else if (v && typeof v === 'object') a[k] = histMerge(a[k] || {}, v);
  }
  return a;
}

function mergeInto(a: HRow, b: HRow): HRow {
  a.n += b.n; a.failed += b.failed; a.sum += b.sum;
  a.max = a.max == null ? b.max : b.max == null ? a.max : Math.max(a.max, b.max);
  histMerge(a.hist, b.hist); mergeX(a.x, b.x);
  return a;
}

const emptyRow = (res: 'h' | 'd', series: Series, t: number, service: string, kind: string, name: string, version: string): HRow =>
  ({ res, series, t, service, kind, name, version, n: 0, failed: 0, sum: 0, max: null, hist: {}, x: {} });

const keyOf = (r: Pick<HRow, 'series' | 't' | 'service' | 'kind' | 'name' | 'version'>) => [r.series, r.t, r.service, r.kind, r.name, r.version].join('\u0000');

export function parse(r: Record<string, any>): HRow {
  return { ...r, hist: r.hist ? JSON.parse(r.hist) : {}, x: r.x ? JSON.parse(r.x) : {} } as HRow;
}

/** Counts and sums stay exact for real data; merged or scaled values are kept to 2 decimals. */
const tidy = (_k: string, v: unknown) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v);

function write(db: Db, rows: Iterable<HRow>): void {
  const st = db.prepare(`INSERT OR REPLACE INTO history(res, series, t, service, kind, name, version, n, failed, sum, max, hist, x)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) {
    st.run(r.res, r.series, r.t, r.service, r.kind, r.name, r.version, r.n, r.failed, r.sum, r.max,
      Object.keys(r.hist).length ? JSON.stringify(r.hist, tidy) : null, Object.keys(r.x).length ? JSON.stringify(r.x, tidy) : null);
  }
}

// ---------------------------------------------------------------- roll-up

/** Builds the hourly roll-up for [h, h + 1h) from raw tables. Idempotent: replaces that hour. */
export function rollHour(db: Db, h: number): number {
  const to = h + HOUR;
  const rows = new Map<string, HRow>();
  const at = (series: Series, service: string, kind: string, name: string, version = ''): HRow => {
    const r = emptyRow('h', series, h, service ?? '', kind ?? '', name ?? '', version ?? '');
    const k = keyOf(r);
    let cur = rows.get(k);
    if (!cur) { cur = r; rows.set(k, cur); }
    return cur;
  };

  // Requests and jobs, by version.
  for (const r of db.all(`SELECT service, kind, name, COALESCE(version, '') version, ${BUCKET('duration')} b, COUNT(*) n, SUM(failed) f, SUM(duration) s, MAX(duration) mx,
      SUM(CASE WHEN status >= 400 AND status < 500 THEN 1 ELSE 0 END) s4, SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) s5, SUM(CASE WHEN status = 429 THEN 1 ELSE 0 END) s429
      FROM traces WHERE ts >= ? AND ts < ? GROUP BY service, kind, name, version, b`, h, to)) {
    const o = at('op', r.service, r.kind, r.name, r.version);
    o.n += r.n; o.failed += r.f || 0; o.sum += r.s || 0; o.max = Math.max(o.max ?? 0, r.mx ?? 0);
    o.hist[String(r.b)] = (o.hist[String(r.b)] || 0) + r.n;
    mergeX(o.x, { s4: r.s4 || 0, s5: r.s5 || 0, s429: r.s429 || 0 });
  }
  for (const r of db.all(`SELECT service, kind, name, COALESCE(version, '') version, ${BUCKET('queue_wait')} b, COUNT(*) n, SUM(queue_wait) s
      FROM traces WHERE kind = 'job' AND queue_wait IS NOT NULL AND ts >= ? AND ts < ? GROUP BY service, kind, name, version, b`, h, to)) {
    mergeX(at('op', r.service, r.kind, r.name, r.version).x, { qw: { [String(r.b)]: r.n }, qwN: r.n, qwSum: r.s || 0 });
  }

  for (const r of totalsOf([...rows.values()])) rows.set(keyOf(r), r);

  // Dependencies (databases, Redis, outbound hosts) and code (service methods, handlers, middleware).
  const per = 'duration / MAX("count", 1)';
  for (const r of db.all(`SELECT service, kind, CASE WHEN kind = 'db' THEN COALESCE(system, 'db') WHEN kind = 'http' THEN COALESCE(host, name) ELSE name END target,
      ${BUCKET(per)} b, SUM(MAX("count", 1)) n, SUM(error) f, SUM(duration) s, MAX(${per}) mx, SUM(self) self
      FROM spans WHERE ts >= ? AND ts < ? GROUP BY service, kind, target, b`, h, to)) {
    const o = at('dep', r.service, r.kind, r.target);
    o.n += r.n; o.failed += r.f || 0; o.sum += r.s || 0; o.max = Math.max(o.max ?? 0, r.mx ?? 0);
    o.hist[String(r.b)] = (o.hist[String(r.b)] || 0) + r.n;
    mergeX(o.x, { self: r.self || 0 });
  }

  // SQL statements (values already stripped by the SDK): the 50 costliest per service and hour.
  const sql = new Map<string, HRow>();
  for (const r of db.all(`SELECT service, COALESCE(system, 'db') system, SUBSTR(COALESCE(statement, name), 1, 500) stmt, ${BUCKET(per)} b, SUM(MAX("count", 1)) n, SUM(error) f, SUM(duration) s, MAX(${per}) mx
      FROM spans WHERE kind = 'db' AND ts >= ? AND ts < ? GROUP BY service, system, stmt, b`, h, to)) {
    const k = `${r.service}\u0000${r.system}\u0000${r.stmt}`;
    let o = sql.get(k);
    if (!o) { o = emptyRow('h', 'sql', h, r.service, r.system, r.stmt, ''); sql.set(k, o); }
    o.n += r.n; o.failed += r.f || 0; o.sum += r.s || 0; o.max = Math.max(o.max ?? 0, r.mx ?? 0);
    o.hist[String(r.b)] = (o.hist[String(r.b)] || 0) + r.n;
  }
  const bySvc = new Map<string, HRow[]>();
  for (const o of sql.values()) bySvc.set(o.service, [...(bySvc.get(o.service) || []), o]);
  for (const list of bySvc.values()) for (const o of list.sort((a, b) => b.sum - a.sum).slice(0, 50)) rows.set(keyOf(o), o);

  // Errors per group and version.
  for (const r of db.all(`SELECT service, fingerprint, COALESCE(version, '') version, handled, COUNT(*) n FROM errors WHERE ts >= ? AND ts < ? GROUP BY service, fingerprint, version, handled`, h, to)) {
    at('err', r.service, r.handled ? 'handled' : 'unhandled', r.fingerprint, r.version).n += r.n;
  }

  // Host pressure per service.
  for (const r of db.all(`SELECT service, COUNT(*) n, SUM(cpu) cpu, SUM(rss) rss, SUM(el_p99) el, MAX(el_p99) elMax, SUM(elu) elu FROM runtime WHERE ts >= ? AND ts < ? GROUP BY service`, h, to)) {
    const o = at('rt', r.service, 'runtime', '');
    o.n += r.n;
    mergeX(o.x, { cpu: r.cpu || 0, rss: r.rss || 0, elP99: r.el || 0, elP99Max: r.elMax || 0, elu: r.elu || 0 });
  }

  db.tx(() => {
    db.run("DELETE FROM history WHERE res = 'h' AND t = ?", h);
    write(db, rows.values());
  });
  return rows.size;
}

const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;

/** Per-service totals of 'op' rows (one per service, kind and time slot). */
function totalsOf(rows: HRow[]): HRow[] {
  const out = new Map<string, HRow>();
  for (const r of rows) {
    if (r.series !== 'op') continue;
    const t = { ...emptyRow(r.res, 'tot', r.t, r.service, r.kind, '', '') };
    const k = keyOf(t);
    const cur = out.get(k);
    if (cur) mergeInto(cur, r); else out.set(k, mergeInto(t, r));
  }
  return [...out.values()];
}

/** Roll-ups written before per-service totals existed get them once. */
function backfillTotals(db: Db): void {
  if (getSetting(db, 'history_totals') || !db.get("SELECT 1 FROM history WHERE series = 'op' LIMIT 1")) { setSetting(db, 'history_totals', '1'); return; }
  const ts = db.all<{ res: 'h' | 'd'; t: number }>("SELECT DISTINCT res, t FROM history WHERE series = 'op'");
  db.tx(() => { for (const { res, t } of ts) write(db, totalsOf(db.all("SELECT * FROM history WHERE series = 'op' AND res = ? AND t = ?", res, t).map(parse))); });
  setSetting(db, 'history_totals', '1');
}

/**
 * Rolls up every finished hour not yet rolled up. Starts from the oldest raw data on first run, so an
 * existing install keeps the days it already has. Bounded per call so a big backfill never blocks for long.
 */
export function rollup(db: Db, now = Date.now(), maxHours = 48): { hours: number; until: number } {
  let until = Number(getSetting(db, 'history_until')) || 0;
  if (!until) {
    const oldest = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM traces')!.t;
    until = floorHour(oldest ?? now - GRACE_MS);
  }
  let hours = 0;
  while (until + HOUR <= now - GRACE_MS && hours < maxHours) {
    rollHour(db, until);
    until += HOUR;
    hours++;
    setSetting(db, 'history_until', String(until));
  }
  return { hours, until };
}

/**
 * 0.21 counts 429s per route and rolls up connection-pool waits, which anomaly baselines read. Once, the
 * hours raw data still fully covers are rolled up again so those baselines don't start empty. The oldest
 * hour is skipped: retention may have removed part of it, and rolling it again would lose that part.
 */
function reRollFor021(db: Db, now: number): void {
  if (getSetting(db, 'history_021')) return;
  setSetting(db, 'history_021', '1');
  const until = Number(getSetting(db, 'history_until')) || 0;
  const oldest = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM traces')!.t;
  if (!until || oldest == null) return;
  const from = floorHour(oldest) + HOUR;
  if (from < until) setSetting(db, 'history_until', String(Math.max(from, now - 30 * DAY)));
}

/** History rows of one series at exact hourly slots (all services, kinds and names). */
export function slotRows(db: Db, series: Series, ts: number[]): HRow[] {
  if (!ts.length) return [];
  return db.all(`SELECT * FROM history WHERE res = 'h' AND series = ? AND t IN (${ts.map(() => '?').join(', ')})`, series, ...ts).map(parse);
}

/** Re-reads raw data from `from` on (used after demo data is generated into the past). */
export function rebuild(db: Db, from: number, now = Date.now()): number {
  setSetting(db, 'history_until', String(floorHour(from)));
  let total = 0;
  for (;;) { const r = rollup(db, now, 1000); total += r.hours; if (r.hours < 1000) break; }
  return total;
}

/** Merges hourly rows older than `hourlyDays` into daily rows, and drops daily rows older than `days`. */
export function compact(db: Db, { hourlyDays, days }: { hourlyDays: number; days: number }, now = Date.now(), maxDays = 30): number {
  const cutoff = Math.floor((now - hourlyDays * DAY) / DAY) * DAY;
  let merged = 0;
  for (let i = 0; i < maxDays; i++) {
    const oldest = db.get<{ t: number | null }>("SELECT MIN(t) t FROM history WHERE res = 'h' AND t < ?", cutoff)!.t;
    if (oldest == null) break;
    const day = Math.floor(oldest / DAY) * DAY;
    const out = new Map<string, HRow>();
    for (const raw of db.all("SELECT * FROM history WHERE res = 'd' AND t = ?", day)) { const r = parse(raw); out.set(keyOf(r), r); }
    for (const raw of db.all("SELECT * FROM history WHERE res = 'h' AND t >= ? AND t < ?", day, day + DAY)) {
      const r = { ...parse(raw), res: 'd' as const, t: day };
      const k = keyOf(r);
      const cur = out.get(k);
      out.set(k, cur ? mergeInto(cur, r) : r);
    }
    db.tx(() => {
      write(db, out.values());
      db.run("DELETE FROM history WHERE res = 'h' AND t >= ? AND t < ?", day, day + DAY);
    });
    merged++;
  }
  db.run("DELETE FROM history WHERE res = 'd' AND t < ?", now - days * DAY);
  return merged;
}

export interface HistoryConfig { hourlyDays: number; days: number }

/** The background job: roll up, then compact. Runs before raw retention so nothing is lost. */
export function historyTick(db: Db, cfg: HistoryConfig, now = Date.now(), maxHours = 48): void {
  backfillTotals(db);
  reRollFor021(db, now);
  rollup(db, now, maxHours);
  compact(db, cfg, now);
}

export function historyInfo(db: Db, cfg: HistoryConfig) {
  const r = db.get<{ n: number; oldest: number | null; hourly: number | null }>(
    "SELECT COUNT(*) n, MIN(t) oldest, MIN(CASE WHEN res = 'h' THEN t END) hourly FROM history")!;
  let pages: number | null = null;
  try { pages = db.get<{ n: number }>("SELECT SUM(pgsize) n FROM dbstat WHERE name IN ('history', 'history_name')")?.n ?? null; } catch { /* dbstat not compiled in */ }
  return { rows: r.n, oldest: r.oldest, hourlyFrom: r.hourly, rolledUntil: Number(getSetting(db, 'history_until')) || null, bytes: pages, ...cfg };
}

// ---------------------------------------------------------------- reading

export interface Filter { series?: Series; kind?: string; service?: string | null; name?: string | null; version?: string | null }

function load(db: Db, f: Filter, from: number, to: number, res?: 'h' | 'd'): HRow[] {
  const cond = ['series = ?', 't >= ?', 't < ?'];
  const args: Array<string | number> = [f.series || 'op', from, to];
  if (res) { cond.push('res = ?'); args.push(res); }
  if (f.kind) { cond.push('kind = ?'); args.push(f.kind); }
  if (f.service) { cond.push('service = ?'); args.push(f.service); }
  if (f.name != null && f.name !== '') { cond.push('name = ?'); args.push(f.name); }
  if (f.version) { cond.push('version = ?'); args.push(f.version); }
  return db.all(`SELECT * FROM history WHERE ${cond.join(' AND ')}`, ...args).map(parse);
}

/** Without a route or job name, baselines read the per-service totals (far fewer rows than every route). */
const totals = (f: Filter): Filter => (f.series === 'op' || !f.series) && !f.name ? { ...f, series: 'tot' } : f;

/** Collapses rows to one per time slot (all names/versions/services merged). */
function bySlot(rows: HRow[], slot = (t: number) => t): Map<number, HRow> {
  const out = new Map<number, HRow>();
  for (const r of rows) {
    const t = slot(r.t);
    const cur = out.get(t);
    if (cur) mergeInto(cur, r); else out.set(t, mergeInto(emptyRow(r.res, r.series, t, '', '', '', ''), r));
  }
  return out;
}

export interface Stats { calls: number; failed: number; failureRate: number; avg: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null }
export function statsOf(r: HRow): Stats {
  return {
    calls: Math.round(r.n), failed: Math.round(r.failed), failureRate: r.n ? r1((r.failed / r.n) * 100, 2)! : 0,
    avg: r.n ? r1(r.sum / r.n) : null, p50: r1(quantile(r.hist, 50, r.max)), p95: r1(quantile(r.hist, 95, r.max)), p99: r1(quantile(r.hist, 99, r.max)), max: r1(r.max),
  };
}

// ---------------------------------------------------------------- baselines

export type Basis = 'week' | 'day';
export interface Range { expected: number; low: number; high: number }
export interface Baseline {
  at: number;
  basis: Basis | null;
  /** How many past slots (same hour last weeks, or same hour last days) the baseline is built from. */
  samples: number;
  description: string;
  callsPerHour: Range | null; failureRate: Range | null; avg: Range | null; p50: Range | null; p95: Range | null; queueWaitP95: Range | null;
}

export const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/** Robust normal range: median ± 3 scaled MADs, never narrower than ±(rel × median) or ±abs. */
export function rangeOf(values: number[], rel: number, abs: number): Range | null {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length < 3) return null;
  const med = median(v);
  const half = Math.max(3 * 1.4826 * median(v.map((x) => Math.abs(x - med))), rel * med, abs);
  return { expected: r1(med, 2)!, low: r1(Math.max(0, med - half), 2)!, high: r1(med + half, 2)! };
}

const MIN_CALLS = 5;
const WEEKS = 8;
const DAYS = 14;

function baselineFrom(slots: Map<number, HRow>, at: number, kind?: string): Baseline {
  const h = floorHour(at);
  const pick = (step: number, k: number) => Array.from({ length: k }, (_, i) => slots.get(h - (i + 1) * step)).filter((r): r is HRow => !!r && r.n > 0);
  const weekly = pick(WEEK, WEEKS);
  const daily = pick(DAY, DAYS);
  const basis: Basis | null = weekly.length >= 3 ? 'week' : daily.length >= 3 ? 'day' : null;
  const used = basis === 'week' ? weekly : basis === 'day' ? daily : [];
  const withCalls = used.filter((r) => r.n >= MIN_CALLS);
  const lat = (q: number) => withCalls.map((r) => quantile(r.hist, q, r.max) ?? NaN);
  const qw = used.filter((r) => r.x.qwN >= MIN_CALLS).map((r) => quantile(r.x.qw, 95) ?? NaN);
  const when = new Date(h).toISOString().slice(11, 16);
  return {
    at: h, basis, samples: used.length,
    description: basis === 'week' ? `same hour (${when} UTC) on the same weekday over the last ${weekly.length} weeks`
      : basis === 'day' ? `same hour (${when} UTC) over the last ${daily.length} days`
        : 'not enough history yet (needs this hour on at least 3 earlier days)',
    callsPerHour: rangeOf(used.map((r) => r.n), 0.3, 3),
    failureRate: rangeOf(withCalls.map((r) => (r.failed / r.n) * 100), 0.5, 0.5),
    avg: rangeOf(withCalls.map((r) => r.sum / r.n), 0.25, 1),
    p50: rangeOf(lat(50), 0.25, 1),
    p95: rangeOf(lat(95), 0.3, 2),
    queueWaitP95: kind === 'job' ? rangeOf(qw, 0.4, 5) : null,
  };
}

/** What is normal for this route, job, dependency or service at `at`, learned from past weeks (or days). */
export function baseline(db: Db, f: Filter, at = Date.now()): Baseline {
  const h = floorHour(at);
  const rows = load(db, totals(f), h - WEEKS * WEEK, h, 'h').filter((r) => (h - r.t) % DAY === 0);
  return baselineFrom(bySlot(rows), at, f.kind);
}

export interface BandPoint { t: number; basis: Basis | null; calls: Range | null; p95: Range | null; failureRate: Range | null }
/** Normal ranges for each chart bucket of a window (one baseline per hour), scaled to the bucket size. */
export function band(db: Db, f: Filter, starts: number[], bucketMs: number): BandPoint[] | null {
  if (!starts.length || starts[starts.length - 1] - starts[0] > 8 * DAY) return null;
  const first = floorHour(starts[0]);
  const slots = bySlot(load(db, totals(f), first - WEEKS * WEEK, floorHour(starts[starts.length - 1]), 'h'));
  const cache = new Map<number, Baseline>();
  const scale = bucketMs / HOUR;
  const sc = (r: Range | null, k: number): Range | null => (r ? { expected: r1(r.expected * k, 2)!, low: r1(r.low * k, 2)!, high: r1(r.high * k, 2)! } : null);
  let any = false;
  const out = starts.map((t) => {
    const h = floorHour(t);
    let b = cache.get(h);
    if (!b) { b = baselineFrom(slots, h, f.kind); cache.set(h, b); }
    if (b.basis) any = true;
    return { t, basis: b.basis, calls: sc(b.callsPerHour, scale), p95: b.p95, failureRate: b.failureRate };
  });
  return any ? out : null;
}

/** The long view: a route's (or job's, dependency's, service's) typical numbers over the last weeks. */
export function typical(db: Db, f: Filter, now = Date.now(), days = 28) {
  const from = now - days * DAY;
  const rows = [...load(db, totals(f), from, now, 'h'), ...load(db, totals(f), from, now, 'd')];
  if (!rows.length) return null;
  const all = [...bySlot(rows, () => 0).values()][0];
  const recent = [...bySlot(rows.filter((r) => r.t >= now - 7 * DAY), () => 0).values()][0];
  const before = [...bySlot(rows.filter((r) => r.t < now - 7 * DAY), () => 0).values()][0];
  const span = (now - minOf(rows.map((r) => r.t))) / DAY;
  const s = statsOf(all);
  const p95Change = recent && before && recent.n >= 20 && before.n >= 20
    ? r1(((quantile(recent.hist, 95, recent.max)! - quantile(before.hist, 95, before.max)!) / quantile(before.hist, 95, before.max)!) * 100, 0)
    : null;
  return { days: r1(Math.min(days, span), 1), ...s, callsPerDay: r1(all.n / Math.max(span, 1 / 24), 0), lastWeekVsBeforeP95Pct: p95Change };
}

// ---------------------------------------------------------------- long-range history

export type HistoryKind = 'http' | 'job' | 'dependency' | 'errors' | 'runtime';

/** Daily history over up to the full kept period (hourly and daily roll-ups merged). */
export function history(db: Db, { kind = 'http', service, name, days = 30 }: { kind?: HistoryKind; service?: string | null; name?: string | null; days?: number }, now = Date.now()) {
  const from = Math.floor((now - days * DAY) / DAY) * DAY;
  const day = (t: number) => Math.floor(t / DAY) * DAY;
  if (kind === 'errors') {
    const rows = load(db, { series: 'err', kind: 'unhandled', service, name }, from, now);
    const daily = [...bySlot(rows, day).values()].sort((a, b) => a.t - b.t).map((r) => ({ t: r.t, errors: r.n }));
    const groups = new Map<string, { fingerprint: string; service: string; count: number; days: Set<number>; versions: Set<string> }>();
    for (const r of rows) {
      const g = groups.get(r.name) || { fingerprint: r.name, service: r.service, count: 0, days: new Set(), versions: new Set() };
      g.count += r.n; g.days.add(day(r.t)); if (r.version) g.versions.add(r.version);
      groups.set(r.name, g);
    }
    const meta = new Map(db.all<{ fingerprint: string; class: string; message: string }>('SELECT fingerprint, class, message FROM error_groups').map((g) => [g.fingerprint, g]));
    return {
      kind, from, to: now, resolution: 'day', points: daily,
      groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 20).map((g) => ({
        fingerprint: g.fingerprint, service: g.service, class: meta.get(g.fingerprint)?.class ?? null, message: meta.get(g.fingerprint)?.message?.slice(0, 200) ?? null,
        count: g.count, daysSeen: g.days.size, versions: [...g.versions],
      })),
    };
  }
  if (kind === 'runtime') {
    const rows = load(db, { series: 'rt', service }, from, now);
    const points = [...bySlot(rows, day).values()].sort((a, b) => a.t - b.t).map((r) => ({
      t: r.t, cpu: r1(r.x.cpu / r.n), rssMb: r1(r.x.rss / r.n / 1048576, 0), eventLoopP99: r1(r.x.elP99 / r.n), eventLoopP99Max: r1(r.x.elP99Max), elu: r1(r.x.elu / r.n, 3),
    }));
    return { kind, from, to: now, resolution: 'day', points };
  }
  const f: Filter = kind === 'dependency' ? { series: 'dep', service, name } : { series: 'op', kind, service, name };
  const rows = load(db, f, from, now);
  const points = [...bySlot(rows, day).values()].sort((a, b) => a.t - b.t).map((r) => ({ t: r.t, ...statsOf(r) }));
  const out: Record<string, unknown> = { kind, from, to: now, resolution: 'day', points };
  if (kind !== 'dependency') {
    const versions = new Map<string, HRow[]>();
    for (const r of rows) versions.set(`${r.service}\u0000${r.version}`, [...(versions.get(`${r.service}\u0000${r.version}`) || []), r]);
    out.versions = [...versions.values()].map((list) => {
      const m = [...bySlot(list, () => 0).values()][0];
      return { service: list[0].service, version: list[0].version || null, firstSeen: minOf(list.map((r) => r.t)), lastSeen: maxOf(list.map((r) => r.t)), ...statsOf(m) };
    }).sort((a, b) => a.firstSeen - b.firstSeen);
  }
  if (!name && kind !== 'dependency') {
    const ops = new Map<string, HRow[]>();
    for (const r of rows) ops.set(`${r.service}\u0000${r.name}`, [...(ops.get(`${r.service}\u0000${r.name}`) || []), r]);
    out.operations = [...ops.values()].map((list) => ({ service: list[0].service, name: list[0].name, ...statsOf([...bySlot(list, () => 0).values()][0]) }))
      .sort((a, b) => b.calls - a.calls).slice(0, 30);
  }
  return out;
}

// ---------------------------------------------------------------- windows that reach past raw retention

const scaleHist = (h: Hist, k: number): Hist => Object.fromEntries(Object.entries(h).map(([b, c]) => [b, c * k]));
/** A row's counts, sums and histograms multiplied by k (k < 1 = the part of a row that falls in a window). */
function scaled(r: HRow, k: number): HRow {
  if (k === 1) return r;
  return {
    ...r, n: r.series === 'rt' ? r.n : r.n * k, failed: r.failed * k, sum: r.series === 'rt' ? r.sum : r.sum * k, hist: scaleHist(r.hist, k),
    x: r.series === 'rt' ? r.x : Object.fromEntries(Object.entries(r.x).map(([key, v]) => [key, typeof v === 'number' ? (key.endsWith('Max') ? v : v * k) : scaleHist(v, k)])),
  };
}
const lenOf = (r: HRow) => (r.res === 'd' ? DAY : HOUR);

/** Roll-up rows overlapping [from, to), each cut down to the part inside the window. */
function windowRows(db: Db, f: Filter, from: number, to: number): HRow[] {
  const out: HRow[] = [];
  for (const r of load(db, f, from - DAY, to)) {
    const len = lenOf(r);
    const overlap = Math.min(to, r.t + len) - Math.max(from, r.t);
    if (overlap > 0) out.push(scaled(r, overlap / len));
  }
  return out;
}

export const rawOldest = (db: Db): number | null => db.get<{ t: number | null }>('SELECT MIN(ts) t FROM traces')!.t;

/**
 * For a window that starts before the oldest raw data, the time up to which roll-ups are used (raw data
 * after it). null when raw data covers the window, or there is no older history to use.
 */
export function historySplit(db: Db, from: number): number | null {
  const until = Number(getSetting(db, 'history_until')) || 0;
  const oldest = rawOldest(db);
  if (!until || (oldest != null && from >= oldest - 60000)) return null;
  if (!db.get('SELECT 1 FROM history WHERE t < ? LIMIT 1', oldest ?? until)) return null;
  return until;
}

interface OpAcc { row: HRow; method: string | null; route: string | null; queue: string | null; last: number; spark: number[] }
const opKey = (service: string, name: string) => `${service}\u0000${name}`;

/** Requests or jobs in a window, from roll-ups before `split` and raw data after it. */
function hybridAcc(db: Db, w: { from: number; to: number; service?: string | null; name?: string | null }, kind: string, split: number, nSpark: number) {
  const ops = new Map<string, OpAcc>();
  const sparkAt = (t: number) => Math.min(nSpark - 1, Math.max(0, Math.floor(((t - w.from) / (w.to - w.from)) * nSpark)));
  const acc = (service: string, name: string) => {
    const k = opKey(service, name);
    let a = ops.get(k);
    if (!a) {
      const sp = name.indexOf(' ');
      a = { row: emptyRow('h', 'op', 0, service, kind, name, ''), method: kind === 'http' && sp > 0 ? name.slice(0, sp) : null, route: kind === 'http' && sp > 0 ? name.slice(sp + 1) : null, queue: null, last: 0, spark: new Array(nSpark).fill(0) };
      ops.set(k, a);
    }
    return a;
  };
  for (const r of windowRows(db, { series: 'op', kind, service: w.service, name: w.name }, w.from, Math.min(split, w.to))) {
    const a = acc(r.service, r.name);
    mergeInto(a.row, r);
    a.last = Math.max(a.last, Math.min(r.t + lenOf(r), split));
    a.spark[sparkAt(Math.max(r.t, w.from))] += r.n;
  }
  if (w.to > split) {
    const cond = `${w.service ? ' AND service = ?' : ''}${w.name ? ' AND name = ?' : ''}`;
    const args = [...(w.service ? [w.service] : []), ...(w.name ? [w.name] : [])];
    for (const r of db.all<{ service: string; name: string; method: string | null; route: string | null; queue: string | null; duration: number; failed: number; status: number | null; ts: number; queue_wait: number | null }>(
      `SELECT service, name, method, route, queue, duration, failed, status, ts, queue_wait FROM traces WHERE kind = ? AND ts >= ? AND ts <= ?${cond}`, kind, Math.max(split, w.from), w.to, ...args)) {
      const a = acc(r.service, r.name);
      const o = a.row;
      o.n++; o.failed += r.failed; o.sum += r.duration; o.max = Math.max(o.max ?? 0, r.duration); histAdd(o.hist, r.duration);
      const st = r.status ?? 0;
      mergeX(o.x, { s4: st >= 400 && st < 500 ? 1 : 0, s5: st >= 500 ? 1 : 0 });
      if (r.queue_wait != null) mergeX(o.x, { qw: histAdd({}, r.queue_wait), qwN: 1, qwSum: r.queue_wait });
      if (r.method) a.method = r.method;
      if (r.route) a.route = r.route;
      if (r.queue) a.queue = r.queue;
      a.last = Math.max(a.last, r.ts);
      a.spark[sparkAt(r.ts)]++;
    }
  }
  return ops;
}

/** The Requests / Jobs list for a window reaching past raw retention (same shape as the raw-data list). */
export function hybridOperations(db: Db, w: { from: number; to: number; service?: string | null; name?: string | null }, kind: string, split: number) {
  const minutes = (w.to - w.from) / 60000;
  return [...hybridAcc(db, w, kind, split, 24).values()].filter((a) => a.row.n >= 0.5).map((a) => {
    const s = statsOf(a.row);
    const out: Record<string, unknown> = {
      service: a.row.service, name: a.row.name, method: a.method, route: a.route, ...s, totalTime: Math.round(a.row.sum),
      rpm: r1(a.row.n / minutes, 2), lastSeen: a.last, spark: a.spark.map((v) => Math.round(v)), s4xx: Math.round(a.row.x.s4 || 0), s429: Math.round(a.row.x.s429 || 0), fromHistory: true,
    };
    if (kind === 'job') {
      out.queue = a.queue;
      out.queueWaitAvg = a.row.x.qwN ? r1(a.row.x.qwSum / a.row.x.qwN) : null;
      out.queueWaitP95 = a.row.x.qw ? r1(quantile(a.row.x.qw, 95)) : null;
    }
    return out;
  }).sort((a, b) => (b.calls as number) - (a.calls as number));
}

/** Chart series for a window reaching past raw retention: hourly (or coarser) buckets, same keys as raw series. */
export function hybridSeries(db: Db, w: { from: number; to: number; service?: string | null; name?: string | null }, kind: string, split: number) {
  const size = Math.max(HOUR, Math.ceil((w.to - w.from) / 60 / HOUR) * HOUR);
  const start = Math.floor(w.from / size) * size;
  const n = Math.max(1, Math.ceil((w.to - start) / size));
  const buckets = Array.from({ length: n }, (_, i) => emptyRow('h', 'op', start + i * size, '', kind, '', ''));
  const at = (t: number) => buckets[Math.min(n - 1, Math.max(0, Math.floor((t - start) / size)))];
  for (const r of windowRows(db, totals({ series: 'op', kind, service: w.service, name: w.name }), w.from, Math.min(split, w.to))) mergeInto(at(Math.max(r.t, w.from)), r);
  if (w.to > split) {
    for (const r of db.all<{ duration: number; failed: number; status: number | null; ts: number; queue_wait: number | null }>(
      `SELECT duration, failed, status, ts, queue_wait FROM traces WHERE kind = ? AND ts >= ? AND ts <= ?${w.service ? ' AND service = ?' : ''}${w.name ? ' AND name = ?' : ''}`, kind, Math.max(split, w.from), w.to, ...(w.service ? [w.service] : []), ...(w.name ? [w.name] : []))) {
      const o = at(r.ts);
      o.n++; o.failed += r.failed; o.sum += r.duration; o.max = Math.max(o.max ?? 0, r.duration); histAdd(o.hist, r.duration);
      const st = r.status ?? 0;
      mergeX(o.x, { s4: st >= 400 && st < 500 ? 1 : 0, s5: st >= 500 ? 1 : 0 });
      if (r.queue_wait != null) mergeX(o.x, { qw: histAdd({}, r.queue_wait), qwN: 1, qwSum: r.queue_wait });
    }
  }
  return {
    bucketMs: size,
    fromHistory: true,
    points: buckets.map((b) => {
      const s4 = Math.round(b.x.s4 || 0), s5 = Math.round(b.x.s5 || 0), count = Math.round(b.n);
      const p: Record<string, unknown> = {
        t: b.t, count, rpm: r1(b.n / (size / 60000), 2), failed: Math.round(b.failed), s2xx: Math.max(0, count - s4 - s5), s4xx: s4, s5xx: s5,
        avg: b.n ? r1(b.sum / b.n) : null, p95: r1(quantile(b.hist, 95, b.max)), p50: r1(quantile(b.hist, 50, b.max)), failureRate: b.n ? r1((b.failed / b.n) * 100, 2) : 0,
      };
      if (kind === 'job') { p.queueWaitAvg = b.x.qwN ? r1(b.x.qwSum / b.x.qwN) : null; p.queueWaitP95 = b.x.qw ? r1(quantile(b.x.qw, 95)) : null; }
      return p;
    }),
  };
}

/** Unhandled errors in the roll-ups between from and to (for windows past raw retention). */
export function historyErrorCount(db: Db, from: number, to: number, service?: string | null): number {
  return Math.round(windowRows(db, { series: 'err', kind: 'unhandled', service }, from, to).reduce((a, r) => a + r.n, 0));
}

export interface UsualWindow { basis: Basis; samples: number; description: string; requests: number; failureRate: number; avg: number | null; p95: number | null }
/**
 * The same window on earlier weeks (or, for windows up to a day, earlier days): the honest reference for
 * "is this more or less than usual?". Only periods fully inside the kept history count.
 */
export function usualWindow(db: Db, f: Filter, from: number, to: number): UsualWindow | null {
  const until = Number(getSetting(db, 'history_until')) || 0;
  const oldest = db.get<{ t: number | null }>('SELECT MIN(t) t FROM history')!.t;
  if (!until || oldest == null) return null;
  const tryStep = (step: number, max: number, basis: Basis): UsualWindow | null => {
    const samples: Stats[] = [];
    for (let k = 1; k <= max; k++) {
      const a = from - k * step, b = to - k * step;
      if (a < oldest || b > until) continue;
      const m = [...bySlot(windowRows(db, totals(f), a, b), () => 0).values()][0];
      samples.push(m ? statsOf(m) : { calls: 0, failed: 0, failureRate: 0, avg: null, p50: null, p95: null, p99: null, max: null });
    }
    if (samples.length < 2) return null;
    const med = (v: Array<number | null>) => { const x = v.filter((y): y is number => y != null); return x.length ? r1(median(x), 2) : null; };
    return {
      basis, samples: samples.length,
      description: basis === 'week' ? `the same window on the last ${samples.length} weeks` : `the same window on the last ${samples.length} days`,
      requests: Math.round(median(samples.map((s) => s.calls))), failureRate: med(samples.map((s) => s.failureRate)) ?? 0, avg: med(samples.map((s) => s.avg)), p95: med(samples.map((s) => s.p95)),
    };
  };
  return tryStep(WEEK, 4, 'week') ?? (to - from <= DAY ? tryStep(DAY, 7, 'day') : null);
}

// ---------------------------------------------------------------- demo data

/**
 * Demo only: fills `days` of history before the generated raw data. Traffic follows the generated day's
 * shape per hour of day (lighter on weekends, with jitter); latency, failures, dependencies and errors use
 * each series' typical profile from before the demo's release, so one-off incidents in the generated day
 * don't become "normal" and the release's regression still stands out.
 */
/** The demo's weekly rhythm: weekends get 55% of a weekday's traffic (the generator and the seeded history agree). */
export const weekdayFactor = (ts: number): number => { const dow = new Date(ts).getUTCDay(); return dow === 0 || dow === 6 ? 0.55 : 1; };

export function seedHistory(db: Db, { days = 56, now = Date.now() }: { days?: number; now?: number } = {}): number {
  const oldest = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM traces')!.t;
  if (oldest == null) return 0;
  const rawFrom = floorHour(oldest);
  const src = db.all("SELECT * FROM history WHERE res = 'h' AND t >= ? AND t < ?", rawFrom, floorHour(now)).map(parse);
  const firstVersion = new Map<string, { t: number; v: string }>();
  for (const r of src) if (r.series === 'op' && r.version && (!firstVersion.has(r.service) || r.t < firstVersion.get(r.service)!.t)) firstVersion.set(r.service, { t: r.t, v: r.version });
  const pre = (r: HRow) => !r.version || r.version === firstVersion.get(r.service)?.v;
  const scaleRow = scaled;
  const merged = (rows: HRow[]) => { const m = new Map<string, HRow>(); for (const r of rows) { const k = `${r.series}\u0000${r.service}\u0000${r.kind}\u0000${r.name}`; const c = m.get(k); if (c) mergeInto(c, r); else m.set(k, mergeInto({ ...emptyRow('h', r.series, 0, r.service, r.kind, r.name, ''), version: r.series === 'op' || r.series === 'err' ? firstVersion.get(r.service)?.v ?? '' : '' }, r)); } return m; };
  const preOps = src.filter((r) => r.series === 'op' && pre(r));
  const opProfile = merged(preOps.length ? preOps : src.filter((r) => r.series === 'op'));
  // Dependencies and queries carry no version: like routes, take them from the hours before each app's next
  // version (a release's regressions are what the history should be the baseline for, not part of it).
  const nextVersionAt = new Map<string, number>();
  for (const r of src) if (r.series === 'op' && r.version && !pre(r) && (!nextVersionAt.has(r.service) || r.t < nextVersionAt.get(r.service)!)) nextVersionAt.set(r.service, r.t);
  const preDep = (r: HRow) => r.t < (nextVersionAt.get(r.service) ?? Infinity);
  const deps = src.filter((r) => r.series === 'dep' || r.series === 'sql');
  const preDeps = deps.filter(preDep);
  const depProfile = merged([...(preDeps.length ? preDeps : deps), ...src.filter((r) => r.series === 'err' && pre(r))]);
  // Dependencies scale with all of a service's traffic; errors with its traffic before the release.
  const svcAll = new Map<string, number>();
  const svcPre = new Map<string, number>();
  for (const r of src) if (r.series === 'op') { svcAll.set(r.service, (svcAll.get(r.service) || 0) + r.n); if (pre(r)) svcPre.set(r.service, (svcPre.get(r.service) || 0) + r.n); }
  // Dependencies scale with the traffic of the hours their profile came from.
  const svcPreDep = new Map<string, number>();
  for (const r of src) if (r.series === 'op' && preDep(r)) svcPreDep.set(r.service, (svcPreDep.get(r.service) || 0) + r.n);

  // Traffic per hour of day, from the generated day (the first, partial hour only if it is the only one).
  const hourRows = (hod: number) => {
    const full = src.filter((r) => r.t > rawFrom && (r.t / HOUR) % 24 === hod);
    if (full.length) return { rows: full, k: 1 };
    const part = (rawFrom + HOUR - oldest) / HOUR;
    return { rows: src.filter((r) => r.t === rawFrom), k: part > 0.1 ? 1 / part : 0 };
  };
  const shapes = Array.from({ length: 24 }, (_, hod) => {
    const { rows, k } = hourRows(hod);
    const ops = new Map<string, number>();
    const svc = new Map<string, number>();
    // Per weekday-hour: the generated hour's own weekday factor taken out, each seeded day's put back in below.
    for (const r of rows) if (r.series === 'op') { const kk = k / weekdayFactor(r.t); const key = `op\u0000${r.service}\u0000${r.kind}\u0000${r.name}`; ops.set(key, (ops.get(key) || 0) + r.n * kk); svc.set(r.service, (svc.get(r.service) || 0) + r.n * kk); }
    return { ops, svc, rt: rows.filter((r) => r.series === 'rt') };
  });

  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const out: HRow[] = [];
  for (let t = rawFrom - days * DAY; t < rawFrom; t += HOUR) {
    const k = weekdayFactor(t) * (0.88 + rnd() * 0.24);
    const shape = shapes[(t / HOUR) % 24];
    for (const [key, n] of shape.ops) {
      const p = opProfile.get(key);
      if (p?.n) out.push({ ...scaleRow(p, (n / p.n) * k), res: 'h', t });
    }
    for (const p of depProfile.values()) {
      const total = (p.series === 'err' ? svcPre : preDeps.length ? svcPreDep : svcAll).get(p.service);
      const now_ = shape.svc.get(p.service);
      if (total && now_ && p.n) out.push({ ...scaleRow(p, (now_ / total) * k), res: 'h', t });
    }
    for (const r of shape.rt) out.push({ ...r, res: 'h', t });
  }
  out.push(...totalsOf(out));
  db.tx(() => write(db, out));
  return out.length;
}

/** Totals (calls, failures, latency percentiles) of requests or jobs in a window past raw retention. */
export function hybridTotals(db: Db, w: { from: number; to: number; service?: string | null; name?: string | null }, kind: string, split: number): Stats & { totalTime: number; s4xx: number } {
  const all = emptyRow('h', 'op', 0, '', kind, '', '');
  for (const r of windowRows(db, totals({ series: 'op', kind, service: w.service, name: w.name }), w.from, Math.min(split, w.to))) mergeInto(all, r);
  if (w.to > split) {
    for (const r of db.all<{ duration: number; failed: number; status: number | null }>(
      `SELECT duration, failed, status FROM traces WHERE kind = ? AND ts >= ? AND ts <= ?${w.service ? ' AND service = ?' : ''}${w.name ? ' AND name = ?' : ''}`, kind, Math.max(split, w.from), w.to, ...(w.service ? [w.service] : []), ...(w.name ? [w.name] : []))) {
      all.n++; all.failed += r.failed; all.sum += r.duration; all.max = Math.max(all.max ?? 0, r.duration); histAdd(all.hist, r.duration);
      if ((r.status ?? 0) >= 400 && (r.status ?? 0) < 500) mergeX(all.x, { s4: 1 });
    }
  }
  return { ...statsOf(all), totalTime: Math.round(all.sum), s4xx: Math.round(all.x.s4 || 0) };
}
