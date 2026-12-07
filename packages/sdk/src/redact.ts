import { SECRET_KEYS, SECRET_RULES, isRealSecretValue, scanSecrets, type SecretRule } from './secrets';

export interface RedactionOptions {
  enabled?: boolean;
  useDefaultPatterns?: boolean;
  keys?: string[];
  patterns?: RegExp[];
  replacement?: string;
  /**
   * 0.25.4: personal data (emails, phone numbers, cards, IBANs, SSNs, IP addresses) taken out of every signal before
   * it is sent, each replaced by its kind ([EMAIL]…). Default true; false or a list of kinds. OBZERVER_REDACT_PII=off.
   */
  pii?: boolean | import('./scrub').PiiKind[];
  /**
   * 0.25.4: kinds kept as a stable token instead of a bare marker, `[EMAIL:7f3a9c21]`, so a customer can still be
   * followed and searched for (type the email into search) without the value being stored. Default email, phone and
   * IP; cards, IBANs and SSNs are always plain markers. `false`: plain markers for all.
   */
  pseudonymize?: boolean | import('./scrub').PiiKind[];
  /** 0.25.4: rules for one signal, on top of these: log messages and attributes, request captures and span
   *  attributes, database statements, and LLM conversations. */
  logs?: import('./redaction').SignalRedaction;
  traces?: import('./redaction').SignalRedaction;
  sql?: import('./redaction').SignalRedaction;
  llm?: import('./redaction').SignalRedaction;
}

export interface Redactor {
  /** Redacts secrets in a string; `onFind` hears which rule matched (never the value). */
  string(s: string, onFind?: (rule: string) => void): string;
  value<T>(v: T, onFind?: (rule: string) => void): T;
}

export function createRedactor(opts: RedactionOptions | false = {}): Redactor {
  if (opts === false || opts.enabled === false) {
    return { string: (s) => s, value: (v) => v };
  }
  const replacement = opts.replacement || '[REDACTED]';
  const defaults = opts.useDefaultPatterns !== false;
  const keys = new Map<string, string>([
    ...(defaults ? Object.entries(SECRET_KEYS) : []),
    ...(opts.keys || []).map((k): [string, string] => [k.toLowerCase(), 'secret']),
  ]);
  const custom: SecretRule[] = (opts.patterns || []).map((re) => ({ id: 'secret' as const, label: 'Custom pattern', re: re.global ? re : new RegExp(re.source, `${re.flags}g`), value: 0 }));
  const rules = [...(defaults ? SECRET_RULES : []), ...custom];

  const string = (s: string, onFind?: (rule: string) => void): string => scanSecrets(s, replacement, onFind, rules);

  const walk = (v: unknown, depth: number, onFind?: (rule: string) => void): unknown => {
    if (v == null) return v;
    if (typeof v === 'string') return string(v, onFind);
    if (typeof v !== 'object') return v;
    if (depth > 6) return '[depth]';
    if (Array.isArray(v)) return v.slice(0, 100).map((x) => walk(x, depth + 1, onFind));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const rule = keys.get(k.toLowerCase());
      if (rule) { if (isRealSecretValue(val)) onFind?.(rule); out[k] = replacement; } else out[k] = walk(val, depth + 1, onFind);
    }
    return out;
  };

  return { string, value: <T,>(v: T, onFind?: (rule: string) => void): T => walk(v, 0, onFind) as T };
}
