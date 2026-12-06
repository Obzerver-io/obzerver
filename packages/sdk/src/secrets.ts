// Secret detection, shared by the SDK (redact before anything leaves the process, and report that it
// happened) and the server (a safety net for SDKs with redaction off, or text that slipped past it).
// Nothing here ever returns or stores the secret itself: only which rule matched.

export type SecretRuleId =
  | 'private_key' | 'db_url' | 'bearer' | 'jwt' | 'aws_key' | 'github_token' | 'stripe_key' | 'slack_token'
  | 'google_api_key' | 'anthropic_key' | 'openai_key' | 'password' | 'secret' | 'card';

export interface SecretRule {
  id: SecretRuleId;
  label: string;
  re: RegExp;
  /** Capture group holding the secret; the rest of the match (e.g. `password=`) is kept. 0 = the whole match. */
  value: number;
  /** Rejects matches that only look like a secret (placeholders, short numbers, non-card digit runs). */
  valid?: (secret: string) => boolean;
}

const PLACEHOLDER = /^(\[?redacted\]?|\*+|x+|null|undefined|none|true|false|<[^>]*>?|\$\{[^}]*\}?|%s|\?+|-+|\.+)$/i;
const realValue = (min: number) => (v: string) => v.length >= min && !PLACEHOLDER.test(v);

/** Luhn checksum plus a known card prefix, so timestamps and ids don't count as card numbers. */
function isCard(raw: string): boolean {
  const d = raw.replace(/[ -]/g, '');
  if (d.length < 13 || d.length > 19 || !/^(4|5[1-5]|2[2-7]|3[47]|6011|65)/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const KV = (keys: string) => new RegExp(`((?:["']?)\\b(?:${keys})\\b(?:["']?)\\s*[:=]\\s*["']?)([^"'\\s,;&}\\]]+)`, 'gi');

export const SECRET_RULES: SecretRule[] = [
  { id: 'private_key', label: 'Private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, value: 0 },
  { id: 'db_url', label: 'Password in a connection string', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/gi, value: 2, valid: realValue(3) },
  { id: 'bearer', label: 'Bearer token', re: /(\bBearer\s+)([A-Za-z0-9\-._~+/]{8,}=*)/g, value: 2 },
  { id: 'jwt', label: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, value: 0 },
  { id: 'aws_key', label: 'AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, value: 0 },
  { id: 'github_token', label: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g, value: 0 },
  { id: 'stripe_key', label: 'Stripe key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, value: 0 },
  { id: 'slack_token', label: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, value: 0 },
  // 0.23.0: LLM provider keys, the secret most likely to be pasted into a prompt (Anthropic's first: it starts sk-).
  { id: 'anthropic_key', label: 'Anthropic API key', re: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{40,}\b/g, value: 0 },
  { id: 'openai_key', label: 'OpenAI API key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}\b|\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}\b/g, value: 0 },
  { id: 'google_api_key', label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, value: 0 },
  // `password=…`, `password: …`, `"password":"…"` (also inside JSON that was turned into a string).
  { id: 'password', label: 'Password', re: KV('password|passwd|pwd|passphrase'), value: 2, valid: realValue(3) },
  { id: 'secret', label: 'Secret or API key', re: KV('secret|client_secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key'), value: 2, valid: realValue(8) },
  { id: 'card', label: 'Card number', re: /\b(?:\d[ -]?){12,18}\d\b/g, value: 0, valid: isCard },
];

export const SECRET_LABELS: Record<string, string> = Object.fromEntries(SECRET_RULES.map((r) => [r.id, r.label]));

/** Object keys whose value is always a secret, and the rule they count as. */
export const SECRET_KEYS: Record<string, SecretRuleId> = {
  password: 'password', passwd: 'password', pwd: 'password', passphrase: 'password',
  secret: 'secret', token: 'secret', access_token: 'secret', refresh_token: 'secret', id_token: 'secret', api_key: 'secret', apikey: 'secret',
  'x-api-key': 'secret', client_secret: 'secret', private_key: 'private_key', authorization: 'bearer', cookie: 'secret', 'set-cookie': 'secret',
  credit_card: 'card', card_number: 'card', cvv: 'card', ssn: 'secret', 'x-obzerver-key': 'secret',
};

/**
 * Replaces every secret in `s` with `replacement` and reports each rule that matched (not the value).
 * Rules run in order, so a password inside a connection string counts once.
 */
export function scanSecrets(s: string, replacement = '[REDACTED]', onFind?: (rule: SecretRuleId) => void, rules: SecretRule[] = SECRET_RULES): string {
  if (typeof s !== 'string' || !s) return s;
  let out = s;
  for (const r of rules) {
    r.re.lastIndex = 0;
    out = out.replace(r.re, (m: string, ...groups: unknown[]) => {
      const secret = r.value ? String(groups[r.value - 1] ?? '') : m;
      if (secret === replacement || (r.valid && !r.valid(secret))) return m;
      onFind?.(r.id);
      return r.value ? m.replace(secret, replacement) : replacement;
    });
  }
  return out;
}

/** Whether a value under a secret key is a real value (not empty or a placeholder). */
export const isRealSecretValue = (v: unknown): boolean => v != null && v !== '' && !(typeof v === 'string' && PLACEHOLDER.test(v.trim()));
