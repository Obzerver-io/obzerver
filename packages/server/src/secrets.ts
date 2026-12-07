// Secrets that reached a log line or an error message. The SDK redacts them before they leave the
// process and reports that it did; the server scans what arrives as a safety net (SDKs with redaction
// off, older SDKs, text that slipped past). Either way the stored text is redacted and only the rule and
// the place are kept, grouped so the code that logs them can be found and fixed.
import crypto from 'node:crypto';
import { SECRET_LABELS, scanSecrets } from '@obzerver/node/secrets';
import type { Db } from './db.js';

export const REDACTED = '[REDACTED]';
export const secretLabel = (rule: string) => SECRET_LABELS[rule] || 'Secret';

export interface SecretFinding {
  ts: number; service: string; version: string | null; instance: string | null; source: 'log' | 'error' | 'llm-prompt' | 'llm-response'; rule: string;
  logger: string | null; level: string | null; operation: string | null; traceId: string | null; sample: string; count: number;
  detectedBy: 'sdk' | 'server';
}

export interface SecretGroupEvent {
  fingerprint: string; service: string; source: string; rule: string; logger: string | null; operation: string | null;
  version: string | null; sample: string; count: number; detectedBy: string;
  /** New place, or a place that leaked again after it was marked fixed. */
  kind: 'new' | 'reopened';
}

const fingerprintOf = (f: Pick<SecretFinding, 'service' | 'source' | 'rule' | 'logger' | 'operation'>) =>
  crypto.createHash('sha1').update([f.service, f.source, f.rule, f.logger ?? '', f.operation ?? ''].join('\u0000')).digest('hex').slice(0, 16);

/** Redacts `text` and returns which rules matched (server-side safety net). */
export function scanText(text: string | null): { text: string | null; rules: Set<string> } {
  const rules = new Set<string>();
  if (!text) return { text, rules };
  return { text: scanSecrets(text, REDACTED, (r) => rules.add(r)), rules };
}

/** Stores a finding and updates its group; returns an event when the group is new or leaked again after being fixed. */
export function recordFinding(db: Db, f: SecretFinding): SecretGroupEvent | null {
  const fp = fingerprintOf(f);
  const sample = f.sample.slice(0, 300);
  db.run('INSERT INTO secret_findings(fingerprint, ts, service, version, instance, level, trace_id, sample, count, detected_by) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    fp, f.ts, f.service, f.version, f.instance, f.level, f.traceId, sample, f.count, f.detectedBy);
  const g = db.get<{ status: string; resolved_at: number | null }>('SELECT status, resolved_at FROM secret_groups WHERE fingerprint = ?', fp);
  const base = { fingerprint: fp, service: f.service, source: f.source, rule: f.rule, logger: f.logger, operation: f.operation, version: f.version, sample, count: f.count, detectedBy: f.detectedBy };
  if (!g) {
    db.run(`INSERT INTO secret_groups(fingerprint, service, source, rule, logger, operation, first_seen, last_seen, count, status, detected_by, first_version, last_sample, last_trace_id)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`, fp, f.service, f.source, f.rule, f.logger, f.operation, f.ts, f.ts, f.count, f.detectedBy, f.version, sample, f.traceId);
    return { ...base, kind: 'new' };
  }
  db.run('UPDATE secret_groups SET last_seen = MAX(last_seen, ?), count = count + ?, last_sample = ?, last_trace_id = COALESCE(?, last_trace_id) WHERE fingerprint = ?',
    f.ts, f.count, sample, f.traceId, fp);
  if (g.status === 'resolved' && f.ts > (g.resolved_at || 0)) {
    db.run("UPDATE secret_groups SET status = 'open', resolved_at = NULL WHERE fingerprint = ?", fp);
    return { ...base, kind: 'reopened' };
  }
  return null;
}

/** What a leak is called in alerts and issues: "Password in logs of shop-api at POST /login". */
export function describeLeak(g: Pick<SecretGroupEvent, 'rule' | 'source' | 'service' | 'operation' | 'logger'>): string {
  const where = [g.operation && `at ${g.operation}`, g.logger && `logger ${g.logger}`].filter(Boolean).join(', ');
  if (g.source === 'llm-prompt' || g.source === 'llm-response') {
    // The logger of an LLM leak is the model it went to (or came from).
    const at = [g.operation && `at ${g.operation}`].filter(Boolean).join('');
    return `${secretLabel(g.rule)} ${g.source === 'llm-prompt' ? 'sent to' : 'returned by'} ${g.logger ?? 'an LLM'} from ${g.service}${at ? ` (${at})` : ''}`;
  }
  return `${secretLabel(g.rule)} in ${g.source === 'error' ? 'an error message' : 'logs'} of ${g.service}${where ? ` (${where})` : ''}`;
}

export interface SecretGroupRow {
  fingerprint: string; service: string; source: string; rule: string; label: string; logger: string | null; operation: string | null;
  firstSeen: number; lastSeen: number; count: number; inWindow: number; status: string; resolvedAt: number | null; issueId: number | null;
  detectedBy: string | null; firstVersion: string | null; sample: string | null; traceId: string | null;
}

/** Groups of leaks, newest first, with how many happened in the window. */
export function secretGroups(db: Db, { from, to, service, status }: { from: number; to: number; service?: string | null; status?: string | null }): SecretGroupRow[] {
  const cond: string[] = [];
  const args: Array<string | number> = [from, to];
  if (service) { cond.push('g.service = ?'); args.push(service); }
  if (status) { cond.push('g.status = ?'); args.push(status); }
  return db.all<Record<string, any>>(`SELECT g.*, (SELECT COALESCE(SUM(count), 0) FROM secret_findings f WHERE f.fingerprint = g.fingerprint AND f.ts >= ? AND f.ts <= ?) in_window
    FROM secret_groups g ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''} ORDER BY (g.status = 'open') DESC, g.last_seen DESC LIMIT 500`, ...args).map((r) => ({
    fingerprint: r.fingerprint, service: r.service, source: r.source, rule: r.rule, label: secretLabel(r.rule), logger: r.logger, operation: r.operation,
    firstSeen: r.first_seen, lastSeen: r.last_seen, count: r.count, inWindow: r.in_window, status: r.status, resolvedAt: r.resolved_at, issueId: r.issue_id,
    detectedBy: r.detected_by, firstVersion: r.first_version, sample: r.last_sample, traceId: r.last_trace_id,
  }));
}

export function secretFindings(db: Db, fingerprint: string, limit = 50) {
  return db.all('SELECT ts, service, version, instance, level, trace_id traceId, sample, count, detected_by detectedBy FROM secret_findings WHERE fingerprint = ? ORDER BY ts DESC LIMIT ?', fingerprint, limit);
}

/** Open leaks (still to fix), for the sidebar badge and the Overview banner. */
export const openSecretCount = (db: Db): number => db.get<{ n: number }>("SELECT COUNT(*) n FROM secret_groups WHERE status = 'open'")!.n;
