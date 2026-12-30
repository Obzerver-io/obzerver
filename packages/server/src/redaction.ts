// 0.25.4: redaction in the collector, before anything is stored, so nothing sensitive is in the database for the API,
// MCP or a backup to expose (nothing is merely hidden in the dashboard).
//
// - OpenTelemetry data (any language, no Obzerver SDK) gets the same default rules the SDK applies: secrets masked,
//   personal data out, emails, phone numbers and IPs as pseudonyms ([EMAIL:7f3a9c21]).
// - Everything, SDK data included, gets the project's own rules from Settings → Data and privacy → Redaction: more fields, more patterns,
//   per signal, applied from the moment they are saved, without redeploying any app.
// - Pseudonyms use the same key the SDK uses (derived from the ingest key; see @obzerver/node/pseudonym), kept in
//   memory only: the database never holds anything that could turn a guessed email into its token.
import type { IngestPayload, WireTrace, WireSpan, WireLog, WireError } from '@obzerver/node/protocol';
import { signalScrubbers, type SignalScrubbers, type RedactionSignal, type SignalRedaction } from '@obzerver/node/redaction';
import { piiKindOf, normalizePii, type ScrubFound, type PiiKind } from '@obzerver/node/scrub';
import { pseudonymSecret, pseudonymToken } from '@obzerver/node/pseudonym';
import { getSetting, setSetting, type Db } from './db.js';

/** A project's rules, as saved in Settings (patterns as source strings). */
export interface ProjectRules {
  /** Per signal: personal data on or off (default on), more field names, more patterns. */
  signals: Partial<Record<RedactionSignal, { pii?: boolean; keys?: string[]; patterns?: Array<{ name: string; pattern: string }> }>>;
}

const SETTING = 'redaction_rules';

export function projectRules(db: Db): ProjectRules {
  try { const r = JSON.parse(getSetting(db, SETTING) ?? 'null'); if (r && typeof r === 'object' && r.signals) return r as ProjectRules; } catch { /* default */ }
  return { signals: {} };
}

/** Saves a project's rules after checking each pattern compiles (and isn't absurdly long). */
export function saveProjectRules(db: Db, body: unknown): ProjectRules | { error: string } {
  const out: ProjectRules = { signals: {} };
  const signals = (body as { signals?: Record<string, unknown> })?.signals ?? {};
  for (const sig of ['logs', 'traces', 'sql', 'llm'] as RedactionSignal[]) {
    const s = signals[sig] as { pii?: unknown; keys?: unknown; patterns?: unknown } | undefined;
    if (!s) continue;
    const keys = Array.isArray(s.keys) ? s.keys.map((k) => String(k).trim()).filter((k) => k && k.length <= 80).slice(0, 50) : [];
    const patterns: Array<{ name: string; pattern: string }> = [];
    for (const p of Array.isArray(s.patterns) ? s.patterns.slice(0, 30) : []) {
      const name = String((p as { name?: unknown }).name ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30);
      const pattern = String((p as { pattern?: unknown }).pattern ?? '');
      if (!name || !pattern) continue;
      if (pattern.length > 300) return { error: `The ${name} pattern is too long (300 characters at most).` };
      try { new RegExp(pattern, 'g'); } catch (e) { return { error: `The ${name} pattern isn't a valid regular expression: ${(e as Error).message}` }; }
      patterns.push({ name, pattern });
    }
    out.signals[sig] = { pii: s.pii !== false, keys, patterns };
  }
  setSetting(db, SETTING, JSON.stringify(out));
  return out;
}

/** Does `body` add a field name or pattern that `prev` doesn't have (0.28.1: adding them is Obzerver Plus)? */
export function addsRules(prev: ProjectRules, body: unknown): boolean {
  const have = new Set<string>();
  for (const [sig, r] of Object.entries(prev.signals)) {
    for (const k of r?.keys ?? []) have.add(`${sig}\u0000k\u0000${k}`);
    for (const p of r?.patterns ?? []) have.add(`${sig}\u0000p\u0000${p.pattern}`);
  }
  const signals = (body as { signals?: Record<string, { keys?: unknown; patterns?: unknown }> })?.signals ?? {};
  for (const [sig, r] of Object.entries(signals)) {
    for (const k of Array.isArray(r?.keys) ? r.keys : []) { const t = String(k).trim(); if (t && !have.has(`${sig}\u0000k\u0000${t}`)) return true; }
    for (const p of Array.isArray(r?.patterns) ? r.patterns : []) { const t = String((p as { pattern?: unknown })?.pattern ?? ''); if (t && !have.has(`${sig}\u0000p\u0000${t}`)) return true; }
  }
  return false;
}

const toSignal = (r: ProjectRules['signals'][RedactionSignal]): SignalRedaction => ({
  pii: r?.pii === false ? false : undefined,
  keys: r?.keys ?? [],
  patterns: (r?.patterns ?? []).map((p) => ({ name: p.name, pattern: new RegExp(p.pattern, 'g') })),
});

/** Counts of what the collector took out, per signal and kind, waiting to be stored with the batch. */
export type Counts = Partial<Record<RedactionSignal, ScrubFound>>;

/** Per project: the pseudonym secrets seen since start (in memory only), and the scrubbers built from its rules. */
export class Redaction {
  private secrets = new Map<string, Map<string, Buffer>>();
  private latest = new Map<string, Buffer>();
  private cache = new Map<string, { at: number; rules: string; sdkOnly: SignalScrubbers; full: SignalScrubbers; secret: Buffer | null }>();

  /** An ingest key was used for this project: remember its secret (for OpenTelemetry tokens and search). */
  noteKey(slug: string, keyId: string, rawKey: string): void {
    let m = this.secrets.get(slug);
    if (!m) this.secrets.set(slug, (m = new Map()));
    let s = m.get(keyId);
    if (!s) { s = pseudonymSecret(rawKey); m.set(keyId, s); }
    if (this.latest.get(slug) !== s) { this.latest.set(slug, s); this.cache.delete(slug); }
  }

  /** The tokens a value typed into search would have, one per key seen (null when it isn't an email, phone or IP). */
  searchTokens(slug: string, term: string): string[] | null {
    const kind = piiKindOf(term);
    if (!kind) return null;
    const v = normalizePii(kind, term);
    return [...(this.secrets.get(slug)?.values() ?? [])].map((s) => `[${kind.toUpperCase()}:${pseudonymToken(s, kind as PiiKind, v)}]`);
  }

  private scrubbers(slug: string, db: Db) {
    const rulesRaw = getSetting(db, SETTING) ?? '';
    const secret = this.latest.get(slug) ?? null;
    const hit = this.cache.get(slug);
    if (hit && hit.rules === rulesRaw && hit.secret === secret && Date.now() - hit.at < 60_000) return hit;
    const rules = projectRules(db);
    const sig = (s: RedactionSignal) => toSignal(rules.signals[s]);
    const token = secret ? (kind: PiiKind, value: string) => pseudonymToken(secret, kind, value) : undefined;
    const opts = { logs: sig('logs'), traces: sig('traces'), sql: sig('sql'), llm: sig('llm') };
    // SDK data was scrubbed in the app: only the project's own additions run again (defaults off, no personal data
    // unless a pattern of the project's own matches).
    const sdkOnly = signalScrubbers({ useDefaultPatterns: false, pii: false, ...Object.fromEntries((['logs', 'traces', 'sql', 'llm'] as RedactionSignal[]).map((k) => [k, { ...opts[k], pii: false }])) }, undefined, true, token);
    const full = signalScrubbers({ ...opts }, undefined, false, token);
    const entry = { at: Date.now(), rules: rulesRaw, sdkOnly, full, secret };
    this.cache.set(slug, entry);
    return entry;
  }

  /**
   * Scrubs a batch in place before it is stored. `fromSdk`: it was already scrubbed by @obzerver/node, so only the
   * project's own rules apply (when it has any); otherwise the full defaults do.
   */
  apply(slug: string, db: Db, p: IngestPayload, fromSdk: boolean): Counts {
    const rules = projectRules(db);
    const hasOwn = Object.values(rules.signals).some((s) => (s?.keys?.length ?? 0) > 0 || (s?.patterns?.length ?? 0) > 0);
    if (fromSdk && !hasOwn) return {};
    const sc = fromSdk ? this.scrubbers(slug, db).sdkOnly : this.scrubbers(slug, db).full;
    const counts: Counts = {};
    const f = (signal: RedactionSignal) => (counts[signal] ??= {});
    const t = (signal: RedactionSignal, v: string | null | undefined) => (v ? sc[signal].text(v, f(signal)) : v);
    const val = <T,>(signal: RedactionSignal, v: T): T => (v == null ? v : sc[signal].value(v, f(signal)));
    for (const tr of (p.traces ?? []) as WireTrace[]) {
      tr.name = t('traces', tr.name) ?? tr.name;
      tr.path = t('traces', tr.path) ?? null;
      tr.route = t('traces', tr.route) ?? null;
      tr.errorMessage = t('logs', tr.errorMessage) ?? null;
      if (tr.tags) tr.tags = val('traces', tr.tags);
      if (tr.capture) tr.capture = val('traces', tr.capture);
      if (tr.request) tr.request = val('traces', tr.request);
      // 0.33.1: the text of a security event; its address is what the event is about, and stays.
      const sec = tr.security as { query?: string | null; injection?: { sample: string } } | undefined;
      if (sec?.query) sec.query = t('traces', sec.query) ?? null;
      if (sec?.injection) sec.injection.sample = t('traces', sec.injection.sample) ?? '';
      for (const s of (tr.spans ?? []) as WireSpan[]) {
        const signal: RedactionSignal = s.kind === 'db' || s.kind === 'orm' || s.kind === 'pool' ? 'sql' : s.kind === 'llm' ? 'llm' : 'traces';
        s.name = t(signal === 'llm' ? 'traces' : signal, s.name) ?? s.name;
        if (s.attrs) s.attrs = val(signal, s.attrs);
        if (s.error) s.error = t('logs', s.error) ?? s.error;
      }
    }
    for (const l of (p.logs ?? []) as WireLog[]) {
      l.message = t('logs', l.message) ?? l.message;
      if (l.attrs) l.attrs = val('logs', l.attrs);
    }
    for (const e of (p.errors ?? []) as WireError[]) {
      e.message = t('logs', e.message) ?? e.message;
      if (e.stack) e.stack = t('logs', e.stack) ?? e.stack;
      if (e.operation) e.operation = t('traces', e.operation) ?? e.operation;
      for (const fr of e.frames ?? []) if (fr.context?.lines) fr.context.lines = fr.context.lines.map((l) => t('logs', l) ?? l);
    }
    for (const x of p.secrets ?? []) { if (x.operation) x.operation = t('traces', x.operation) ?? x.operation; }
    return counts;
  }
}

/** Stores what was taken out (by the SDK, reported in the batch, and by the collector), per day, service, signal, kind. */
export function recordRedactions(db: Db, service: string, sdk: IngestPayload['redactions'], collector: Counts, now = Date.now()): void {
  const day = new Date(now).toISOString().slice(0, 10);
  const add = db.prepare(`INSERT INTO redaction_counts(day, service, signal, kind, source, count) VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(day, service, signal, kind, source) DO UPDATE SET count = count + excluded.count`);
  for (const r of sdk ?? []) {
    if (!r || typeof r.count !== 'number' || r.count <= 0) continue;
    if (!['logs', 'traces', 'sql', 'llm'].includes(r.signal)) continue;
    add.run(day, service, r.signal, String(r.kind).slice(0, 40), 'sdk', Math.min(1e9, Math.round(r.count)));
  }
  for (const [signal, found] of Object.entries(collector)) {
    for (const [kind, n] of Object.entries(found ?? {})) if (n > 0) add.run(day, service, signal, kind.slice(0, 40), 'collector', n);
  }
}

/** What was taken out over a window, per signal and kind, and by whom (for the Usage page). */
export function redactionSummary(db: Db, fromDay: string): Array<{ signal: string; kind: string; sdk: number; collector: number }> {
  return db.all<{ signal: string; kind: string; sdk: number; collector: number }>(
    `SELECT signal, kind, SUM(CASE WHEN source = 'sdk' THEN count ELSE 0 END) sdk, SUM(CASE WHEN source = 'collector' THEN count ELSE 0 END) collector
     FROM redaction_counts WHERE day >= ? GROUP BY signal, kind ORDER BY SUM(count) DESC`, fromDay);
}
