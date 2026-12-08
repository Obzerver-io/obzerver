// Investigation, the third part of anomaly detection: from "what is unusual" (anomalies.ts) and "what happened
// together" (correlate.ts) to evidence for why.
//   • What stands out: which values the failing (or slow, or limited) calls share that normal calls of the same
//     routes don't: a release, an instance, an environment, a tenant, a user, a route.
//   • Did a release fix this: an error group judged on a later release's own requests on the routes it failed on.
//   • The evidence bundle for an anomaly group: what stands out, which steps of each route got slower per request,
//     releases and new errors around it, sample traces; numbered facts the AI investigation cites.
import type { Db, Param } from './db.js';
import { changes as dbChanges, serverName } from './dbservers.js';
import { type AnomalyRow, type AnomalyView } from './anomalies.js';
import { groupsOf as groupsOfRows, withGroup, type AnomalyGroup } from './correlate.js';

const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const pct = (v: number) => `${Math.round(v * 100)}%`;
const fmtMs = (v: number) => (v >= 1000 ? `${r2(v / 1000)} s` : `${v >= 10 ? Math.round(v) : r1(v)} ms`);

// ---------------------------------------------------------------- what stands out

export type Dimension = 'version' | 'instance' | 'env' | 'tenant' | 'user' | 'route';
export const DIMENSIONS: Record<Dimension, { label: string; sql: string }> = {
  version: { label: 'Release', sql: 'version' },
  instance: { label: 'Instance', sql: 'instance' },
  env: { label: 'Environment', sql: 'env' },
  // An explicit tenant, or the domain of an email-like user id.
  tenant: { label: 'Tenant', sql: "COALESCE(tenant_id, CASE WHEN instr(user_id, '@') > 0 THEN lower(substr(user_id, instr(user_id, '@') + 1)) END)" },
  user: { label: 'User', sql: 'user_id' },
  route: { label: 'Route', sql: 'name' },
};

export interface Finding {
  dimension: Dimension; label: string; value: string;
  /** How many of the unusual calls have this value, and how many of the normal ones. */
  issue: { n: number; of: number }; comparison: { n: number; of: number };
  /** strong: (almost) only the unusual calls have it; notable: far more of them do. */
  strength: 'strong' | 'notable';
}
export interface Checked { dimension: Dimension; label: string; note: string }
export interface StandsOut {
  issueLabel: string; comparisonLabel: string; issueCount: number; comparisonCount: number;
  findings: Finding[]; checked: Checked[];
  /** One sentence for Simple mode when a value clearly stands out, with what to do. */
  plain: string | null;
}

interface Sets { issue: { where: string; args: Param[] }; comparison: { where: string; args: Param[] }; issueLabel: string; comparisonLabel: string; dims: Dimension[] }

/** Compares two sets of traces value by value, per dimension, the way Logfire's "What stands out" does. */
export function compareSets(db: Db, s: Sets): StandsOut {
  const count = (where: string, args: Param[]) => db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces WHERE ${where}`, ...args)!.n;
  const ni = count(s.issue.where, s.issue.args);
  const nc = count(s.comparison.where, s.comparison.args);
  const out: StandsOut = { issueLabel: s.issueLabel, comparisonLabel: s.comparisonLabel, issueCount: ni, comparisonCount: nc, findings: [], checked: [], plain: null };
  if (!ni) return out;
  for (const dim of s.dims) {
    const d = DIMENSIONS[dim];
    const vals = (where: string, args: Param[]) => new Map(db.all<{ v: string | null; n: number }>(`SELECT ${d.sql} v, COUNT(*) n FROM traces WHERE ${where} GROUP BY v`, ...args).map((r) => [r.v, r.n]));
    const iv = vals(s.issue.where, s.issue.args);
    const cv = nc ? vals(s.comparison.where, s.comparison.args) : new Map<string | null, number>();
    const setI = [...iv].filter(([v]) => v != null) as [string, number][];
    if (!setI.length) { out.checked.push({ dimension: dim, label: d.label, note: dim === 'user' ? 'no user on these calls (setUser / getUserId)' : dim === 'tenant' ? 'no tenant on these calls' : 'not reported' }); continue; }
    const all = new Set([...setI.map(([v]) => v), ...[...cv.keys()].filter((v): v is string => v != null)]);
    if (all.size === 1) { out.checked.push({ dimension: dim, label: d.label, note: `every call has the same: ${setI[0][0]}` }); continue; }
    if (!nc) { out.checked.push({ dimension: dim, label: d.label, note: 'no normal calls to compare with' }); continue; }
    let best: Finding | null = null;
    let bestLift = -1;
    for (const [v, ci] of setI) {
      const si = ci / ni;
      const cc = cv.get(v) || 0;
      const sc = cc / nc;
      const lift = si - sc;
      const strong = ci >= 5 && si >= 0.9 && sc <= 0.35 && lift >= 0.55;
      const notable = ci >= 3 && si >= 0.5 && lift >= 0.3;
      if ((strong || notable) && lift > bestLift) {
        best = { dimension: dim, label: d.label, value: v, issue: { n: ci, of: ni }, comparison: { n: cc, of: nc }, strength: strong ? 'strong' : 'notable' };
        bestLift = lift;
      }
    }
    if (best) out.findings.push(best);
    else {
      const top = setI.sort((a, b) => b[1] - a[1])[0];
      out.checked.push({ dimension: dim, label: d.label, note: `spread like the normal calls (top: ${top[0]}, ${pct(top[1] / ni)} vs ${pct((cv.get(top[0]) || 0) / nc)})` });
    }
  }
  out.findings.sort((a, b) => Number(b.strength === 'strong') - Number(a.strength === 'strong') || (b.issue.n / b.issue.of - b.comparison.n / b.comparison.of) - (a.issue.n / a.issue.of - a.comparison.n / a.comparison.of));
  const f = out.findings.find((x) => x.strength === 'strong');
  if (f) out.plain = plainFinding(f);
  return out;
}

/** "It only happens on version 1.5.0. Roll back or fix that release." */
export function plainFinding(f: Finding): string {
  switch (f.dimension) {
    case 'version': return `It only happens on version ${f.value}: roll back or fix that release.`;
    case 'instance': return `It only happens on one server, ${f.value}: try restarting or replacing it.`;
    case 'env': return `It only happens in ${f.value}.`;
    case 'tenant': return `It only happens for ${f.value}: check their data, plan or settings.`;
    case 'user': return `It only happens for one user, ${f.value}: check their account or what they are sending.`;
    case 'route': return `It only happens on ${f.value}.`;
  }
}

const inWindow = (from: number, to: number) => ({ sql: 'ts >= ? AND ts <= ?', args: [from, to] });

/** What stands out for an error group: its failing calls against the completed calls of the same routes. */
export function errorStandsOut(db: Db, w: { from: number; to: number }, fp: string): StandsOut | null {
  const g = db.get<{ service: string }>('SELECT service FROM error_groups WHERE fingerprint = ?', fp);
  if (!g) return null;
  const t = inWindow(w.from, w.to);
  const routes = db.all<{ name: string }>(`SELECT DISTINCT name FROM traces WHERE fingerprint = ? AND ${t.sql}`, fp, ...t.args).map((r) => r.name);
  if (!routes.length) return { issueLabel: 'failing calls', comparisonLabel: 'completed calls of the same routes', issueCount: 0, comparisonCount: 0, findings: [], checked: [], plain: null };
  const inRoutes = `name IN (${routes.map(() => '?').join(', ')})`;
  return compareSets(db, {
    issue: { where: `fingerprint = ? AND ${t.sql}`, args: [fp, ...t.args] },
    comparison: { where: `service = ? AND ${inRoutes} AND failed = 0 AND ${t.sql}`, args: [g.service, ...routes, ...t.args] },
    issueLabel: 'failing calls', comparisonLabel: `completed calls of ${routes.length === 1 ? routes[0] : `the same ${routes.length} routes`}`,
    dims: routes.length > 1 ? ['version', 'instance', 'env', 'tenant', 'user', 'route'] : ['version', 'instance', 'env', 'tenant', 'user'],
  });
}

/** What stands out for an anomaly of a route or job: its unusual calls against its normal ones (or, for a traffic jump, the time before). */
export function anomalyStandsOut(db: Db, a: AnomalyRow, now = Date.now()): StandsOut | null {
  if (a.target !== 'http' && a.target !== 'job') return null;
  const to = a.ended ?? now;
  const from = a.started;
  const base = 'service = ? AND name = ? AND ts >= ? AND ts <= ?';
  const args = [a.service, a.name, from, to];
  const dims: Dimension[] = ['version', 'instance', 'env', 'tenant', 'user'];
  switch (a.signal) {
    case 'latency':
      return compareSets(db, { issue: { where: `${base} AND duration > ?`, args: [...args, a.high] }, comparison: { where: `${base} AND duration <= ?`, args: [...args, a.high] },
        issueLabel: `calls slower than ${fmtMs(a.high)}`, comparisonLabel: 'the rest of its calls', dims });
    case 'errors':
      return compareSets(db, { issue: { where: `${base} AND failed = 1`, args }, comparison: { where: `${base} AND failed = 0`, args }, issueLabel: 'failed calls', comparisonLabel: 'completed calls', dims });
    case 'rate_limited':
      return compareSets(db, { issue: { where: `${base} AND status = 429`, args }, comparison: { where: `${base} AND (status IS NULL OR status != 429)`, args }, issueLabel: 'rate-limited calls', comparisonLabel: 'the rest of its calls', dims });
    case 'traffic': {
      if (a.direction !== 'up') return null;
      const len = Math.max(15 * 60000, to - from);
      return compareSets(db, { issue: { where: base, args }, comparison: { where: base, args: [a.service, a.name, from - len, from] },
        issueLabel: 'calls since it started', comparisonLabel: 'its calls just before', dims: ['user', 'tenant', 'version', 'instance', 'env'] });
    }
    default: return null;
  }
}

// ---------------------------------------------------------------- did a release fix this?

export type FixState = 'fixed' | 'better' | 'not_fixed' | 'too_early' | 'not_enough_data';
export interface ReleaseFix {
  version: string; firstSeen: number; verdict: FixState; reason: string;
  before: { requests: number; occurrences: number; rate: number }; after: { requests: number; occurrences: number; rate: number };
  /** For too_early: about how many more requests would tell. */
  needMore: number | null;
}

/**
 * Did `version` fix error group `fp`? Judged on the release's own requests on the routes the error failed on,
 * against how often it failed there before (the week before the release, at most). With no occurrence where
 * about 3 or more were expected, it's fixed (fewer than a 5% chance of seeing none by luck); far fewer than
 * expected is better; otherwise still happening. Too few requests yet says how many more would tell.
 */
export function releaseFix(db: Db, fp: string, version: string): ReleaseFix | null {
  const g = db.get<{ service: string; first_seen: number }>('SELECT service, first_seen FROM error_groups WHERE fingerprint = ?', fp);
  if (!g) return null;
  const first = db.get<{ t: number | null }>('SELECT MIN(ts) t FROM traces WHERE service = ? AND version = ?', g.service, version)!.t;
  if (first == null) return null;
  const routes = db.all<{ operation: string }>('SELECT DISTINCT operation FROM errors WHERE fingerprint = ? AND operation IS NOT NULL AND ts >= ?', fp, first - 7 * 86400e3).map((r) => r.operation);
  const empty = { requests: 0, occurrences: 0, rate: 0 };
  if (!routes.length) return { version, firstSeen: first, verdict: 'not_enough_data', reason: 'The error has no route or job to judge it on.', before: empty, after: empty, needMore: null };
  const inRoutes = `name IN (${routes.map(() => '?').join(', ')})`;
  const from = Math.max(g.first_seen, first - 7 * 86400e3);
  const reqB = db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces WHERE service = ? AND ${inRoutes} AND (version IS NULL OR version != ?) AND ts >= ? AND ts < ?`, g.service, ...routes, version, from, first)!.n;
  const occB = db.get<{ n: number }>('SELECT COUNT(DISTINCT COALESCE(trace_id, id)) n FROM errors WHERE fingerprint = ? AND (version IS NULL OR version != ?) AND ts >= ? AND ts < ?', fp, version, from, first)!.n;
  const reqA = db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces WHERE service = ? AND ${inRoutes} AND version = ?`, g.service, ...routes, version)!.n;
  const occA = db.get<{ n: number }>('SELECT COUNT(DISTINCT COALESCE(trace_id, id)) n FROM errors WHERE fingerprint = ? AND version = ?', fp, version)!.n;
  const rateB = reqB ? Math.min(1, occB / reqB) : 0;
  const rateA = reqA ? Math.min(1, occA / reqA) : 0;
  const before = { requests: reqB, occurrences: occB, rate: r2(rateB * 100) };
  const after = { requests: reqA, occurrences: occA, rate: r2(rateA * 100) };
  const res = (verdict: FixState, reason: string, needMore: number | null = null): ReleaseFix => ({ version, firstSeen: first, verdict, reason, before, after, needMore });
  const where = routes.length === 1 ? routes[0] : `its ${routes.length} routes`;
  if (!occB || !reqB) return res('not_enough_data', `It hadn't happened on ${where} before ${version}, so there's nothing to compare with.`);
  const expected = rateB * reqA;
  if (occA === 0) {
    if (expected >= 3) return res('fixed', `Not once in ${reqA.toLocaleString('en-US')} requests to ${where} on ${version}; about ${Math.round(expected)} were expected at the old rate (${before.rate}%).`);
    const need = Math.max(1, Math.ceil(3 / rateB) - reqA);
    return res('too_early', `No occurrence yet, but only ${reqA.toLocaleString('en-US')} requests to ${where} on ${version}: about ${need.toLocaleString('en-US')} more would tell.`, need);
  }
  if (expected >= 3 && occA <= expected * 0.25) return res('better', `Much rarer on ${version}: ${after.rate}% of requests to ${where}, was ${before.rate}%.`);
  if (expected < 3 && occA <= 1) {
    const need = Math.max(1, Math.ceil(3 / rateB) - reqA);
    return res('too_early', `${occA} occurrence in ${reqA.toLocaleString('en-US')} requests on ${version}: about ${need.toLocaleString('en-US')} more would tell.`, need);
  }
  return res('not_fixed', `Still happening on ${version}: ${occA.toLocaleString('en-US')} times in ${reqA.toLocaleString('en-US')} requests to ${where} (${after.rate}%, was ${before.rate}%).`);
}

/** The releases of the error's app that came after it started, newest first, each judged. */
export function releaseFixes(db: Db, fp: string, limit = 4): ReleaseFix[] {
  const g = db.get<{ service: string; first_seen: number; first_version: string | null }>('SELECT service, first_seen, first_version FROM error_groups WHERE fingerprint = ?', fp);
  if (!g) return [];
  const versions = db.all<{ version: string; first: number }>('SELECT version, MIN(ts) first FROM traces WHERE service = ? AND version IS NOT NULL GROUP BY version HAVING MIN(ts) > ? ORDER BY first DESC LIMIT ?', g.service, g.first_seen, limit);
  return versions.filter((v) => v.version !== g.first_version).map((v) => releaseFix(db, fp, v.version)).filter((x): x is ReleaseFix => !!x);
}

/** The newest judged release, for a badge in lists: "Fixed in 1.5.1", "Still happening in 1.5.1". */
export function latestFix(db: Db, fp: string): ReleaseFix | null {
  return releaseFixes(db, fp, 1)[0] ?? null;
}

/** The newest judged release of every error group seen in the window, for the Errors list: fingerprint → result. */
export function latestFixes(db: Db, w: { from: number; to: number }): Record<string, Pick<ReleaseFix, 'version' | 'verdict' | 'reason'>> {
  const out: Record<string, Pick<ReleaseFix, 'version' | 'verdict' | 'reason'>> = {};
  for (const { fingerprint } of db.all<{ fingerprint: string }>('SELECT DISTINCT fingerprint FROM errors WHERE ts >= ? AND ts <= ? LIMIT 200', w.from, w.to)) {
    const f = latestFix(db, fingerprint);
    if (f && f.verdict !== 'not_enough_data') out[fingerprint] = { version: f.version, verdict: f.verdict, reason: f.reason };
  }
  return out;
}

/** What stands out for one anomaly (a route or job), by id. */
export function anomalyStandsOutById(db: Db, id: number, now = Date.now()): StandsOut | null {
  const a = db.get<AnomalyRow>('SELECT * FROM anomalies WHERE id = ?', id);
  return a ? anomalyStandsOut(db, a, now) : null;
}

// ---------------------------------------------------------------- the evidence bundle

export interface Fact { id: string; kind: 'stands_out' | 'step' | 'release' | 'new_error' | 'sample' | 'link' | 'database' | 'dependency' | 'load' | 'suspect' | 'runtime'; text: string; link?: string }
export interface StepChange { name: string; kind: string; before: { msPerCall: number; perRequest: number }; during: { msPerCall: number; perRequest: number }; addedMs: number }
export interface Evidence {
  group: AnomalyGroup; window: { from: number; to: number; before: { from: number; to: number } };
  /** `facts`: the ids of the facts each one is (E2…), so what is shown can be matched with what the assistant cites. */
  standsOut: Array<{ anomaly: number; title: string; result: StandsOut; facts: string[] }>;
  steps: Array<{ anomaly: number; route: string; service: string; requests: { before: number; during: number }; changes: Array<StepChange & { fact?: string }> }>;
  releases: Array<{ service: string; version: string; first: number }>;
  newErrors: Array<{ fingerprint: string; class: string; message: string; service: string; operation: string | null; firstSeen: number; count: number }>;
  samples: Array<{ anomaly: number; executionId: number; traceId: string; duration: number; failed: boolean; ts: number }>;
  /** Numbered, deterministic statements: what the AI investigation may cite, and what the page shows without AI. */
  facts: Fact[];
}

/**
 * Per request, how much time each step (span name) took before the anomaly started and during it, for one route:
 * "SELECT order_items: 1 call, 2 ms → 18 calls, 41 ms"; "connection wait: 0 → 180 ms".
 */
function stepChanges(db: Db, service: string, route: string, before: { from: number; to: number }, during: { from: number; to: number }) {
  const per = (from: number, to: number) => {
    const n = db.get<{ n: number }>('SELECT COUNT(*) n FROM traces WHERE service = ? AND name = ? AND sampled = 1 AND ts >= ? AND ts <= ?', service, route, from, to)!.n;
    const rows = db.all<{ name: string; kind: string; calls: number; self: number }>(
      `SELECT s.name, s.kind, SUM(MAX(s."count", 1)) calls, SUM(s.self) self FROM spans s JOIN traces t ON t.id = s.trace_row
       WHERE t.service = ? AND t.name = ? AND t.sampled = 1 AND t.ts >= ? AND t.ts <= ? AND s.kind NOT IN ('request', 'job') GROUP BY s.name, s.kind`, service, route, from, to);
    return { n, by: new Map(rows.map((r) => [`${r.kind}\u001f${r.name}`, r])) };
  };
  const b = per(before.from, before.to);
  const d = per(during.from, during.to);
  if (!d.n) return { requests: { before: b.n, during: d.n }, changes: [] as StepChange[] };
  const changes: StepChange[] = [];
  for (const [k, cur] of d.by) {
    const old = b.by.get(k);
    const msB = b.n && old ? old.self / b.n : 0;
    const msD = cur.self / d.n;
    const added = msD - msB;
    if (added < 1 || (msB > 0 && msD < msB * 1.3)) continue;
    changes.push({ name: cur.name, kind: cur.kind, addedMs: r1(added),
      before: { msPerCall: old ? r1(old.self / Math.max(1, old.calls)) : 0, perRequest: b.n && old ? r1(old.calls / b.n) : 0 },
      during: { msPerCall: r1(cur.self / Math.max(1, cur.calls)), perRequest: r1(cur.calls / d.n) } });
  }
  changes.sort((x, y) => y.addedMs - x.addedMs);
  return { requests: { before: b.n, during: d.n }, changes: changes.slice(0, 6) };
}

export function evidence(db: Db, groupId: number, now = Date.now()): Evidence | null {
  const rows = db.all<AnomalyRow>("SELECT * FROM anomalies WHERE COALESCE(group_id, id) = ? AND state != 'pending'", groupId);
  if (!rows.length) return null;
  const group = anomalyGroupsOf(rows);
  const from = Math.min(...rows.map((r) => r.started));
  const to = rows.some((r) => r.state === 'open') ? now : Math.max(...rows.map((r) => r.ended ?? now));
  const len = Math.min(Math.max(15 * 60000, to - from), 3600e3);
  const before = { from: from - len, to: from };
  const services = [...new Set(rows.map((r) => r.service))];
  const facts: Fact[] = [];
  const fact = (kind: Fact['kind'], text: string, link?: string) => { const id = `E${facts.length + 1}`; facts.push({ id, kind, text, ...(link ? { link } : {}) }); return id; };
  const byId = new Map(group.members.map((m) => [m.id, m]));

  for (const m of group.members) for (const l of m.links) if (l.kind !== 'app' && byId.has(l.id)) fact('link', l.why);

  const standsOut: Evidence['standsOut'] = [];
  for (const r of rows) {
    const res = anomalyStandsOut(db, r, now);
    if (!res || !res.findings.length) continue;
    const ids: string[] = [];
    standsOut.push({ anomaly: r.id, title: byId.get(r.id)!.title, result: res, facts: ids });
    for (const f of res.findings) ids.push(fact('stands_out', `${r.name}: ${f.label.toLowerCase()} ${f.value} in ${f.issue.n} of ${f.issue.of} ${res.issueLabel} (${pct(f.issue.n / f.issue.of)}), vs ${f.comparison.n} of ${f.comparison.of} ${res.comparisonLabel} (${pct(f.comparison.of ? f.comparison.n / f.comparison.of : 0)})`));
  }

  const steps: Evidence['steps'] = [];
  for (const r of rows.filter((x) => x.target === 'http' || x.target === 'job')) {
    if (steps.some((s) => s.route === r.name && s.service === r.service)) continue;
    const sc = stepChanges(db, r.service, r.name, before, { from, to });
    if (!sc.changes.length) continue;
    const changes: Array<StepChange & { fact?: string }> = sc.changes.map((c) => ({ ...c }));
    steps.push({ anomaly: r.id, route: r.name, service: r.service, requests: sc.requests, changes });
    for (const c of changes.slice(0, 3)) {
      const calls = c.before.perRequest !== c.during.perRequest && c.during.perRequest > 1 ? `, ${c.before.perRequest} → ${c.during.perRequest} calls per request` : '';
      c.fact = fact('step', `${r.name}: "${c.name}" (${c.kind}) takes ${fmtMs(c.during.msPerCall * c.during.perRequest)} per request, was ${fmtMs(c.before.msPerCall * c.before.perRequest)}${calls} (from ${sc.requests.during} sampled requests during, ${sc.requests.before} before)`,
        `/operations/${r.target}/${encodeURIComponent(r.service)}/${encodeURIComponent(r.name)}`);
    }
  }

  const releases = db.all<{ service: string; version: string; first: number }>(
    `SELECT service, version, MIN(ts) first FROM traces WHERE service IN (${services.map(() => '?').join(', ')}) AND version IS NOT NULL GROUP BY service, version HAVING MIN(ts) >= ? AND MIN(ts) <= ? ORDER BY first`,
    ...services, from - 2 * 3600e3, to);
  // A database upgraded (or downgraded) around it, as its apps reported.
  for (const c of dbChanges(db, { from: from - 2 * 3600e3, to, services })) {
    const m = Math.round(Math.abs(from - c.ts) / 60000);
    fact('release', `${serverName(c)} went from ${c.from} to ${c.to} (${c.direction}) ${m} min ${c.ts <= from ? 'before this began' : 'after this began'}, as ${c.services.join(', ')} reported`, '/queries');
  }
  for (const v of releases) {
    const m = Math.round(Math.abs(from - v.first) / 60000);
    fact('release', `${v.service} ${v.version} started serving ${m} min ${v.first <= from ? 'before this began' : 'after this began'}`, '/releases');
  }

  const newErrors = db.all<{ fingerprint: string; class: string; message: string; service: string; operation: string | null; first_seen: number; count: number }>(
    `SELECT fingerprint, class, message, service, operation, first_seen, count FROM error_groups WHERE service IN (${services.map(() => '?').join(', ')}) AND first_seen >= ? AND first_seen <= ? ORDER BY first_seen LIMIT 5`,
    ...services, from - 15 * 60000, to).map((e) => ({ fingerprint: e.fingerprint, class: e.class, message: e.message, service: e.service, operation: e.operation, firstSeen: e.first_seen, count: e.count }));
  for (const e of newErrors) fact('new_error', `New error in ${e.service}${e.operation ? ` at ${e.operation}` : ''}: ${e.class}: ${String(e.message).slice(0, 140)} (${e.count}×)`, `/errors/${e.fingerprint}`);

  const samples: Evidence['samples'] = [];
  for (const r of rows.filter((x) => x.target === 'http' || x.target === 'job').slice(0, 4)) {
    const order = r.signal === 'errors' ? 'failed DESC, ts DESC' : 'duration DESC';
    for (const t of db.all<{ id: number; trace_id: string; duration: number; failed: number; ts: number }>(
      `SELECT id, trace_id, duration, failed, ts FROM traces WHERE service = ? AND name = ? AND ts >= ? AND ts <= ? AND sampled = 1 ORDER BY ${order} LIMIT 2`, r.service, r.name, from, to)) {
      samples.push({ anomaly: r.id, executionId: t.id, traceId: t.trace_id, duration: t.duration, failed: !!t.failed, ts: t.ts });
      fact('sample', `A ${t.failed ? 'failed' : 'slow'} ${r.name} request during it: ${fmtMs(t.duration)}`, `/executions/${t.id}`);
    }
  }
  return { group, window: { from, to, before }, standsOut, steps, releases, newErrors, samples, facts };
}

function anomalyGroupsOf(rows: AnomalyRow[]): AnomalyGroup {
  // Reuse the group view (order, lag, sentence) on exactly these rows.
  const views = rows.map(withGroup) as Array<AnomalyView & { groupId: number | null; links: ReturnType<typeof withGroup>['links'] }>;
  return groupsOfRows(views)[0];
}

