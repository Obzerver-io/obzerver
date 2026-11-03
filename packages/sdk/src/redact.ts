export interface RedactionOptions {
  enabled?: boolean;
  useDefaultPatterns?: boolean;
  keys?: string[];
  patterns?: RegExp[];
  replacement?: string;
}

export interface Redactor {
  string(s: string): string;
  value<T>(v: T): T;
}

const DEFAULT_KEYS = [
  'authorization', 'cookie', 'set-cookie', 'password', 'passwd', 'pwd', 'secret', 'token',
  'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'x-api-key', 'client_secret',
  'private_key', 'credit_card', 'card_number', 'cvv', 'ssn', 'x-tracebeam-key',
];

const DEFAULT_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, // JWT
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(password|passwd|secret|token|api[_-]?key)=([^&\s"']+)/gi,
  /\b(?:\d[ -]?){13,19}\b/g, // card numbers
];

export function createRedactor(opts: RedactionOptions | false = {}): Redactor {
  if (opts === false || opts.enabled === false) {
    return { string: (s) => s, value: (v) => v };
  }
  const replacement = opts.replacement || '[REDACTED]';
  const defaults = opts.useDefaultPatterns !== false;
  const keys = new Set([...(defaults ? DEFAULT_KEYS : []), ...(opts.keys || [])].map((k) => k.toLowerCase()));
  const patterns = [...(defaults ? DEFAULT_PATTERNS : []), ...(opts.patterns || [])];

  const string = (s: string): string => {
    if (typeof s !== 'string' || !s) return s;
    let out = s;
    for (const p of patterns) {
      p.lastIndex = 0;
      out = out.replace(p, (m: string, k?: unknown) => (typeof k === 'string' && m.includes('=') && !/^\d/.test(m) ? `${k}=${replacement}` : replacement));
    }
    return out;
  };

  const walk = (v: unknown, depth: number): unknown => {
    if (v == null) return v;
    if (typeof v === 'string') return string(v);
    if (typeof v !== 'object') return v;
    if (depth > 6) return '[depth]';
    if (Array.isArray(v)) return v.slice(0, 100).map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = keys.has(k.toLowerCase()) ? replacement : walk(val, depth + 1);
    }
    return out;
  };

  return { string, value: <T,>(v: T): T => walk(v, 0) as T };
}
