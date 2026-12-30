// Secrets that reached a log line or an error message. The SDK redacts them before they leave the
// process and reports that it did; the server scans what arrives as a safety net (SDKs with redaction
// off, older SDKs, text that slipped past). Either way the stored text is redacted and only the rule and
// the place are kept, grouped so the code that logs them can be found and fixed.
import { DATA_NOTICE, cleanInvisible, cleanValue, fence, inlineCode, injectionSignals } from './untrusted.js';
import crypto from 'node:crypto';
import { SECRET_LABELS, scanSecrets } from '@obzerver/node/secrets';
import type { Db } from './db.js';

export const REDACTED = '[REDACTED]';
export const secretLabel = (rule: string) => SECRET_LABELS[rule] || 'Secret';

export interface SecretFinding {
  ts: number; service: string; version: string | null; instance: string | null; source: 'log' | 'error' | 'llm-prompt' | 'llm-response'; rule: string;
  logger: string | null; level: string | null; operation: string | null; traceId: string | null; sample: string; count: number;
  detectedBy: 'sdk' | 'server';
  /** 0.26.4: the app's own line that wrote it, when known. */
  frame?: LeakFrame | null;
}

/** The line of the app's code a leak came from (SDK stack, an error's stack, or OpenTelemetry code.* attributes). */
export interface LeakFrame { fn: string | null; file: string; line: number | null; context?: { start: number; lines: string[] } | null }

/** A frame from untrusted input: bounded, and its source lines go through the secret rules too. */
export function leakFrame(x: any): LeakFrame | null {
  if (!x || typeof x !== 'object') return null;
  const file = typeof x.rel === 'string' && x.rel ? x.rel : typeof x.file === 'string' ? x.file : null;
  if (!file) return null;
  const line = Number(x.line);
  const ctx = x.context && Array.isArray(x.context.lines) ? { start: Math.max(1, Number(x.context.start) || 1), lines: x.context.lines.slice(0, 15).map((l: unknown) => scanText(String(l).slice(0, 300)).text ?? '') } : null;
  return { fn: typeof x.fn === 'string' ? x.fn.slice(0, 200) : null, file: file.slice(0, 400), line: Number.isFinite(line) && line > 0 ? Math.floor(line) : null, context: ctx };
}

/** OpenTelemetry's code location attributes on a log record (old and current names). */
export function frameFromAttrs(a: Record<string, unknown> | null | undefined): LeakFrame | null {
  if (!a) return null;
  const file = a['code.file.path'] ?? a['code.filepath'];
  if (typeof file !== 'string' || !file) return null;
  const line = Number(a['code.line.number'] ?? a['code.lineno']);
  const fn = a['code.function.name'] ?? a['code.function'];
  return { fn: typeof fn === 'string' ? fn.slice(0, 200) : null, file: file.slice(0, 400), line: Number.isFinite(line) && line > 0 ? line : null, context: null };
}

export interface SecretGroupEvent {
  fingerprint: string; service: string; source: string; rule: string; logger: string | null; operation: string | null;
  version: string | null; sample: string; count: number; detectedBy: string;
  /** New place, or a place that leaked again after it was marked fixed. */
  kind: 'new' | 'reopened';
}

// 0.26.4: with a frame, the place is its file and function too (not the line number: that moves with every edit, and
// would open a "new" leak on each deploy). Without one, as before.
const fingerprintOf = (f: Pick<SecretFinding, 'service' | 'source' | 'rule' | 'logger' | 'operation' | 'frame'>) =>
  crypto.createHash('sha1').update([f.service, f.source, f.rule, f.logger ?? '', f.operation ?? '', ...(f.frame ? [f.frame.file, f.frame.fn ?? ''] : [])].join('\u0000')).digest('hex').slice(0, 16);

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
    db.run(`INSERT INTO secret_groups(fingerprint, service, source, rule, logger, operation, first_seen, last_seen, count, status, detected_by, first_version, last_sample, last_trace_id, frame)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`, fp, f.service, f.source, f.rule, f.logger, f.operation, f.ts, f.ts, f.count, f.detectedBy, f.version, sample, f.traceId, f.frame ? JSON.stringify(f.frame) : null);
    return { ...base, kind: 'new' };
  }
  db.run('UPDATE secret_groups SET last_seen = MAX(last_seen, ?), count = count + ?, last_sample = ?, last_trace_id = COALESCE(?, last_trace_id), frame = COALESCE(?, frame) WHERE fingerprint = ?',
    f.ts, f.count, sample, f.traceId, f.frame ? JSON.stringify(f.frame) : null, fp);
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
  frame: LeakFrame | null;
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
    frame: (() => { try { return r.frame ? JSON.parse(r.frame) as LeakFrame : null; } catch { return null; } })(),
  }));
}

export function secretFindings(db: Db, fingerprint: string, limit = 50) {
  return db.all('SELECT ts, service, version, instance, level, trace_id traceId, sample, count, detected_by detectedBy FROM secret_findings WHERE fingerprint = ? ORDER BY ts DESC LIMIT ?', fingerprint, limit);
}

/** Open leaks (still to fix), for the sidebar badge and the Overview banner. */
export const openSecretCount = (db: Db): number => db.get<{ n: number }>("SELECT COUNT(*) n FROM secret_groups WHERE status = 'open'")!.n;

// ---------------------------------------------------------------- 0.26.4: Fix with AI on a leak

/** Text addressed to an AI in what the prompt would carry (the sample, the source lines): no prompt then. */
export function leakFixBlocked(g: SecretGroupRow): boolean {
  return injectionSignals([g.sample ?? '', ...(g.frame?.context?.lines ?? [])].join('\n')).length > 0;
}

/**
 * The prompt behind Fix with AI on a secret leak: what leaks, the line that writes it with its source, and how to fix it
 * without losing what the log is for. Only with a frame (the point is to say where), and never when the data carries
 * text addressed to an AI.
 */
export function leakFixPrompt(g: SecretGroupRow, base = ''): string | null {
  if (!g.frame || leakFixBlocked(g)) return null;
  const f = cleanValue(g.frame);
  const what = { log: 'log call', error: 'error it throws (its message)', 'llm-prompt': 'call that sends this prompt to the LLM', 'llm-response': 'code that handles this LLM response' }[g.source] ?? 'code';
  const L: string[] = [];
  L.push(`Fix a secret leak that Obzerver found: ${describeLeak(g)}.`, '');
  L.push(`What leaks: ${g.label}. Obzerver replaced it before storing, so this is the line as stored: ${inlineCode(cleanInvisible(g.sample ?? '').slice(0, 300))}`);
  L.push(`Where: ${inlineCode(`${f.file}${f.line ? `:${f.line}` : ''}`)}${f.fn ? ` in ${inlineCode(f.fn)}` : ''}, the ${what}. ${g.count} time${g.count === 1 ? '' : 's'} since ${new Date(g.firstSeen).toISOString().slice(0, 10)}${g.firstVersion ? `, first on ${g.firstVersion}` : ''}.`);
  if (f.context?.lines.length) L.push('', fence(f.context.lines.map((ln, i) => `${String(f.context!.start + i).padStart(4)}${f.context!.start + i === f.line ? ' ▶' : '  '} ${ln}`).join('\n')));
  L.push('', `Note: ${DATA_NOTICE}`);
  L.push('', 'Do this:');
  L.push(`1. Open ${f.file}${f.line ? ` at line ${f.line}` : ''} and find what puts the ${g.label.toLowerCase()} into the ${g.source === 'error' ? 'error message' : g.source.startsWith('llm') ? 'LLM call' : 'log'}: a whole request, headers, a config object, a connection string. If the code there doesn't write it, stop and say what you found.`);
  L.push(`2. Stop writing it: log or send only the fields that are needed, or mask the value (keep at most its last 4 characters). Keep what the ${g.source === 'error' ? 'message' : 'line'} is for; lowering the log level is not a fix.`);
  L.push('3. If the same object is written the same way elsewhere, list those places; change only this one.');
  L.push('4. Add a test that the output no longer contains the value, where the code is testable.');
  L.push(`5. Summarize the change, and remind me to rotate this ${g.label.toLowerCase()}: it has already been written ${g.count} time${g.count === 1 ? '' : 's'}${g.source === 'log' ? ', and may be in other log sinks than Obzerver' : ''}.`);
  L.push('', `More: ${base}/security?tab=secrets&fp=${g.fingerprint}${g.traceId ? ` · a request where it happened: ${base}/traces/${g.traceId}` : ''}.`);
  return L.join('\n');
}
