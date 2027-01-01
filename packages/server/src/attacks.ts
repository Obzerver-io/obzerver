// 0.33.1: attacks seen in the traffic Obzerver already records. Three kinds:
//   signin     many failed sign-ins from one address, or on one account from several
//   scan       a scanner asking for private files (/.env) or for software that isn't there (/wp-admin)
//   injection  input written to be run: suspicious, not proof
// Requests are grouped into one attack per actor (an address or an account), so a thousand requests are one row.
// Severity says whether anything came of it, and decides who is told: scanners and stray input reach every public server
// all day (info, on the page only); a sign-in attack under way is a warning; critical is one that got somewhere: a sign-in
// that went through, broken SQL that reached the database, a private file that was served.
import type { WireTrace } from '@obzerver/node/protocol';
import { BROKEN_SQL, hasQuote, injectionOf, isSignIn, probeOf, signInFailed, signInOk, type WireSecurity } from '@obzerver/node/attacks';
import { scanText } from './secrets.js';
import type { Db } from './db.js';

export type AttackKind = 'signin' | 'scan' | 'injection';
export type Severity = 'info' | 'warning' | 'critical';
const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

/** Failed sign-ins within the window that make an attack. */
export const SIGN_IN_FAILURES = 10;
export const SIGN_IN_WINDOW_MS = 10 * 60000;
/** The same actor after this long is a new attack. */
const GAP_MS = 24 * 3600000;
/** Still going on: seen within this long. */
export const ACTIVE_MS = 10 * 60000;
/** Requests kept per attack; the count goes on. */
const EVENTS_KEPT = 300;
const LISTED = 100;

interface Detail {
  /** Accounts tried (pseudonyms) and addresses they came from, up to a limit. */
  accounts?: string[]; clients?: string[];
  /** What was probed for or matched, with how many times. */
  what?: Record<string, number>;
  paths?: Record<string, { n: number; status: number | null }>;
  /** What came of it. */
  gotIn?: { ts: number; account: string | null; traceId: string | null };
  /** Sign-ins that worked, counted with the rest. */
  worked?: number;
  served?: Array<{ path: string; traceId: string | null }>;
  reached?: { error: string; statement: string | null; sample: string; where: string; traceId: string | null };
}
export interface Attack {
  id: number; kind: AttackKind; service: string; env: string | null; by: 'address' | 'account' | 'unknown'; actor: string | null;
  severity: Severity; status: string; firstSeen: number; lastSeen: number; count: number; active: boolean; detail: Detail;
}
export interface AttackEvent { attack: Attack; change: 'new' | 'worse' }

interface Row { id: number; kind: AttackKind; service: string; env: string | null; by: Attack['by']; actor: string | null; severity: Severity; status: string; first_seen: number; last_seen: number; count: number; detail: string }
const parse = (s: string): Detail => { try { return JSON.parse(s) as Detail; } catch { return {}; } };
const view = (r: Row, now = Date.now()): Attack => ({
  id: r.id, kind: r.kind, service: r.service, env: r.env, by: r.by, actor: r.actor, severity: r.severity, status: r.status,
  firstSeen: r.first_seen, lastSeen: r.last_seen, count: r.count, active: now - r.last_seen < ACTIVE_MS, detail: parse(r.detail),
});

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v ? v.slice(0, max) : null);
const addTo = (list: string[] | undefined, v: string | null): string[] | undefined => (!v || list?.includes(v) || (list?.length ?? 0) >= LISTED ? list : [...(list ?? []), v]);

/** A private address: of a proxy in front of the app, not of who is calling (OpenTelemetry reports the connection's own). */
const PRIVATE = /^(::ffff:)?(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)|^::1$|^f[cd][0-9a-f]{2}:|^fe80:/i;

/** What the SDK found in the request, or, for apps on OpenTelemetry and older SDKs, what the same rules find here. */
function signalsOf(t: WireTrace): WireSecurity | null {
  const sent = (t.security && typeof t.security === 'object' ? t.security : {}) as WireSecurity & { query?: string | null };
  const client = text(sent.client, 64);
  if (sent.signIn || sent.probe || sent.injection) {
    const i = sent.injection;
    return {
      client, account: text(sent.account, 80), signIn: sent.signIn === 'failed' || sent.signIn === 'ok' ? sent.signIn : undefined,
      probe: text(sent.probe, 60) ?? undefined, served: sent.served === true,
      injection: i && typeof i === 'object' ? { rule: text(i.rule, 60) ?? 'Suspicious input', where: text(i.where, 100) ?? '', sample: scanText(text(i.sample, 300)).text ?? '' } : undefined,
    };
  }
  const path = text(t.path, 2000), status = typeof t.status === 'number' ? t.status : null;
  const query = text(sent.query, 8000) ?? text(t.request?.query, 8000);
  const signIn = isSignIn(t.method, path) ? (signInFailed(status) ? 'failed' : signInOk(status) ? 'ok' : undefined) : undefined;
  const probe = path ? probeOf(path, status) : null;
  const injection = injectionOf({ path, query, body: text(t.request?.body, 8192) }) ?? undefined;
  if (injection) injection.sample = scanText(injection.sample).text ?? '';
  // Everyone who mistypes a password would add up to one attacker at the proxy's address.
  const caller = signIn && !probe && !injection && client && PRIVATE.test(client) ? null : client;
  return signIn || probe || injection ? { client: caller, signIn, probe: probe?.what, injection } : null;
}

/** The query of this request the database refused because its text was broken. */
function brokenQuery(t: WireTrace): { error: string; statement: string | null } | null {
  for (const s of Array.isArray(t.spans) ? t.spans : []) {
    if (s?.kind === 'db' && typeof s.error === 'string' && BROKEN_SQL.test(s.error)) {
      return { error: s.error.slice(0, 300), statement: text((s.attrs as Record<string, unknown> | undefined)?.statement, 1000) };
    }
  }
  return null;
}

/** One request, inside the ingest transaction. Returns an event when an attack began or got worse. */
export function observe(db: Db, t: WireTrace, at: { service: string; env: string | null; ts: number }): AttackEvent | null {
  const s = signalsOf(t);
  const broken = brokenQuery(t);
  // A quote in a value and a query broken by it, in one request: a hole, whoever typed the quote.
  const quote = broken && !s?.injection && hasQuote({ query: t.request?.query, params: t.request?.params });
  if (!s && !quote) return null;
  const base = { ...at, client: s?.client ?? null, account: s?.account ?? null, method: text(t.method, 12), path: text(t.path, 500), status: typeof t.status === 'number' ? t.status : null, traceId: text(t.traceId, 64) };

  if (s?.injection || quote) {
    const inj = s?.injection ?? { rule: 'Quote in a value broke a query', where: 'request', sample: '' };
    const reached = broken && (quote || /SQL/.test(inj.rule)) ? { ...broken, sample: inj.sample, where: inj.where, traceId: base.traceId } : undefined;
    return record(db, 'injection', reached ? 'critical' : 'info', { ...base, what: inj.rule, sample: inj.sample ? `${inj.where}: ${inj.sample}` : inj.where }, { reached });
  }
  if (s!.probe) {
    const served = s!.served && base.path ? [{ path: base.path, traceId: base.traceId }] : undefined;
    return record(db, 'scan', served ? 'critical' : 'info', { ...base, what: s!.probe, sample: null }, { served });
  }
  noteSight(db, base);
  return s!.signIn === 'ok' ? signedIn(db, base) : signInFailure(db, base);
}

/** Whether this app's sign-ins say who is calling. Written at most once a minute per app. */
function noteSight(db: Db, e: { service: string; client: string | null; account: string | null; ts: number }): void {
  const col = e.client || e.account ? 'seen_ts' : 'unseen_ts';
  db.run(`INSERT INTO sign_in_sight(service, ${col}) VALUES(?, ?) ON CONFLICT(service) DO UPDATE SET ${col} = excluded.${col} WHERE excluded.${col} > ${col} + 60000`, e.service, e.ts);
}

/** Apps whose sign-ins in the window came without an address or an account: "no attacks" would be a guess there. */
export const unseenSignIns = (db: Db, f: { from: number; service?: string | null }): string[] =>
  db.all<{ service: string }>(`SELECT service FROM sign_in_sight WHERE unseen_ts >= ? AND unseen_ts > seen_ts + 60000${f.service ? ' AND service = ?' : ''} ORDER BY service`, f.from, ...(f.service ? [f.service] : [])).map((r) => r.service);

interface Seen { service: string; env: string | null; ts: number; client: string | null; account: string | null; method: string | null; path: string | null; status: number | null; traceId: string | null; what?: string | null; sample?: string | null }

const insertEvent = (db: Db, kind: AttackKind, e: Seen, attackId: number | null) =>
  db.run('INSERT INTO security_events(ts, attack_id, kind, service, env, client, account, method, path, status, trace_id, what, sample) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    e.ts, attackId, kind, e.service, e.env, e.client, e.account, e.method, e.path, e.status, e.traceId, e.what ?? null, e.sample ?? null);

/** The attack this actor already has: an ignored one for good, another while it is recent and not marked handled. */
const current = (db: Db, kind: AttackKind, service: string, by: Attack['by'], actor: string | null, ts: number): Row | undefined =>
  db.get<Row>(`SELECT * FROM attacks WHERE kind = ? AND service = ? AND by = ? AND actor IS ? AND ((status = 'ignored' AND actor IS NOT NULL) OR (status = 'open' AND last_seen > ?)) ORDER BY last_seen DESC LIMIT 1`, kind, service, by, actor, ts - GAP_MS);

function record(db: Db, kind: AttackKind, severity: Severity, e: Seen, more: Partial<Detail>, on: { by: Attack['by']; actor: string | null } = e.client ? { by: 'address', actor: e.client } : { by: 'unknown', actor: null }): AttackEvent | null {
  const old = current(db, kind, e.service, on.by, on.actor, e.ts);
  const d: Detail = old ? parse(old.detail) : {};
  d.accounts = addTo(d.accounts, e.account);
  d.clients = addTo(d.clients, e.client);
  if (e.what) { d.what = { ...d.what, [e.what]: (d.what?.[e.what] ?? 0) + 1 }; }
  if (e.path && kind !== 'signin') {
    const p = d.paths ?? {};
    if (p[e.path] || Object.keys(p).length < LISTED) p[e.path] = { n: (p[e.path]?.n ?? 0) + 1, status: e.status };
    d.paths = p;
  }
  if (more.served) d.served = [...(d.served ?? []).filter((x) => x.path !== more.served![0].path), ...more.served].slice(-20);
  if (more.reached) d.reached = more.reached;
  if (more.gotIn) { d.gotIn = more.gotIn; d.worked = (d.worked ?? 0) + 1; }
  if (!old) {
    const r = db.run('INSERT INTO attacks(kind, service, env, by, actor, severity, first_seen, last_seen, count, detail) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
      kind, e.service, e.env, on.by, on.actor, severity, e.ts, e.ts, JSON.stringify(d));
    insertEvent(db, kind, e, Number(r.lastId));
    return { attack: view(db.get<Row>('SELECT * FROM attacks WHERE id = ?', Number(r.lastId))!), change: 'new' };
  }
  const worse = RANK[severity] > RANK[old.severity];
  db.run('UPDATE attacks SET severity = ?, first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?), count = count + 1, detail = ? WHERE id = ?', worse ? severity : old.severity, e.ts, e.ts, JSON.stringify(d), old.id);
  // Past the limit only what changed the outcome is kept.
  if (old.count < EVENTS_KEPT || worse) insertEvent(db, kind, e, old.id);
  return worse && old.status !== 'ignored' ? { attack: view(db.get<Row>('SELECT * FROM attacks WHERE id = ?', old.id)!), change: 'worse' } : null;
}

function signInFailure(db: Db, e: Seen): AttackEvent | null {
  // Part of an attack under way: from its address first, else on its account.
  for (const on of [{ by: 'address' as const, actor: e.client }, { by: 'account' as const, actor: e.account }]) {
    if (on.actor && current(db, 'signin', e.service, on.by, on.actor, e.ts)) return record(db, 'signin', 'warning', e, {}, on);
  }
  if (!e.client && !e.account) return null;
  insertEvent(db, 'signin', e, null);
  const since = e.ts - SIGN_IN_WINDOW_MS;
  for (const on of [{ by: 'address' as const, col: 'client', actor: e.client }, { by: 'account' as const, col: 'account', actor: e.account }]) {
    if (!on.actor) continue;
    const rows = db.all<{ id: number; ts: number; client: string | null; account: string | null }>(
      `SELECT id, ts, client, account FROM security_events WHERE kind = 'signin' AND ${on.col} = ? AND service = ? AND attack_id IS NULL AND ts > ? AND ts <= ?`, on.actor, e.service, since, e.ts + 60000);
    // One account from one address is an address's attack: a second row for the account would say the same thing.
    if (rows.length < SIGN_IN_FAILURES) continue;
    const d: Detail = {};
    for (const r of rows) { d.accounts = addTo(d.accounts, r.account); d.clients = addTo(d.clients, r.client); }
    const a = db.run('INSERT INTO attacks(kind, service, env, by, actor, severity, first_seen, last_seen, count, detail) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'signin', e.service, e.env, on.by, on.actor, 'warning', Math.min(...rows.map((r) => r.ts)), e.ts, rows.length, JSON.stringify(d));
    db.run(`UPDATE security_events SET attack_id = ? WHERE id IN (${rows.map((r) => r.id).join(',')})`, Number(a.lastId));
    return { attack: view(db.get<Row>('SELECT * FROM attacks WHERE id = ?', Number(a.lastId))!), change: 'new' };
  }
  return null;
}

/**
 * A sign-in that worked. Nothing is kept of it unless it ends an attack: it is for an account that was being tried, from
 * the address (or on the account) the attack is about, and there were more tries than one person who forgot a password makes.
 */
function signedIn(db: Db, e: Seen): AttackEvent | null {
  if (!e.account) return null;
  for (const on of [{ by: 'address' as const, actor: e.client }, { by: 'account' as const, actor: e.account }]) {
    if (!on.actor) continue;
    const a = current(db, 'signin', e.service, on.by, on.actor, e.ts);
    if (!a || e.ts - a.last_seen > 3600000) continue;
    const d = parse(a.detail);
    if (!d.accounts?.includes(e.account)) continue;
    // An account's owner signs in from their own address while others try: only an address that failed before counts.
    if (on.by === 'account' && (!e.client || !d.clients?.includes(e.client))) continue;
    if ((d.accounts.length < 3) && a.count < 2 * SIGN_IN_FAILURES) continue;
    return record(db, 'signin', 'critical', { ...e, what: 'Signed in' }, { gotIn: { ts: e.ts, account: e.account, traceId: e.traceId } }, on);
  }
  return null;
}

// ---------------------------------------------------------------- reading

export interface AttackFilter { from: number; to: number; service?: string | null; env?: string | null; kind?: string | null; status?: string | null; limit?: number }
function where(f: AttackFilter): { sql: string; args: Array<string | number> } {
  // One that still needs a look stays listed however long ago it was: the sidebar counts it.
  const cond = ["((last_seen >= ? AND first_seen <= ?) OR (status = 'open' AND severity != 'info'))"];
  const args: Array<string | number> = [f.from, f.to];
  if (f.service) { cond.push('service = ?'); args.push(f.service); }
  if (f.env) { cond.push('env = ?'); args.push(f.env); }
  if (f.kind) { cond.push('kind = ?'); args.push(f.kind); }
  if (f.status) { cond.push('status = ?'); args.push(f.status); }
  return { sql: cond.join(' AND '), args };
}
export interface AttackView extends Attack { title: string; advice: string; /** Guessing on an app that doesn't say which account: whether anyone got in isn't known. */ unsure: boolean }
const unsure = (a: Attack): boolean => a.kind === 'signin' && !a.detail.gotIn && !a.detail.accounts?.length;
const full = (a: Attack): AttackView => ({ ...a, ...describeAttack(a), unsure: unsure(a) });

/** Attacks in the window, and open ones from before it: what needs a look first, then the newest. */
export function attacks(db: Db, f: AttackFilter): AttackView[] {
  const q = where(f);
  return db.all<Row>(`SELECT * FROM attacks WHERE ${q.sql} ORDER BY (status = 'open') DESC, CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, last_seen DESC LIMIT ?`, ...q.args, f.limit ?? 500).map((r) => full(view(r)));
}

export function attack(db: Db, id: number): (AttackView & { events: unknown[] }) | null {
  const r = db.get<Row>('SELECT * FROM attacks WHERE id = ?', id);
  if (!r) return null;
  return { ...full(view(r)), events: db.all('SELECT id, ts, client, account, method, path, status, trace_id traceId, what, sample FROM security_events WHERE attack_id = ? ORDER BY ts DESC, id DESC LIMIT 200', id) };
}

export interface AttackSummary { kinds: Record<AttackKind, { attacks: number; requests: number }>; attention: number }
export function attackSummary(db: Db, f: AttackFilter): AttackSummary {
  const q = where({ ...f, kind: null, status: null });
  const kinds: AttackSummary['kinds'] = { signin: { attacks: 0, requests: 0 }, scan: { attacks: 0, requests: 0 }, injection: { attacks: 0, requests: 0 } };
  for (const r of db.all<{ kind: AttackKind; n: number; c: number }>(`SELECT kind, COUNT(*) n, SUM(count) c FROM attacks WHERE ${q.sql} AND status != 'ignored' GROUP BY kind`, ...q.args)) kinds[r.kind] = { attacks: r.n, requests: r.c };
  return { kinds, attention: db.get<{ n: number }>(`SELECT COUNT(*) n FROM attacks WHERE ${q.sql} AND status = 'open' AND severity != 'info'`, ...q.args)!.n };
}

/** Attacks that need a look (sidebar badge): not scanners that found nothing. */
export const openAttackCount = (db: Db): number => db.get<{ n: number }>("SELECT COUNT(*) n FROM attacks WHERE status = 'open' AND severity != 'info'")!.n;

export const setAttackStatus = (db: Db, id: number, status: 'open' | 'resolved' | 'ignored'): boolean => !!db.run('UPDATE attacks SET status = ? WHERE id = ?', status, id).changes;

// ---------------------------------------------------------------- in words

const n = (c: number, one: string, many = `${one}s`) => `${c.toLocaleString('en-US')} ${c === 1 ? one : many}`;

/** An attack in one sentence, and what to do about it. */
export function describeAttack(a: Attack): { title: string; advice: string } {
  const d = a.detail;
  const from = a.actor ?? 'an unknown address';
  if (a.kind === 'signin') {
    const accounts = d.accounts?.length ?? 0, clients = d.clients?.length ?? 0;
    const failed = a.count - (d.worked ?? 0);
    const title = a.by === 'account'
      ? `${n(failed, 'failed sign-in')} on one account${clients ? ` from ${n(clients, 'address', 'addresses')}` : ''}`
      : `${n(failed, 'failed sign-in')} from ${from}${accounts > 1 ? ` on ${accounts >= LISTED ? `${LISTED}+` : accounts} accounts` : accounts === 1 ? ' on one account' : ''}`;
    if (d.gotIn) return { title: `${title}, then a successful one`, advice: 'Treat the account that got in as taken over: end its sessions, reset its password, and check what it did since.' };
    if (unsure(a)) return { title, advice: 'This app doesn\'t report which account was tried, so whether anyone got in isn\'t known: look for a sign-in that worked from this address around that time. Then rate-limit sign-in by address and by account.' };
    return { title, advice: a.by === 'account' ? 'Limit sign-in tries per account, not only per address, and tell the account\'s owner.' : 'Rate-limit sign-in by address and by account, and block this address in front of the app if it goes on.' };
  }
  if (a.kind === 'scan') {
    if (d.served?.length) return { title: `${from} fetched ${d.served.map((x) => x.path).slice(0, 3).join(', ')}`, advice: 'A private file was served. Take it out of the public folder now, and replace every key and password in it.' };
    return { title: `${from} probed for ${Object.entries(d.what ?? {}).sort((x, y) => y[1] - x[1]).map(([k]) => k).slice(0, 3).join(', ') || 'private files'}`, advice: 'Nothing was given away. Scanners try every public server; there is nothing to do unless it slows the app down.' };
  }
  if (d.reached) return { title: `Input from ${from} broke a query in the database`, advice: 'The value was put into the SQL text. Use query parameters there instead: whoever can break the query can usually rewrite it.' };
  return { title: `Suspicious input from ${from}: ${Object.keys(d.what ?? {}).slice(0, 3).join(', ')}`, advice: 'Suspicious, not proof: no query broke. Check that the route validates this value and never builds SQL, HTML or commands from it.' };
}
