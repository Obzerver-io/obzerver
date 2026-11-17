import type { Db, Row } from './db.js';

export type IssueStatus = 'open' | 'in_progress' | 'verifying' | 'unverified' | 'resolved' | 'closed';
export interface TimelineEntry { ts: number; text: string }

export interface Issue {
  id: number; title: string; status: IssueStatus; severity: string; owner: string | null; due: number | null; description: string | null;
  sourceType: string | null; sourceRef: string | null; service: string | null; created: number; updated: number; resolvedAt: number | null;
  fixVersion: string | null; timeline: TimelineEntry[];
  /** The linked GitHub or Linear ticket, if any. */
  ticket: { provider: string; id: string; key: string; url: string; state: string | null; syncedAt: number | null } | null;
}

export type FixVerdict = 'fixed' | 'not_fixed' | 'too_early' | 'not_enough_data' | 'not_found';

export interface FixCheck {
  verdict: FixVerdict; reason?: string; version?: string | null; since?: number; requests?: number; failures?: number;
  occurrences?: number; newErrorGroupsInRelease?: number; operation?: string | null; fingerprint?: string | null;
}

const parseTimeline = (s: unknown): TimelineEntry[] => { try { return typeof s === 'string' ? (JSON.parse(s) as TimelineEntry[]) : []; } catch { return []; } };

export function issueRow(r: Row): Issue {
  return {
    id: r.id, title: r.title, status: r.status, severity: r.severity, owner: r.owner, due: r.due, description: r.description,
    sourceType: r.source_type, sourceRef: r.source_ref, service: r.service, created: r.created, updated: r.updated,
    resolvedAt: r.resolved_at, fixVersion: r.fix_version, timeline: parseTimeline(r.timeline),
    ticket: r.ext_provider ? { provider: r.ext_provider, id: r.ext_id, key: r.ext_key, url: r.ext_url, state: r.ext_state ?? null, syncedAt: r.ext_synced ?? null } : null,
  };
}

export const MEASURABLE = new Set(['error', 'execution', 'operation']);

/** "Did a release fix this?" for error- and route-scoped issues, judged on that release's own traffic. */
export function verifyFix(db: Db, issueId: number | string, versionArg?: string): FixCheck {
  const r = db.get('SELECT * FROM issues WHERE id = ?', Number(issueId));
  if (!r) return { verdict: 'not_found' };
  const version: string | null = versionArg || r.fix_version || null;
  if (!r.source_type || !MEASURABLE.has(r.source_type)) return { verdict: 'not_enough_data', reason: 'Issue has no measurable scope (link it to an error group or route).' };

  let fingerprint: string | null = null;
  let operation: string | null = null;
  let service: string | null = r.service;
  if (r.source_type === 'error') {
    fingerprint = r.source_ref;
    const g = db.get<{ operation: string | null; service: string }>('SELECT operation, service FROM error_groups WHERE fingerprint = ?', fingerprint);
    operation = g?.operation ?? null;
    service = service || g?.service || null;
  } else if (r.source_type === 'execution') {
    const t = db.get<{ name: string; service: string; fingerprint: string | null }>('SELECT name, service, fingerprint FROM traces WHERE id = ?', Number(r.source_ref));
    if (t) { operation = t.name; service = t.service; fingerprint = t.fingerprint; }
  } else operation = r.source_ref;

  let since: number = r.resolved_at || r.created;
  if (version) {
    const v = db.get<{ first: number | null }>(`SELECT MIN(ts) first FROM traces WHERE version = ?${service ? ' AND service = ?' : ''}`, version, ...(service ? [service] : []));
    if (!v?.first) return { verdict: 'too_early', reason: `Release ${version} has not served traffic yet.`, version };
    since = v.first;
  }
  const verCond = version ? ' AND version = ?' : '';
  const verArgs = version ? [version] : [];
  const reqs = operation
    ? db.get<{ n: number; f: number | null }>(`SELECT COUNT(*) n, SUM(CASE WHEN status >= 500 OR failed = 1 THEN 1 ELSE 0 END) f FROM traces WHERE name = ? AND ts >= ?${verCond}`, operation, since, ...verArgs)!
    : { n: 0, f: 0 };
  const occ = fingerprint ? db.get<{ n: number }>(`SELECT COUNT(*) n FROM errors WHERE fingerprint = ? AND ts >= ?${verCond}`, fingerprint, since, ...verArgs)!.n : 0;
  const newGroups = version
    ? db.get<{ n: number }>(`SELECT COUNT(*) n FROM error_groups WHERE first_version = ? AND handled = 0${service ? ' AND service = ?' : ''}`, version, ...(service ? [service] : []))!.n
    : 0;

  let verdict: FixVerdict;
  let reason: string;
  const scope = version ? `release ${version}` : 'the fix';
  if (occ > 0) { verdict = 'not_fixed'; reason = `${occ} occurrence(s) of the error since ${scope}.`; }
  else if (operation && reqs.n < 30) { verdict = 'too_early'; reason = `Only ${reqs.n} request(s) to ${operation} since ${scope}; need 30.`; }
  else if (!operation && !fingerprint) { verdict = 'not_enough_data'; reason = 'No measurable scope.'; }
  else { verdict = 'fixed'; reason = `${reqs.n} request(s) to ${operation || 'the scope'} with no recurrence${reqs.f ? ` (${reqs.f} unrelated failure(s))` : ''}.`; }
  return { verdict, reason, version, since, requests: reqs.n, failures: reqs.f || 0, occurrences: occ, newErrorGroupsInRelease: newGroups, operation, fingerprint };
}

export interface VerificationChange { issueId: number; status: IssueStatus; reason: string }

/** Background pass: issues in "verifying" close or reopen automatically. Returns what changed. */
export function runVerification(db: Db, now = Date.now()): VerificationChange[] {
  const changes: VerificationChange[] = [];
  for (const r of db.all("SELECT * FROM issues WHERE status = 'verifying'")) {
    const v = verifyFix(db, r.id);
    const tl = parseTimeline(r.timeline);
    let status: IssueStatus | null = null;
    let reason = v.reason || '';
    if (v.verdict === 'fixed') { status = 'closed'; tl.push({ ts: now, text: `Verified fixed: ${v.reason}` }); }
    else if (v.verdict === 'not_fixed') { status = 'open'; tl.push({ ts: now, text: `Reopened: ${v.reason}` }); }
    else if (now - (r.resolved_at || r.updated) > 7 * 86400e3) {
      status = 'unverified'; reason = 'No conclusion after 7 days.';
      tl.push({ ts: now, text: 'No conclusion after 7 days: marked unverified.' });
    }
    if (status) {
      db.run('UPDATE issues SET status = ?, updated = ?, timeline = ? WHERE id = ?', status, now, JSON.stringify(tl), r.id);
      changes.push({ issueId: r.id, status, reason });
    }
  }
  return changes;
}

/** Append a line to an issue's timeline. */
export function addTimeline(db: Db, issueId: number, text: string, now = Date.now()): void {
  const r = db.get<{ timeline: string }>('SELECT timeline FROM issues WHERE id = ?', issueId);
  if (!r) return;
  const tl = parseTimeline(r.timeline);
  tl.push({ ts: now, text });
  db.run('UPDATE issues SET timeline = ?, updated = ? WHERE id = ?', JSON.stringify(tl), now, issueId);
}

/** Mark an issue resolved: measurable ones go to "verifying", the rest to "resolved". Returns the new status. */
export function resolveIssue(db: Db, issueId: number, note: string, now = Date.now()): IssueStatus | null {
  const r = db.get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!r) return null;
  const status: IssueStatus = MEASURABLE.has(r.source_type) ? 'verifying' : 'resolved';
  db.run('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?', status, now, issueId);
  addTimeline(db, issueId, status === 'verifying' ? `${note}; verification started` : note, now);
  return status;
}
