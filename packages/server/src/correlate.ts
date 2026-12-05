// Anomalies that happen together: when an anomaly opens, it is linked to the anomalies around it in time when
// something ties them (the same app, a route that runs a query that regressed, a route that waited on a pool
// that is saturated, an app that calls another), and linked anomalies share a group. Still detection: a group
// says what became unusual together and in what order, not why. Why is the investigation's job (0.21.2).
import type { Db } from './db.js';
import { view, type AnomalyRow, type AnomalyView, type Signal } from './anomalies.js';

export interface Link { id: number; kind: 'query' | 'pool' | 'calls' | 'app'; why: string }

/**
 * How far apart two anomalies may start and still be linked. Starting together is what counts, not overlapping:
 * an anomaly open for hours (a release's regression) must not absorb every incident that starts while it lasts.
 */
export const SLACK_MS = 10 * 60000;

const isOp = (a: Pick<AnomalyRow, 'target'>) => a.target === 'http' || a.target === 'job';

/** Two anomalies that started together (within SLACK_MS). */
export const together = (a: Pick<AnomalyRow, 'started'>, b: Pick<AnomalyRow, 'started'>): boolean => Math.abs(a.started - b.started) <= SLACK_MS;

/**
 * What ties two anomalies of the same app: a route and a query it runs, or a pool it waited on (with the count as
 * evidence); two anomalies of one route; or the app's process (CPU, event loop, memory) and anything else in it.
 * Two different routes, or a route and a pool or query it never touched, aren't linked just for being in one app.
 */
function sameApp(db: Db, a: AnomalyRow, b: AnomalyRow, from: number, to: number): Link | null {
  if (a.target === b.target && a.name === b.name) return { id: b.id, kind: 'app', why: `the same ${isOp(a) ? 'route' : 'thing'}, at the same time` };
  const [op, dep] = isOp(a) && (b.target === 'query' || b.target === 'pool') ? [a, b] : isOp(b) && (a.target === 'query' || a.target === 'pool') ? [b, a] : [null, null];
  if (op && dep) {
    const n = dep.target === 'query'
      ? db.get<{ n: number }>(`SELECT COALESCE(SUM(MAX("count", 1)), 0) n FROM spans WHERE kind = 'db' AND service = ? AND operation = ? AND SUBSTR(COALESCE(statement, name), 1, 500) = ? AND ts >= ? AND ts <= ?`,
        op.service, op.name, dep.name, from, to)!.n
      : db.get<{ n: number }>("SELECT COUNT(*) n FROM spans WHERE kind = 'pool' AND service = ? AND operation = ? AND name = ? AND ts >= ? AND ts <= ?", op.service, op.name, dep.name, from, to)!.n;
    if (n > 0) {
      return { id: b.id, kind: dep.target === 'query' ? 'query' : 'pool',
        why: dep.target === 'query' ? `${op.name} runs this query (${n.toLocaleString('en-US')}× in the window)` : `${op.name} waited for a connection ${n.toLocaleString('en-US')}× in the window` };
    }
  }
  if (a.target === 'service' || b.target === 'service') return { id: b.id, kind: 'app', why: 'the same app\'s process, at the same time' };
  return null;
}

/** Signals that can travel along a call: a slow or busy callee slows its callers, failures cause failures. */
const COMPATIBLE: Record<string, Set<string>> = {
  latency: new Set(['latency', 'cpu', 'event_loop', 'memory', 'pool_wait', 'query_latency']),
  errors: new Set(['errors']),
  traffic: new Set(['traffic']),
  rate_limited: new Set(['traffic']),
};
const compatible = (caller: AnomalyRow, callee: AnomalyRow) => !!COMPATIBLE[caller.signal]?.has(callee.signal) && (caller.signal !== 'traffic' || caller.direction === callee.direction);

/**
 * Calls from a route or job of one app to another app (or one of its routes), in the window. The caller must be
 * a route or job: an app's pool or CPU doesn't call anything, and "this app calls that one" alone is too loose.
 */
function calls(db: Db, caller: AnomalyRow, callee: AnomalyRow, from: number, to: number): number {
  if (!isOp(caller)) return 0;
  const cond = ['t.service = ?', 's.service = ?', 't.ts >= ?', 't.ts <= ?'];
  const args: Array<string | number> = [callee.service, caller.service, from, to];
  if (isOp(callee)) { cond.push('t.name = ?'); args.push(callee.name); }
  if (isOp(caller)) { cond.push('s.operation = ?'); args.push(caller.name); }
  return db.get<{ n: number }>(`SELECT COUNT(*) n FROM traces t JOIN spans s ON s.span_id = t.parent_span_id WHERE t.parent_span_id IS NOT NULL AND ${cond.join(' AND ')}`, ...args)!.n;
}

const what = (a: AnomalyRow) => (isOp(a) ? `${a.service}'s ${a.name}` : a.service);

/** Links from a newly opened anomaly to those around it. Different apps are linked only when one calls the other. */
export function linksFor(db: Db, a: AnomalyRow, others: AnomalyRow[], at: number): Link[] {
  const out: Link[] = [];
  for (const b of others) {
    if (b.id === a.id || !together(a, b)) continue;
    const from = Math.min(a.started, b.started) - 5 * 60000;
    if (a.service === b.service) { const l = sameApp(db, a, b, from, at); if (l) out.push(l); continue; }
    const ab = compatible(a, b) ? calls(db, a, b, from, at) : 0;
    if (ab > 0) { out.push({ id: b.id, kind: 'calls', why: `${what(a)} calls ${what(b)} (${ab.toLocaleString('en-US')}× in the window)` }); continue; }
    const ba = compatible(b, a) ? calls(db, b, a, from, at) : 0;
    if (ba > 0) out.push({ id: b.id, kind: 'calls', why: `${what(b)} calls ${what(a)} (${ba.toLocaleString('en-US')}× in the window)` });
  }
  return out;
}

/** The candidates an opening anomaly can join: open ones, and those closed in the last half hour. */
export const candidates = (db: Db, now: number): AnomalyRow[] =>
  db.all<AnomalyRow>("SELECT * FROM anomalies WHERE state = 'open' OR (state = 'closed' AND ended >= ?)", now - 30 * 60000);

/**
 * Puts a just-opened anomaly in a group: its own, or the group of what it is linked to. When it links two
 * groups, they merge (into the oldest). Returns the group id.
 */
export function assignGroup(db: Db, a: AnomalyRow, now: number): number {
  const others = candidates(db, now).filter((o) => o.id !== a.id);
  const links = linksFor(db, a, others, now);
  const byId = new Map(others.map((o) => [o.id, o]));
  const groups = new Set(links.map((l) => byId.get(l.id)?.group_id ?? l.id));
  const gid = Math.min(a.id, ...groups);
  db.run('UPDATE anomalies SET group_id = ?, links = ? WHERE id = ?', gid, links.length ? JSON.stringify(links) : null, a.id);
  if (groups.size) {
    const ids = [...groups];
    db.run(`UPDATE anomalies SET group_id = ? WHERE group_id IN (${ids.map(() => '?').join(', ')}) OR (group_id IS NULL AND id IN (${ids.map(() => '?').join(', ')}))`, gid, ...ids, ...ids);
  }
  return gid;
}

// ---------------------------------------------------------------- reading

export interface GroupMember extends AnomalyView { lagMs: number; links: Link[] }
export interface AnomalyGroup {
  id: number; state: 'open' | 'closed'; started: number; opened: number; ended: number | null; services: string[];
  members: GroupMember[];
  /** The member that started first. */
  first: number;
  title: string; plain: string; action: string; link: string;
}

const RESOURCE: Partial<Record<Signal, true>> = { pool_wait: true, query_latency: true, cpu: true, event_loop: true, memory: true };

/** Lower-case the first letter of an ordinary word ("Calls are…" → "calls are…"), not of a route ("GET /x") or a name. */
const lower = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "4 routes got slower, 2 fail more": the members after the first, by what happened to them. */
function rest(members: AnomalyView[]): string {
  const by = new Map<string, AnomalyView[]>();
  for (const m of members) {
    const k = m.signal === 'traffic' ? `traffic:${m.direction}` : m.signal;
    by.set(k, [...(by.get(k) || []), m]);
  }
  const parts: string[] = [];
  for (const [k, list] of by) {
    const names = list.map((m) => (m.target === 'query' ? 'a query' : m.target === 'service' ? m.service : m.name));
    const ops = list.every((m) => m.target === 'http' || m.target === 'job');
    const noun = (one: string, many: string) => (ops ? plural(list.length, one, many) : names.join(', '));
    switch (k) {
      case 'latency': parts.push(list.length === 1 ? `${names[0]} got slower` : `${noun('route', 'routes')} got slower (${names.slice(0, 3).join(', ')}${list.length > 3 ? '…' : ''})`); break;
      case 'errors': parts.push(list.length === 1 ? `${names[0]} fails more` : `${noun('route', 'routes')} fail more`); break;
      case 'traffic:up': parts.push(`${names.join(', ')} ${list.length === 1 ? 'gets' : 'get'} much more traffic`); break;
      case 'traffic:down': parts.push(`${names.join(', ')} went quiet`); break;
      case 'rate_limited': parts.push(`${names.join(', ')} rate-${list.length === 1 ? 'limits' : 'limit'} more callers`); break;
      case 'query_latency': parts.push(list.length === 1 ? 'a query got slower' : `${list.length} queries got slower`); break;
      case 'pool_wait': parts.push('calls wait for a free database connection'); break;
      case 'cpu': parts.push(`${names.join(', ')} uses more CPU`); break;
      case 'event_loop': parts.push(`${names.join(', ')}'s event loop is slow`); break;
      case 'memory': parts.push(`${names.join(', ')} uses more memory`); break;
    }
  }
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** Anomalies in the window, grouped: a group of one is an anomaly on its own. Newest first, ongoing before over. */
export function groupsOf(views: Array<AnomalyView & { groupId: number | null; links: Link[] }>): AnomalyGroup[] {
  const groups = new Map<number, Array<AnomalyView & { groupId: number | null; links: Link[] }>>();
  for (const v of views) { const g = v.groupId ?? v.id; groups.set(g, [...(groups.get(g) || []), v]); }
  return [...groups].map(([id, list]) => {
    // Earliest start first; on a tie, the deeper layer (a pool, a query, the process) before the routes it slows.
    const sorted = [...list].sort((a, b) => a.started - b.started || Number(!!RESOURCE[b.signal]) - Number(!!RESOURCE[a.signal]) || a.id - b.id);
    const started = sorted[0].started;
    const open = sorted.some((m) => m.state === 'open');
    const services = [...new Set(sorted.map((m) => m.service))];
    const first = sorted[0];
    const others = sorted.slice(1);
    const where = services.length === 1 ? services[0] : `${services.slice(0, -1).join(', ')} and ${services[services.length - 1]}`;
    return {
      id, state: open ? 'open' : 'closed', started, opened: Math.min(...sorted.map((m) => m.opened)),
      ended: open ? null : Math.max(...sorted.map((m) => m.ended ?? 0)), services,
      members: sorted.map((m) => ({ ...m, lagMs: m.started - started })),
      first: first.id,
      title: others.length ? `${sorted.length} things unusual together in ${where}` : first.title,
      plain: others.length
        ? `${sorted.length} things became unusual together in ${where}. First, ${lower(first.title)}; then ${rest(others)}.`
        : first.plain,
      action: first.action, link: first.link,
    } as AnomalyGroup;
  }).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.opened - a.opened);
}

export function withGroup(a: AnomalyRow) {
  const links = (() => { try { return a.links ? (JSON.parse(a.links) as Link[]) : []; } catch { return []; } })();
  return { ...view(a), groupId: a.group_id ?? null, links };
}

/** Anomalies in the window, grouped (with every member of a group, even those outside the filter). */
export function anomalyGroups(db: Db, w: { from: number; to: number; service?: string | null }, f: { state?: string } = {}): AnomalyGroup[] {
  const cond = ["state != 'pending'"];
  const args: Array<string | number> = [];
  if (f.state === 'open') cond.push("state = 'open'");
  else { cond.push("(state = 'open' OR (ended >= ? AND started <= ?))"); args.push(w.from, w.to); }
  if (w.service) { cond.push('service = ?'); args.push(w.service); }
  const rows = db.all<AnomalyRow>(`SELECT * FROM anomalies WHERE ${cond.join(' AND ')} ORDER BY id DESC LIMIT 300`, ...args);
  const gids = [...new Set(rows.map((r) => r.group_id ?? r.id))];
  const more = gids.length ? db.all<AnomalyRow>(`SELECT * FROM anomalies WHERE state != 'pending' AND group_id IN (${gids.map(() => '?').join(', ')})`, ...gids) : [];
  const all = new Map([...rows, ...more].map((r) => [r.id, r]));
  return groupsOf([...all.values()].map(withGroup));
}
