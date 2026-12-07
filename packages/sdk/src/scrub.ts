// Scrubbing (0.25.1): personal data taken out of text before it leaves the app, on top of the secret masking the
// redactor already does. Used on what LLM calls carry (prompts, responses, tool arguments and results) by
// @obzerver/plugin-llm, on by default. Each match is replaced by a marker of its kind ([EMAIL], [CARD]...), and only
// how many of each kind were found is reported, never the values.
//
// The patterns are kept narrow on purpose: a false positive hides text the developer needed, so each kind has a
// check beyond the shape where one exists (Luhn for cards, mod-97 for IBANs, valid octets for IPs) and phone numbers
// must look like phone numbers (a + prefix, or separators), not any run of digits.
import type { Redactor } from './redact';

export type PiiKind = 'email' | 'phone' | 'card' | 'iban' | 'ssn' | 'ip';
export const PII_KINDS: readonly PiiKind[] = ['email', 'phone', 'card', 'iban', 'ssn', 'ip'];

export interface ScrubOptions {
  /** Personal data to take out: true (default) for every kind, false for none, or the kinds to take out. */
  pii?: boolean | PiiKind[];
  /** More patterns of your own, each replaced by `[NAME]` (the name upper-cased). */
  patterns?: Array<{ name: string; pattern: RegExp }>;
  /**
   * 0.25.4: for these kinds, a stable token instead of the bare marker, `[EMAIL:7f3a9c21]`: the same value always gets
   * the same token, so one customer can still be followed across requests and found by search, without the value being
   * kept. `token(kind, normalized value)` is a keyed hash (HMAC), passed in so this file has no Node.js dependency.
   */
  pseudonymize?: { kinds: PiiKind[]; token: (kind: PiiKind, value: string) => string };
}

/** Counts by kind ("email", "card", "secret", or a custom pattern's name). */
export type ScrubFound = Record<string, number>;

export interface Scrubber {
  /** Text with secrets masked and personal data replaced; `found` (if given) is incremented per kind, and `onRule`
   *  hears each secret rule that matched (for Secret leaks). */
  text(s: string, found?: ScrubFound, onRule?: (rule: string) => void): string;
  /** The same over every string in a value (objects, arrays), up to 6 levels deep; secret keys are masked whole. */
  value<T>(v: T, found?: ScrubFound, onRule?: (rule: string) => void): T;
  /** Whether personal data is taken out at all (secrets always are). */
  readonly pii: boolean;
}

const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};

const ibanOk = (raw: string): boolean => {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
};

interface Rule { kind: string; re: RegExp; ok?: (m: string) => boolean }

/** In order: the longer, stricter shapes first, so a card number isn't half-eaten as a phone number. */
const PII_RULES: Record<PiiKind, Rule> = {
  // `@` or its URL encoding (%40): query strings and paths arrive encoded.
  email: { kind: 'email', re: /\b[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}\b/g },
  iban: { kind: 'iban', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g, ok: ibanOk },
  // Card networks start with 3-6; an unbroken run must be 15 or 16 digits (so a 13-digit ms timestamp isn't one).
  card: { kind: 'card', re: /\b[3-6]\d{2,3}(?:[ -]?\d){11,15}\b/g, ok: (m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && (/[ -]/.test(m) || d.length === 15 || d.length === 16) && luhn(d) && !/^(\d)\1+$/.test(d); } },
  ssn: { kind: 'ssn', re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
  phone: {
    kind: 'phone',
    // +972 54-123-4567, +1 (415) 555-0100, (415) 555-0100, 415-555-0100, 054-1234567 (a leading 0 and a 6-8 digit
    // number), 020 7946 0958
    re: /(?<![\w+.-])(?:(?:(?:\+|%2B)\d{1,3}[ .-]?)?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}[ .-]\d{3,4}(?:[ .-]\d{3,4})?\b|0\d{1,3}[ -]\d{6,8}\b|(?:\+|%2B)\d{8,15}\b)/gi,
    ok: (raw) => { const m = raw.replace(/^%2B/i, '+'); const d = m.replace(/\D/g, ''); return d.length >= 9 && d.length <= 15 && (/^\+/.test(m) || /\(/.test(m) || /\d[ .-]\d/.test(m)) && !/^\d{4}-\d{2}-\d{2}/.test(m) && !/^\d{1,2}[.:]\d{2}/.test(m) && !/^\d{4}[ -]\d{4}[ -]\d{4}/.test(m); },
  },
  ip: { kind: 'ip', re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, ok: (m) => !/^(?:0\.|127\.0\.0\.1$)/.test(m) },
};
const ORDER: PiiKind[] = ['email', 'iban', 'card', 'ssn', 'phone', 'ip'];

/** The form a value is tokenized in, so `Dana@Example.com` and `dana@example.com`, or `+972 54-123-4567` and
 *  `+972541234567`, get the same token (also used by the server to find a value typed into search). */
export function normalizePii(kind: PiiKind, value: string): string {
  const v = value.trim();
  if (kind === 'email') return v.replace(/%40/gi, '@').toLowerCase();
  if (kind === 'phone') { const p = v.replace(/^%2B/i, '+'); return (p.startsWith('+') ? '+' : '') + p.replace(/\D/g, ''); }
  return v;
}

/** Finds which kind a search term is (an email, phone number or IP address on its own), or null. */
export function piiKindOf(term: string): PiiKind | null {
  const t = term.trim();
  for (const k of ['email', 'ip', 'phone'] as PiiKind[]) {
    const r = PII_RULES[k];
    r.re.lastIndex = 0;
    const m = r.re.exec(t);
    if (m && m[0] === t && (!r.ok || r.ok(t))) return k;
  }
  return null;
}

function digitsAtLeast(s: string, n: number): boolean {
  let c = 0;
  for (let i = 0; i < s.length; i++) { const x = s.charCodeAt(i); if (x >= 48 && x <= 57 && ++c >= n) return true; }
  return false;
}

export function createScrubber(redactor: Redactor, opts: ScrubOptions | false = {}): Scrubber {
  const kinds = opts === false || opts.pii === false ? [] : opts.pii === undefined || opts.pii === true ? ORDER : ORDER.filter((k) => (opts.pii as PiiKind[]).includes(k));
  const rules: Rule[] = kinds.map((k) => PII_RULES[k]);
  for (const p of opts === false ? [] : opts.patterns ?? []) {
    rules.push({ kind: p.name, re: p.pattern.global ? p.pattern : new RegExp(p.pattern.source, `${p.pattern.flags}g`) });
  }
  const pseudo = opts === false ? undefined : opts.pseudonymize;
  const one = (text: string, r: Rule, found?: ScrubFound): string => {
    r.re.lastIndex = 0;
    return text.replace(r.re, (m) => {
      if (r.ok && !r.ok(m)) return m;
      if (found) found[r.kind] = (found[r.kind] ?? 0) + 1;
      if (pseudo && pseudo.kinds.includes(r.kind as PiiKind)) return `[${r.kind.toUpperCase()}:${pseudo.token(r.kind as PiiKind, normalizePii(r.kind as PiiKind, m))}]`;
      return `[${r.kind.toUpperCase()}]`;
    });
  };
  const card = rules.find((r) => r.kind === 'card');
  const text = (s: string, found?: ScrubFound, onRule?: (rule: string) => void): string => {
    if (!s) return s;
    // Fast path: personal data needs an @ (email) or at least 4 digits (the rest); most strings have neither.
    const maybePii = rules.length > 0 && (s.includes('@') || s.includes('%40') || digitsAtLeast(s, 4));
    // Card numbers first, so they read [CARD] rather than the secret rules' [REDACTED] (which still mask them when
    // personal data is left in).
    let out = card && maybePii ? one(s, card, found) : s;
    out = redactor.string(out, found || onRule ? (rule) => { if (found) { const k = rule === 'card' ? 'card' : 'secret'; found[k] = (found[k] ?? 0) + 1; } onRule?.(rule); } : undefined);
    if (!maybePii) return out;
    for (const r of rules) {
      if (r === card) continue;
      out = one(out, r, found);
    }
    return out;
  };
  const walk = (v: unknown, depth: number, found?: ScrubFound, onRule?: (rule: string) => void): unknown => {
    if (typeof v === 'string') return text(v, found, onRule);
    if (v == null || typeof v !== 'object' || depth > 6) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, found, onRule));
    // Secret keys (password, authorization…) first, masked whole; then the strings left.
    const masked = redactor.value(v as Record<string, unknown>, onRule) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(masked)) out[k] = walk(x, depth + 1, found, onRule);
    return out;
  };
  return { text, value: <T,>(v: T, found?: ScrubFound, onRule?: (rule: string) => void) => walk(v, 0, found, onRule) as T, pii: rules.length > 0 };
}
