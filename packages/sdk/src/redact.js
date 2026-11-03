'use strict';

const DEFAULT_KEYS = [
  'authorization', 'cookie', 'set-cookie', 'password', 'passwd', 'pwd', 'secret', 'token',
  'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey', 'x-api-key', 'client_secret',
  'private_key', 'credit_card', 'card_number', 'cvv', 'ssn', 'x-tracebeam-key',
];

const DEFAULT_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, // JWT
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(password|passwd|secret|token|api[_-]?key)=([^&\s"']+)/gi,
  /\b(?:\d[ -]?){13,19}\b/g, // card numbers
];

function createRedactor(opts = {}) {
  if (opts === false || opts.enabled === false) {
    return { string: (s) => s, value: (v) => v };
  }
  const replacement = opts.replacement || '[REDACTED]';
  const keys = new Set([...(opts.useDefaultPatterns === false ? [] : DEFAULT_KEYS), ...(opts.keys || [])].map((k) => k.toLowerCase()));
  const patterns = [...(opts.useDefaultPatterns === false ? [] : DEFAULT_PATTERNS), ...(opts.patterns || [])];

  const string = (s) => {
    if (typeof s !== 'string' || !s) return s;
    let out = s;
    for (const p of patterns) {
      p.lastIndex = 0;
      out = out.replace(p, (m, k) => (typeof k === 'string' && /=/.test(m) && !/^\d/.test(m) ? `${k}=${replacement}` : replacement));
    }
    return out;
  };

  const value = (v, depth = 0) => {
    if (v == null) return v;
    if (typeof v === 'string') return string(v);
    if (typeof v !== 'object') return v;
    if (depth > 6) return '[depth]';
    if (Array.isArray(v)) return v.slice(0, 100).map((x) => value(x, depth + 1));
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = keys.has(k.toLowerCase()) ? replacement : value(val, depth + 1);
    }
    return out;
  };

  return { string, value };
}

module.exports = { createRedactor };
