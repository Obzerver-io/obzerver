// 0.25.4: redaction per signal. Logs, traces, SQL and LLM conversations each get their own scrubber: secrets masked
// (as since 0.1) and personal data taken out (on by default for all four), with rules of their own on top of the shared
// ones. Everything is done in the app, before anything is sent; the server does it again for what arrives from apps
// without this SDK (OpenTelemetry), and applies the project's own rules to everything.
import { createRedactor, type RedactionOptions, type Redactor } from './redact';
import { createScrubber, type PiiKind, type ScrubFound, type ScrubOptions, type Scrubber } from './scrub';

export type RedactionSignal = 'logs' | 'traces' | 'sql' | 'llm';
export const REDACTION_SIGNALS: readonly RedactionSignal[] = ['logs', 'traces', 'sql', 'llm'];

/** Rules for one signal, on top of the shared ones in `redaction`. */
export interface SignalRedaction {
  /** Personal data to take out: true (default) for every kind, false for none, or the kinds to take out. */
  pii?: boolean | PiiKind[];
  /** More field names whose values are masked whole (in objects: headers, bodies, attributes). */
  keys?: string[];
  /** More patterns: a RegExp is replaced by [REDACTED]; `{ name, pattern }` by [NAME]. */
  patterns?: Array<RegExp | { name: string; pattern: RegExp }>;
}

export type SignalScrubbers = Record<RedactionSignal, Scrubber>;

/** Counts of what was taken out, by signal and kind, since the last flush (sent to the server for the Usage page). */
export class RedactionCounts {
  private counts = new Map<string, number>();
  add(signal: RedactionSignal, found: ScrubFound): void {
    for (const [kind, n] of Object.entries(found)) if (n > 0) this.counts.set(`${signal}\u0000${kind}`, (this.counts.get(`${signal}\u0000${kind}`) ?? 0) + n);
  }
  take(): Array<{ signal: RedactionSignal; kind: string; count: number }> {
    const out = [...this.counts].map(([k, count]) => { const [signal, kind] = k.split('\u0000'); return { signal: signal as RedactionSignal, kind, count }; });
    this.counts.clear();
    return out;
  }
}

/**
 * The four scrubbers. `llmScrub` is the older `llm.scrub` option (0.25.1), still honoured for LLM conversations;
 * `piiOff` (OBZERVER_REDACT_PII=off) turns personal data off everywhere, secrets stay masked.
 */
export function signalScrubbers(opts: RedactionOptions | false | undefined, llmScrub: ScrubOptions | false | undefined, piiOff = false, token?: (kind: PiiKind, value: string) => string): SignalScrubbers {
  const base = opts === false ? false : opts ?? {};
  const kinds: PiiKind[] = base === false || base.pseudonymize === false || !token ? [] : Array.isArray(base.pseudonymize) ? base.pseudonymize : ['email', 'phone', 'ip'];
  const pseudonymize = kinds.length && token ? { kinds, token } : undefined;
  const make = (signal: RedactionSignal): Scrubber => {
    if (base === false || base.enabled === false) return createScrubber(createRedactor(false), false);
    const sig: SignalRedaction = base[signal] ?? {};
    const regexps = (sig.patterns ?? []).filter((p): p is RegExp => p instanceof RegExp);
    const named = (sig.patterns ?? []).filter((p): p is { name: string; pattern: RegExp } => !(p instanceof RegExp) && !!p && p.pattern instanceof RegExp);
    const redactor: Redactor = createRedactor({ ...base, keys: [...(base.keys ?? []), ...(sig.keys ?? [])], patterns: [...(base.patterns ?? []), ...regexps] });
    let pii: boolean | PiiKind[] = piiOff ? false : sig.pii ?? base.pii ?? true;
    const patterns = [...named];
    if (signal === 'llm' && llmScrub !== undefined && base.llm === undefined) {
      if (llmScrub === false) pii = false;
      else { if (llmScrub.pii !== undefined && !piiOff) pii = llmScrub.pii; patterns.push(...(llmScrub.patterns ?? [])); }
    }
    return createScrubber(redactor, { pii, patterns, pseudonymize });
  };
  return { logs: make('logs'), traces: make('traces'), sql: make('sql'), llm: make('llm') };
}
