// Anomaly detection: finds what is unusual without anyone writing a rule. Every minute, the last 15 minutes of
// every route, job, SQL statement and connection pool are compared with what is normal for them at this hour:
// the same hour on the same weekday over past weeks, or over past days, or (for a new install) the last day's
// hours. Normal ranges are robust (median ± 3 MADs, from the hourly roll-ups), latency is compared with hours of
// similar traffic, and an anomaly opens only after it holds for 3 runs in a row and closes after 5 normal ones.
//
// This is detection only: it says what is unusual, where and since when. Why is the investigation's job.
import type { Db } from './db.js';
import { DAY, HOUR, WEEK, quantile, rangeOf, slotRows, type HRow, type Range } from './history.js';
import { percentile, queryId } from './queries.js';
import { assignGroup } from './correlate.js';

export type Signal = 'latency' | 'errors' | 'traffic' | 'rate_limited' | 'query_latency' | 'pool_wait' | 'cpu' | 'event_loop' | 'memory';
/** 'service': the app's process (CPU, event loop, memory); its name is the app's. */
export type Target = 'http' | 'job' | 'query' | 'pool' | 'service';
export type Basis = 'week' | 'day' | 'recent' | 'none';

export const SIGNALS: Record<Signal, { label: string; unit: string }> = {
  latency: { label: 'Latency (p95)', unit: 'ms' },
  errors: { label: 'Error rate', unit: '%' },
  traffic: { label: 'Traffic', unit: 'calls' },
  rate_limited: { label: 'Rate limited (429)', unit: '%' },
  query_latency: { label: 'Query regression (p95)', unit: 'ms' },
  pool_wait: { label: 'Connection wait (p95)', unit: 'ms' },
  cpu: { label: 'CPU', unit: 'cpu%' },
  event_loop: { label: 'Event loop delay (p99)', unit: 'ms' },
  memory: { label: 'Memory (RSS)', unit: 'MB' },
};

/** The window each run judges, and how far behind now it ends (SDKs flush every few seconds). */
export const WINDOW_MS = 15 * 60000;
const LAG_MS = 60000;
/** Runs in a row a breach must hold before it opens, and normal runs before an open anomaly closes. */
export const OPEN_AFTER = 3;
export const CLOSE_AFTER = 5;
const MIN_CALLS = 20;

export interface AnomalyRow {
  id: number; key: string; signal: Signal; target: Target; service: string; name: string; system: string | null; direction: 'up' | 'down';
  state: 'pending' | 'open' | 'closed'; started: number; opened: number | null; ended: number | null; last_eval: number;
  breaches: number; normals: number; value: number; peak: number; expected: number; low: number; high: number;
  basis: Basis; samples: number; calls: number; version: string | null; detail: string | null;
  /** 0.21.1: the group of anomalies it happened together with (its own id when alone), and why it joined. */
  group_id: number | null; links: string | null;
}

interface Measured {
  signal: Signal; target: Target; service: string; name: string; system: string | null; direction: 'up' | 'down';
  value: number; expected: number; low: number; high: number; basis: Basis; samples: number; calls: number; version: string | null;
  detail: Record<string, unknown>;
}

const r2 = (v: number) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------- baselines from the hourly roll-ups

interface Slots { basis: Basis; rows: HRow[] }

/** Which past hours count as "this hour": weeks if 3+ of them exist, else days, else the last day's hours. */
function pickBasis(byT: Map<number, HRow>, h: number, ok: (r: HRow) => boolean): Slots {
  const take = (step: number, k: number) => Array.from({ length: k }, (_, i) => byT.get(h - (i + 1) * step)).filter((r): r is HRow => !!r && ok(r));
  const weeks = take(WEEK, 8);
  if (weeks.length >= 3) return { basis: 'week', rows: weeks };
  const days = take(DAY, 14);
  if (days.length >= 3) return { basis: 'day', rows: days };
  const recent = take(HOUR, 24);
  if (recent.length >= 6) return { basis: 'recent', rows: recent };
  return { basis: 'none', rows: [] };
}

/** Recent hours carry no notion of "at this hour", so their range is widened. */
const widen = (r: Range | null, basis: Basis): Range | null => {
  if (!r || basis !== 'recent') return r;
  const half = (r.high - r.expected) * 1.5;
  return { expected: r.expected, low: Math.max(0, r.expected - half), high: r.expected + half };
};

export function slotsNeeded(h: number): number[] {
  const out = new Set<number>();
  for (let i = 1; i <= 8; i++) out.add(h - i * WEEK);
  for (let i = 1; i <= 14; i++) out.add(h - i * DAY);
  for (let i = 1; i <= 24; i++) out.add(h - i * HOUR);
  return [...out];
}

/** History rows grouped per thing (service, kind, name), each a map of slot time → merged row (versions merged). */
function grouped(rows: HRow[]): Map<string, Map<number, HRow>> {
  const out = new Map<string, Map<number, HRow>>();
  for (const r of rows) {
    const k = `${r.service}\u0000${r.kind}\u0000${r.name}`;
    let m = out.get(k);
    if (!m) { m = new Map(); out.set(k, m); }
    const cur = m.get(r.t);
    if (!cur) m.set(r.t, { ...r, hist: { ...r.hist }, x: { ...r.x } });
    else {
      cur.n += r.n; cur.failed += r.failed; cur.sum += r.sum; cur.max = Math.max(cur.max ?? 0, r.max ?? 0);
      for (const [b, c] of Object.entries(r.hist)) cur.hist[b] = (cur.hist[b] || 0) + c;
      for (const [xk, xv] of Object.entries(r.x)) if (typeof xv === 'number') cur.x[xk] = (cur.x[xk] || 0) + xv;
    }
  }
  return out;
}

// ---------------------------------------------------------------- the current window

interface Acc { n: number; failed: number; s429: number; d: number[]; versions: Map<string, number> }
const acc = (): Acc => ({ n: 0, failed: 0, s429: 0, d: [], versions: new Map() });
const topVersion = (m: Map<string, number>): string | null => { let best: string | null = null; let n = -1; for (const [v, c] of m) if (c > n) { best = v; n = c; } return best; };
const p95 = (d: number[]): number => percentile(d.sort((a, b) => a - b), 95) ?? 0;

/**
 * Everything unusual in the window ending at `end`, compared with its baseline. Pure reading: the state
 * machine in `detect` decides what becomes an anomaly.
 */
export function measure(db: Db, end: number): Measured[] {
  const from = end - WINDOW_MS;
  const h = Math.floor(end / HOUR) * HOUR;
  const perHour = HOUR / WINDOW_MS;
  const out: Measured[] = [];
  const slots = slotsNeeded(h);

  // Routes and jobs.
  const ops = new Map<string, Acc>();
  const live = new Set<string>();
  for (const r of db.all<{ service: string; kind: string; name: string; duration: number; failed: number; status: number | null; version: string | null }>(
    "SELECT service, kind, name, duration, failed, status, version FROM traces WHERE kind IN ('http', 'job') AND ts > ? AND ts <= ?", from, end)) {
    const k = `${r.service}\u0000${r.kind}\u0000${r.name}`;
    let a = ops.get(k);
    if (!a) { a = acc(); ops.set(k, a); }
    a.n++; a.failed += r.failed ? 1 : 0; if (r.status === 429) a.s429++; a.d.push(r.duration);
    if (r.version) a.versions.set(r.version, (a.versions.get(r.version) || 0) + 1);
    live.add(r.service);
  }
  const opHist = grouped(slotRows(db, 'op', slots));
  for (const k of new Set([...ops.keys(), ...opHist.keys()])) {
    const [service, kind, name] = k.split('\u0000') as [string, Target, string];
    if (kind !== 'http' && kind !== 'job') continue;
    const cur = ops.get(k) ?? acc();
    const byT = opHist.get(k) ?? new Map<number, HRow>();
    const version = topVersion(cur.versions);
    const base = { target: kind, service, name, system: null, version, calls: cur.n };

    // Traffic: up when it is far above normal, down when a busy route has gone quiet while its app still reports.
    const any = pickBasis(byT, h, (r) => r.n > 0);
    const calls = widen(rangeOf(any.rows.map((r) => r.n / perHour), 0.5, 5), any.basis);
    if (calls && any.basis !== 'recent') {
      if (cur.n >= 30 && cur.n > calls.high && cur.n >= 2 * calls.expected) {
        out.push({ ...base, signal: 'traffic', direction: 'up', value: cur.n, ...calls, basis: any.basis, samples: any.rows.length, detail: {} });
      } else if (calls.expected >= 30 && live.has(service) && cur.n < calls.low && cur.n <= 0.4 * calls.expected) {
        out.push({ ...base, signal: 'traffic', direction: 'down', value: cur.n, ...calls, basis: any.basis, samples: any.rows.length, detail: {} });
      }
    }
    if (cur.n < MIN_CALLS) continue;

    // Latency, against hours with similar traffic when there are enough of them: a slow peak hour is normal.
    const busy = pickBasis(byT, h, (r) => r.n >= 5);
    const rate = cur.n * perHour;
    const similar = busy.rows.filter((r) => r.n >= rate / 2 && r.n <= rate * 2);
    const latRows = similar.length >= 3 ? similar : busy.rows;
    const lat = widen(rangeOf(latRows.map((r) => quantile(r.hist, 95, r.max) ?? NaN), 0.3, 2), busy.basis);
    if (lat) {
      const v = p95(cur.d);
      if (v > lat.high && v >= lat.expected * 1.5 && v - lat.expected >= 50) {
        const load = calls && rate / perHour > calls.high ? 'high' : 'normal';
        out.push({ ...base, signal: 'latency', direction: 'up', value: r2(v), ...lat, basis: busy.basis, samples: latRows.length,
          detail: { loadMatched: similar.length >= 3, load } });
      }
    }

    // Errors (failed requests, or failed job runs), in percent.
    const err = widen(rangeOf(busy.rows.map((r) => (r.failed / r.n) * 100), 0.5, 1), busy.basis);
    const errPct = (cur.failed / cur.n) * 100;
    if (err && cur.failed >= 5 && errPct > err.high && errPct >= err.expected * 2) {
      out.push({ ...base, signal: 'errors', direction: 'up', value: r2(errPct), ...err, basis: busy.basis, samples: busy.rows.length, detail: { failed: cur.failed } });
    }

    // 429s (only hours rolled up since 0.21 know them).
    if (kind === 'http' && cur.s429 >= 5) {
      const with429 = pickBasis(byT, h, (r) => r.n >= 5 && typeof r.x.s429 === 'number');
      const rl = widen(rangeOf(with429.rows.map((r) => (r.x.s429 / r.n) * 100), 0.5, 1), with429.basis);
      const pct = (cur.s429 / cur.n) * 100;
      if (rl && pct > rl.high && pct >= rl.expected * 2) {
        out.push({ ...base, signal: 'rate_limited', direction: 'up', value: r2(pct), ...rl, basis: with429.basis, samples: with429.rows.length, detail: { limited: cur.s429 } });
      }
    }
  }

  // SQL statements (the costliest 50 per service and hour are rolled up, so only those have a baseline).
  const sqlHist = grouped(slotRows(db, 'sql', slots));
  if (sqlHist.size) {
    const qs = new Map<string, Acc>();
    for (const r of db.all<{ service: string; sys: string; stmt: string; per: number; n: number }>(
      `SELECT service, COALESCE(system, 'db') sys, SUBSTR(COALESCE(statement, name), 1, 500) stmt, duration / MAX("count", 1) per, MAX("count", 1) n
       FROM spans WHERE kind = 'db' AND ts > ? AND ts <= ?`, from, end)) {
      const k = `${r.service}\u0000${r.sys}\u0000${r.stmt}`;
      if (!sqlHist.has(k)) continue;
      let a = qs.get(k);
      if (!a) { a = acc(); qs.set(k, a); }
      a.n += r.n; a.d.push(r.per);
    }
    for (const [k, cur] of qs) {
      if (cur.n < MIN_CALLS) continue;
      const [service, system, statement] = k.split('\u0000');
      const b = pickBasis(sqlHist.get(k)!, h, (r) => r.n >= 5);
      const lat = widen(rangeOf(b.rows.map((r) => quantile(r.hist, 95, r.max) ?? NaN), 0.3, 1), b.basis);
      const v = p95(cur.d);
      if (lat && v > lat.high && v >= lat.expected * 1.5 && v - lat.expected >= 5) {
        out.push({ signal: 'query_latency', target: 'query', service, name: statement, system, direction: 'up', value: r2(v), ...lat,
          basis: b.basis, samples: b.rows.length, calls: cur.n, version: null, detail: {} });
      }
    }
  }

  // Connection pools: how long calls waited for a free connection. Waits are rare when a pool is healthy, so a
  // pool with no history of waiting is judged on a fixed bar instead.
  const poolHist = grouped(slotRows(db, 'dep', slots).filter((r) => r.kind === 'pool'));
  const pools = new Map<string, Acc & { system: string | null; queued: number[] }>();
  for (const r of db.all<{ service: string; name: string; system: string | null; duration: number; waiting: number | null }>(
    `SELECT service, name, system, duration, pool_waiting waiting FROM spans WHERE kind = 'pool' AND ts > ? AND ts <= ?`, from, end)) {
    const k = `${r.service}\u0000pool\u0000${r.name}`;
    let a = pools.get(k);
    if (!a) { a = { ...acc(), system: r.system, queued: [] }; pools.set(k, a); }
    a.n++; a.d.push(r.duration); if (r.waiting != null) a.queued.push(Number(r.waiting));
  }
  for (const [k, cur] of pools) {
    if (cur.n < 10) continue;
    const [service, , name] = k.split('\u0000');
    const b = pickBasis(poolHist.get(k) ?? new Map(), h, (r) => r.n >= 5);
    const lat = widen(rangeOf(b.rows.map((r) => quantile(r.hist, 95, r.max) ?? NaN), 0.5, 5), b.basis);
    const v = p95(cur.d);
    const detail = { waits: cur.n, maxQueued: cur.queued.length ? Math.max(...cur.queued) : null };
    if (lat && v > lat.high && v >= lat.expected * 2 && v >= 20) {
      out.push({ signal: 'pool_wait', target: 'pool', service, name, system: cur.system, direction: 'up', value: r2(v), ...lat, basis: b.basis, samples: b.rows.length, calls: cur.n, version: null, detail });
    } else if (!lat && cur.n >= 20 && v >= 100) {
      out.push({ signal: 'pool_wait', target: 'pool', service, name, system: cur.system, direction: 'up', value: r2(v), expected: 0, low: 0, high: 100, basis: 'none', samples: 0, calls: cur.n, version: null, detail });
    }
  }

  // The app's process: CPU, event loop delay and memory, averaged over its instances' samples.
  const rtHist = grouped(slotRows(db, 'rt', slots));
  for (const r of db.all<{ service: string; n: number; cpu: number | null; el: number | null; nEl: number; rss: number | null; inst: number }>(
    `SELECT service, COUNT(*) n, AVG(cpu) cpu, AVG(el_p99) el, COUNT(el_p99) nEl, AVG(rss) rss, COUNT(DISTINCT instance) inst FROM runtime WHERE ts > ? AND ts <= ? GROUP BY service`, from, end)) {
    if (r.n < 10) continue;
    const byT = rtHist.get(`${r.service}\u0000runtime\u0000`) ?? new Map<number, HRow>();
    const b = pickBasis(byT, h, (x) => x.n >= 10);
    const base = { target: 'service' as const, service: r.service, name: r.service, system: null, direction: 'up' as const, basis: b.basis, samples: b.rows.length, calls: r.n, version: null };
    const check = (signal: Signal, v: number | null, per: (x: HRow) => number, rel: number, abs: number, ok: (v: number, e: number) => boolean, detail: Record<string, unknown> = {}) => {
      if (v == null || !b.rows.length) return;
      const range = widen(rangeOf(b.rows.map(per), rel, abs), b.basis);
      if (range && v > range.high && ok(v, range.expected)) out.push({ ...base, signal, value: r2(v), ...range, detail: { instances: r.inst, ...detail } });
    };
    check('cpu', r.cpu, (x) => (x.x.cpu || 0) / x.n, 0.3, 5, (v, e) => v >= e * 1.5 && v - e >= 15);
    if (r.nEl >= 10) check('event_loop', r.el, (x) => (x.x.elP99 || 0) / x.n, 0.5, 5, (v, e) => v >= e * 2 && v - e >= 20);
    check('memory', r.rss == null ? null : r.rss / 1048576, (x) => (x.x.rss || 0) / x.n / 1048576, 0.2, 50, (v, e) => v >= e * 1.3 && v - e >= 100);
  }
  return out;
}

// ---------------------------------------------------------------- the state machine

// Unit separator, not NUL: SQLite text stops at a NUL character.
export const keyOf = (m: Pick<Measured, 'signal' | 'target' | 'service' | 'name' | 'direction'>) => [m.signal, m.target, m.service, m.name, m.direction].join('\u001f');

export interface Transition {
  kind: 'opened' | 'closed'; anomaly: AnomalyRow;
  /** Its group then: how many members, and how many others are still open (alerts notify once per group). */
  group: { id: number; size: number; othersOpen: number };
}
const groupState = (db: Db, a: AnomalyRow): Transition['group'] => {
  const id = a.group_id ?? a.id;
  const r = db.get<{ n: number; open: number }>("SELECT COUNT(*) n, SUM(state = 'open' AND id != ?) open FROM anomalies WHERE COALESCE(group_id, id) = ?", a.id, id)!;
  return { id, size: r.n, othersOpen: r.open || 0 };
};

/**
 * One detection run: breaches extend or start pending anomalies, a pending one opens after OPEN_AFTER runs in
 * a row, an open one closes after CLOSE_AFTER normal runs. Returns what opened or closed, for alerts.
 */
export function detect(db: Db, now = Date.now(), stepMs = 60000): Transition[] {
  const end = now - LAG_MS;
  const found = new Map(measure(db, end).map((m) => [keyOf(m), m]));
  const active = new Map(db.all<AnomalyRow>("SELECT * FROM anomalies WHERE state IN ('pending', 'open')").map((r) => [r.key, r]));
  const changed: Transition[] = [];
  db.tx(() => {
    for (const [key, m] of found) {
      const cur = active.get(key);
      const detail = JSON.stringify(m.detail);
      if (!cur) {
        db.run(`INSERT INTO anomalies(key, signal, target, service, name, system, direction, state, started, last_eval, breaches, normals, value, peak, expected, low, high, basis, samples, calls, version, detail)
          VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key, m.signal, m.target, m.service, m.name, m.system, m.direction, end - WINDOW_MS, now, m.value, m.value, m.expected, m.low, m.high, m.basis, m.samples, m.calls, m.version, detail);
        continue;
      }
      const breaches = cur.breaches + 1;
      const opens = cur.state === 'pending' && breaches >= OPEN_AFTER;
      const peak = m.direction === 'down' ? Math.min(cur.peak, m.value) : Math.max(cur.peak, m.value);
      db.run(`UPDATE anomalies SET state = ?, opened = COALESCE(opened, ?), last_eval = ?, breaches = ?, normals = 0, value = ?, peak = ?, expected = ?, low = ?, high = ?,
        basis = ?, samples = ?, calls = ?, version = COALESCE(version, ?), detail = ? WHERE id = ?`,
      opens || cur.state === 'open' ? 'open' : 'pending', opens ? now : null, now, breaches, m.value, peak, m.expected, m.low, m.high, m.basis, m.samples, m.calls, m.version, detail, cur.id);
      if (opens) {
        assignGroup(db, db.get<AnomalyRow>('SELECT * FROM anomalies WHERE id = ?', cur.id)!, now);
        const row = db.get<AnomalyRow>('SELECT * FROM anomalies WHERE id = ?', cur.id)!;
        changed.push({ kind: 'opened', anomaly: row, group: groupState(db, row) });
      }
    }
    for (const [key, cur] of active) {
      if (found.has(key)) continue;
      if (cur.state === 'pending') { db.run('DELETE FROM anomalies WHERE id = ?', cur.id); continue; }
      const normals = cur.normals + 1;
      if (normals >= CLOSE_AFTER) {
        db.run("UPDATE anomalies SET state = 'closed', ended = ?, normals = ?, last_eval = ? WHERE id = ?", end - (CLOSE_AFTER - 1) * stepMs, normals, now, cur.id);
        const row = db.get<AnomalyRow>('SELECT * FROM anomalies WHERE id = ?', cur.id)!;
        changed.push({ kind: 'closed', anomaly: row, group: groupState(db, row) });
      } else db.run('UPDATE anomalies SET normals = ?, last_eval = ? WHERE id = ?', normals, now, cur.id);
    }
    // Closed anomalies are kept as long as the raw data they describe.
    db.run("DELETE FROM anomalies WHERE state = 'closed' AND ended < ?", now - 90 * DAY);
  });
  return changed;
}

/** Runs detection over a past stretch (the demo data's last hours), every `stepMs`. */
export function replay(db: Db, from: number, to: number, stepMs = 5 * 60000): Transition[] {
  const out: Transition[] = [];
  for (let t = from; t <= to; t += stepMs) out.push(...detect(db, t, stepMs));
  return out;
}

// ---------------------------------------------------------------- reading

const fmtMs = (v: number) => (v >= 1000 ? `${r2(v / 1000)} s` : `${Math.round(v)} ms`);
/** A signal from a newer version (after a downgrade) reads as its own name instead of failing the page. */
const meta = (signal: Signal) => SIGNALS[signal] ?? { label: String(signal), unit: '' };
const fmtV = (signal: Signal, v: number) => {
  const u = meta(signal).unit;
  return u === 'ms' ? fmtMs(v) : u === '%' || u === 'cpu%' ? `${r2(v)}%` : u === 'MB' ? `${Math.round(v)} MB` : `${Math.round(v)}`;
};
const BASIS_WORDS: Record<Basis, string> = {
  week: 'the same hour on the same weekday in past weeks', day: 'the same hour on past days', recent: 'the last day (not enough history for this hour yet)', none: 'a fixed bar (no history of waits)',
};
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** What to call the thing in a sentence. */
const subject = (a: Pick<AnomalyRow, 'target' | 'name' | 'system'>) =>
  a.target === 'service' ? a.name : a.target === 'query' ? `A ${a.system === 'mongodb' ? 'MongoDB' : 'database'} query` : a.target === 'pool' ? `The ${a.name}` : a.target === 'job' ? `The ${a.name} job` : a.name;

export interface AnomalyView {
  id: number; signal: Signal; label: string; unit: string; target: Target; service: string; name: string; system: string | null; direction: 'up' | 'down';
  state: 'open' | 'closed'; started: number; opened: number; ended: number | null; value: number; peak: number; expected: number; low: number; high: number;
  ratio: number | null; basis: Basis; basisText: string; samples: number; calls: number; version: string | null; detail: Record<string, unknown>;
  /** For Advanced: what is off, by how much, against what. */
  title: string; summary: string;
  /** For Simple mode: one plain sentence, and what to do. */
  plain: string; action: string;
  /** The page of the thing that is unusual. */
  link: string;
}

export function view(a: AnomalyRow): AnomalyView {
  const detail = (() => { try { return a.detail ? JSON.parse(a.detail) : {}; } catch { return {}; } })();
  const ratio = a.expected > 0 ? r2(a.value / a.expected) : null;
  const x = ratio != null && ratio >= 1.5 ? ` (${ratio >= 10 ? Math.round(ratio) : ratio}×)` : '';
  const at = new Date(a.started);
  const when = a.basis === 'week' ? ` for a ${WEEKDAYS[at.getUTCDay()]} at this hour` : a.basis === 'day' ? ' for this time of day' : '';
  const s = subject(a);
  let title = ''; let plain = ''; let action = '';
  switch (a.signal) {
    case 'latency':
      title = `${a.name} is slower than usual`;
      plain = `${s} is much slower than usual${when}: ${fmtMs(a.value)} for the slowest requests, normally about ${fmtMs(a.expected)}.`;
      action = detail.load === 'high' ? 'Traffic is unusually high too: check whether the app needs more capacity.' : 'Open it to see which step got slower.';
      break;
    case 'errors':
      title = `${a.name} is failing more than usual`;
      plain = `${s} is failing far more than usual${when}: ${r2(a.value)}% of ${a.target === 'job' ? 'runs' : 'requests'}, normally about ${r2(a.expected)}%.`;
      action = 'Open it to see the errors behind the failures.';
      break;
    case 'traffic':
      title = a.direction === 'up' ? `${a.name} gets much more traffic than usual` : `${a.name} gets much less traffic than usual`;
      plain = a.direction === 'up'
        ? `${s} is getting far more ${a.target === 'job' ? 'runs' : 'requests'} than usual${when}: ${Math.round(a.value)} in 15 minutes, normally about ${Math.round(a.expected)}.`
        : `${s} has gone unusually quiet${when}: ${Math.round(a.value)} ${a.target === 'job' ? 'runs' : 'requests'} in 15 minutes, normally about ${Math.round(a.expected)}.`;
      action = a.direction === 'up' ? 'Check whether it is a campaign, a bot or a client stuck in a loop.' : 'Check whether something in front of it (a client, a link, DNS) stopped sending traffic.';
      break;
    case 'rate_limited':
      title = `${a.name} rate-limits more callers than usual`;
      plain = `${s} is turning away far more callers than usual with "too many requests" (429): ${r2(a.value)}% of requests, normally about ${r2(a.expected)}%.`;
      action = 'Open it to see who is being limited: a few heavy callers, or many light ones.';
      break;
    case 'query_latency':
      title = 'A query got slower';
      plain = `A database query got much slower than usual: ${fmtMs(a.value)} at its slowest, normally about ${fmtMs(a.expected)}.`;
      action = 'Open it to see the query and which requests run it.';
      break;
    case 'cpu':
      title = `${a.service} uses more CPU than usual`;
      plain = `${a.service} is using far more CPU than usual${when}: ${r2(a.value)}% on average, normally about ${r2(a.expected)}%.`;
      action = 'See what it is busy with in the profiler, and which requests got busier.';
      break;
    case 'event_loop':
      title = `${a.service}'s event loop is slow to respond`;
      plain = `${a.service} is slow to pick up work${when}: its event loop is delayed ${fmtMs(a.value)}, normally about ${fmtMs(a.expected)}.`;
      action = 'Something blocks it: CPU-heavy or synchronous code. The profiler shows where the time goes.';
      break;
    case 'memory':
      title = `${a.service} uses more memory than usual`;
      plain = `${a.service} is using much more memory than usual: ${Math.round(a.value)} MB, normally about ${Math.round(a.expected)} MB.`;
      action = 'A leak, or a much bigger workload: compare with the last release in the profiler.';
      break;
    default:
      title = `${a.name}: ${meta(a.signal).label} is unusual`;
      plain = `${s}: ${meta(a.signal).label} is unusual.`;
      action = 'Open it to see more.';
      break;
    case 'pool_wait':
      title = `Calls are waiting for a free database connection`;
      plain = `Requests in ${a.service} are waiting for a free database connection: up to ${fmtMs(a.value)}${a.expected ? `, normally about ${fmtMs(a.expected)}` : ''}.`;
      action = 'The connection pool is too small for the load, or queries hold connections too long.';
      break;
  }
  const summary = `${meta(a.signal).label} ${fmtV(a.signal, a.value)}${x}, normal ${fmtV(a.signal, a.low)}–${fmtV(a.signal, a.high)}`;
  return {
    id: a.id, signal: a.signal, label: meta(a.signal).label, unit: meta(a.signal).unit, target: a.target, service: a.service, name: a.name, system: a.system,
    direction: a.direction, state: a.state === 'open' ? 'open' : 'closed', started: a.started, opened: a.opened ?? a.started, ended: a.ended,
    value: a.value, peak: a.peak, expected: a.expected, low: a.low, high: a.high, ratio, basis: a.basis, basisText: BASIS_WORDS[a.basis], samples: a.samples,
    calls: a.calls, version: a.version, detail, title, summary, plain, action,
    link: a.target === 'query' ? `/queries/${queryId(a.service, a.system, a.name)}` : a.target === 'pool' ? '/queries'
      : a.target === 'service' ? `/profiler?service=${encodeURIComponent(a.service)}`
      : `/operations/${a.target}/${encodeURIComponent(a.service)}/${encodeURIComponent(a.name)}`,
  };
}

/** Open anomalies, and closed ones that overlap the window, newest first. */
export function anomalies(db: Db, w: { from: number; to: number; service?: string | null }, f: { state?: string; target?: string; service?: string; name?: string } = {}): AnomalyView[] {
  const cond = ["state != 'pending'"];
  const args: Array<string | number> = [];
  if (f.state === 'open') cond.push("state = 'open'");
  else { cond.push("(state = 'open' OR (ended >= ? AND started <= ?))"); args.push(w.from, w.to); }
  const service = f.service || w.service;
  if (service) { cond.push('service = ?'); args.push(service); }
  if (f.target) { cond.push('target = ?'); args.push(f.target); }
  if (f.name) { cond.push('name = ?'); args.push(f.name); }
  return db.all<AnomalyRow>(`SELECT * FROM anomalies WHERE ${cond.join(' AND ')} ORDER BY state = 'open' DESC, COALESCE(opened, started) DESC LIMIT 200`, ...args).map(view);
}

export const openCount = (db: Db): number => db.get<{ n: number }>("SELECT COUNT(*) n FROM anomalies WHERE state = 'open'")!.n;
