// 0.33.1: what an attack looks like in ordinary requests: probes for files that shouldn't be there, input written to be
// run as code, and sign-in requests. Shared by the SDK, which sees the request as it came, and the server, which runs the
// same rules on data from OpenTelemetry apps. Pure functions, no dependencies.

import type { Injection } from './protocol';
export type { Injection, WireSecurity } from './protocol';

// ---------------------------------------------------------------- probes

const PROBES: Array<{ what: string; re: RegExp; /** A file nobody should be able to fetch, whatever answers it. */ file?: boolean }> = [
  { what: 'Environment file', file: true, re: /\/\.env(?:[._-][\w.-]*)?$/i },
  { what: 'Git repository', file: true, re: /\/\.(?:git|svn|hg)\/(?:config|head|index|entries|logs|refs|objects|wc\.db|hgrc)\b/i },
  { what: 'Cloud and SSH keys', file: true, re: /\/(?:\.aws\/(?:credentials|config)|\.ssh\/[\w.-]+|id_(?:rsa|dsa|ecdsa|ed25519)|\.docker\/config\.json|\.kube\/config|\.npmrc|\.git-credentials)$/i },
  { what: 'Server config', file: true, re: /\/(?:\.htpasswd|\.htaccess|web\.config|\.DS_Store|docker-compose\.ya?ml)$/i },
  { what: 'Backup or database dump', file: true, re: /\/(?:backup|dump|database|db|site|www|sql|data)[\w.-]*\.(?:sql|zip|tar|tgz|gz|rar|7z|bak)(?:\.gz)?$/i },
  { what: 'WordPress', re: /\/(?:wp-(?:admin|login\.php|content\/plugins|includes|config)|wordpress|xmlrpc\.php)\b/i },
  { what: 'Database admin tool', re: /\/(?:phpmyadmin|pma|myadmin|adminer(?:-[\d.]+)?(?:\.php)?|mysqladmin)\b/i },
  { what: 'PHP', re: /\/(?:vendor\/phpunit|cgi-bin|phpinfo|_ignition|telescope)\b|\.php\d?$/i },
  { what: 'Admin consoles and devices', re: /\/(?:actuator\/(?:env|heapdump|gateway)|server-status|solr\/admin|manager\/html|HNAP1|boaform|GponForm|owa\/auth|jenkins\/login|geoserver)\b/i },
];

/** What a path probes for, or null. `status`: a real PHP or WordPress app answers these itself, so only refusals count. */
export function probeOf(path: string, status: number | null): { what: string; file: boolean } | null {
  if (!path || path.length < 4) return null;
  const p = decode(path);
  for (const r of PROBES) {
    if (!r.re.test(p)) continue;
    if (!r.file && (status === null || status < 400)) return null;
    return { what: r.what, file: !!r.file };
  }
  return null;
}

// ---------------------------------------------------------------- input written to be run

const INJECTIONS: Array<{ rule: string; re: RegExp }> = [
  { rule: 'SQL injection', re: /\bunion\b[\s(]+(?:all\s+)?\bselect\b/i },
  // Always true: ' or '1'='1, 1 or 1=1.
  { rule: 'SQL injection', re: /(?:['"`)]|\b\d+)\s*(?:or|and|\|\||&&)\s*(['"]?)(\w{1,20})\1\s*=\s*\1\2\b/i },
  { rule: 'SQL injection', re: /;\s*(?:drop|truncate|alter)\s+(?:table|database|schema)\b|['")]\s*;\s*(?:delete\s+from|insert\s+into|update\s+\w+\s+set|exec(?:ute)?\b|shutdown\b)/i },
  { rule: 'SQL injection', re: /\b(?:pg_sleep|sleep|benchmark)\s*\(\s*\d|\bwaitfor\s+delay\s*['"]|\bdbms_pipe\.receive_message|\bxp_cmdshell\b|\b(?:extractvalue|updatexml)\s*\(/i },
  { rule: 'SQL injection', re: /\binformation_schema\.\w|\bpg_catalog\.\w|\bsqlite_master\b|\bsys\.(?:tables|objects|databases)\b/i },
  { rule: 'SQL injection', re: /['"]\s*(?:--|#|\/\*)\s*[-+]?\s*$/ },
  { rule: 'Script injection (XSS)', re: /<\s*script\b|<[a-z][^>]{0,200}\son[a-z]{3,20}\s*=|^\s*javascript:\s*\S/i },
  { rule: 'Path traversal', re: /(?:\.\.[\\/]){2,}|\/etc\/(?:passwd|shadow)\b|\b(?:boot|win)\.ini$|\/proc\/self\// },
  { rule: 'Command injection', re: /(?:;|\||&&|`|\$\()\s*(?:cat\s+[\/.]|wget\s+\S|curl\s+\S|bash\s+-|nc\s+-|powershell\b|whoami\b|id\s*(?:[;|)`]|$)|uname\s+-)/i },
  { rule: 'Log4Shell', re: /\$\{\s*(?:jndi|lower|upper|env|\$\{|::-)[^}]{0,40}:/i },
  { rule: 'Template injection', re: /(?:\{\{|\$\{|<%=)\s*\d{1,6}\s*\*\s*\d{1,6}\s*(?:\}\}|\}|%>)/ },
  { rule: 'Cloud metadata request (SSRF)', re: /\b169\.254\.169\.254\b|\bmetadata\.google\.internal\b/i },
];
/** An operator where a plain value belongs: password[$ne]=x. Only on sign-in style fields: APIs do use price[$gt]. */
const NOSQL_KEY = /(?:pass(?:word|wd)?|user(?:name)?|email|login|token|code|otp)\]?\[\$(?:ne|gt|gte|regex|exists|nin|where)\]|\[\$where\]/i;
const NOSQL_BODY = /"(?:pass(?:word|wd)?|user(?:name)?|email|login|token|code|otp)"\s*:\s*\{\s*"\$(?:ne|gt|gte|regex|exists|nin|where)"|"\$where"\s*:/i;
// Nothing above matches a value without one of these: most values stop here.
const WORTH = /['"`<;|$({\\]|\.\.|--|&&|\/etc\/|\/proc\/|union|javascript:|169\.254|metadata\.|sqlite_master|information_schema|pg_catalog|sys\.|\b(?:or|and)\b|\.ini$/i;

const MAX = 2000;

/** Undoes URL encoding, twice (a common way around filters); text that isn't encoded comes back as it is. */
export function decode(s: string): string {
  let out = s;
  for (let i = 0; i < 2 && out.includes('%'); i++) {
    try { out = decodeURIComponent(out); } catch { out = out.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))); break; }
  }
  return out;
}

const around = (text: string, at: number): string => {
  const from = Math.max(0, at - 40);
  return `${from ? '…' : ''}${text.slice(from, from + 160)}${text.length > from + 160 ? '…' : ''}`;
};

function matchValue(value: string, where: string): Injection | null {
  const v = value.length > MAX ? value.slice(0, MAX) : value;
  if (!WORTH.test(v)) return null;
  for (const r of INJECTIONS) {
    const m = r.re.exec(v);
    if (m) return { rule: r.rule, where, sample: around(v, m.index) };
  }
  return null;
}

/** The names and decoded values of a query string. */
export function queryPairs(query: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const part of query.slice(0, 8000).split('&').slice(0, 100)) {
    const i = part.indexOf('=');
    const k = decode((i < 0 ? part : part.slice(0, i)).replace(/\+/g, ' '));
    out.push([k, i < 0 ? '' : decode(part.slice(i + 1).replace(/\+/g, ' '))]);
  }
  return out;
}

/** The first thing in a request that is written to be run rather than read: query string, path, and the body when there is one. */
export function injectionOf(r: { path?: string | null; query?: string | null; body?: string | null }): Injection | null {
  if (r.query) {
    for (const [k, v] of queryPairs(r.query)) {
      if (NOSQL_KEY.test(k)) return { rule: 'NoSQL injection', where: `query ${k.slice(0, 60)}`, sample: `${k}=${v}`.slice(0, 160) };
      const hit = matchValue(v, `query ${k.slice(0, 60)}`) ?? matchValue(k, 'query');
      if (hit) return hit;
    }
  }
  if (r.path && r.path.length > 3) { const hit = matchValue(decode(r.path), 'path'); if (hit) return hit; }
  if (r.body) {
    const b = r.body.slice(0, 8192);
    const m = NOSQL_BODY.exec(b);
    if (m) return { rule: 'NoSQL injection', where: 'body', sample: around(b, m.index) };
    // Each string of a JSON body by itself, so a quote that belongs to the JSON never counts as part of a value.
    let json: unknown;
    try { json = JSON.parse(b); } catch { return matchValue(b, 'body'); }
    let left = 200;
    const walk = (x: unknown, name: string): Injection | null => {
      if (left-- <= 0) return null;
      if (typeof x === 'string') return matchValue(x, name ? `body ${name}` : 'body');
      if (!x || typeof x !== 'object') return null;
      for (const [k, y] of Object.entries(x)) { const hit = walk(y, Array.isArray(x) ? name : k.slice(0, 60)); if (hit) return hit; }
      return null;
    };
    return walk(json, '');
  }
  return null;
}

/** A value with a quote in it: harmless by itself (O'Brien), and a hole when the query it went into then breaks. */
export function hasQuote(r: { query?: string | null; params?: Record<string, unknown> | null }): boolean {
  if (r.query && queryPairs(r.query).some(([, v]) => /['"]/.test(v))) return true;
  return Object.values(r.params ?? {}).some((v) => /['"]/.test(decode(String(v))));
}

/** A database refusing a statement because its text is broken, as Postgres, MySQL, SQL Server and SQLite word it. */
export const BROKEN_SQL = /syntax error|unterminated quoted|unclosed quotation|incorrect syntax near|error in your sql syntax|unrecognized token|quoted string not properly terminated/i;

// ---------------------------------------------------------------- sign-ins

const SIGN_IN = /^(?:log[-_]?in|sign[-_]?in|authenticate|auth|sessions?|token|credentials)$/i;
const SIGN_IN_WITH = /^(?:email|username|password|local|credentials)$/i;
const NAMED = /^(?:log[-_]?in|sign[-_]?in|callback)$/i;

/** Is this a sign-in request? POST to a path that ends like one (`/auth/login`, `/api/auth/sign-in/email`, `auth.login`). */
export function isSignIn(method: string | null, path: string | null, extra: string[] = []): boolean {
  if (!path) return false;
  const m = (method ?? '').toUpperCase();
  if (extra.some((x) => { const [a, b] = x.includes(' ') ? x.split(/\s+/, 2) : ['', x]; return b === path && (!a || a.toUpperCase() === m); })) return true;
  if (m !== 'POST' && m !== 'TRPC' && m !== 'MUTATION') return false;
  const seg = path.split('?')[0].split(/[/.]/).filter(Boolean);
  const last = seg[seg.length - 1] ?? '', before = seg[seg.length - 2] ?? '';
  return SIGN_IN.test(last) || (SIGN_IN_WITH.test(last) && NAMED.test(before));
}
export const signInFailed = (status: number | null): boolean => status === 401 || status === 403 || status === 423 || status === 429;
export const signInOk = (status: number | null): boolean => status !== null && status >= 200 && status < 400;
