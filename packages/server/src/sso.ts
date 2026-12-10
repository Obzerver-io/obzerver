// 0.27.3: sign in with Google, Microsoft, GitHub or any OpenID Connect provider.
//
// The flow is the standard authorization-code flow with PKCE, a one-time `state` and (for OIDC) a `nonce`:
//   1. /api/auth/sso/:id/start sends the browser to the provider with a fresh state, nonce and code challenge.
//   2. The provider sends it back to /api/auth/sso/:id/callback with a code; the server swaps the code for tokens over
//      TLS with its client secret, and reads who the person is.
// The ID token comes straight from the provider's token endpoint over TLS, so (as OpenID Connect allows for this flow)
// its issuer, audience, expiry and nonce are checked rather than its signature.
//
// Who may sign in is decided in server.ts: an account linked to this provider's person; else an account with the same
// *verified* email; else a pending invite; else an email domain the owner lets join.
import crypto from 'node:crypto';
import type { Db } from './db.js';
import { getSetting, setSetting } from './db.js';
import { isRole, type Role } from './permissions.js';

export type SsoKind = 'google' | 'microsoft' | 'github' | 'oidc';
export const SSO_KINDS: SsoKind[] = ['google', 'microsoft', 'github', 'oidc'];
export const KIND_NAME: Record<SsoKind, string> = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub', oidc: 'OpenID Connect' };

export interface SsoProvider {
  id: string; kind: SsoKind; name: string; clientId: string; clientSecret: string;
  /** oidc: the issuer URL (its /.well-known/openid-configuration is read). */
  issuer?: string;
  /** microsoft: 'common' (work, school and personal accounts), 'organizations', 'consumers', or a tenant id. */
  tenant?: string;
  enabled: boolean;
}
export interface SsoJoin { domains: string[]; role: Exclude<Role, 'owner'> }
export interface SsoSettings { providers: SsoProvider[]; join: SsoJoin }

export interface Endpoints { authorize: string; token: string; issuer?: string; userinfo?: string; api?: string }
/** Test and self-hosted overrides of the built-in endpoints, per kind. */
export type EndpointOverrides = Partial<Record<SsoKind, Partial<Endpoints>>>;

/** Microsoft's tenant for personal accounts: their emails are verified by Microsoft. */
export const MSA_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

/** Mail services where anyone can get an address: a domain join on these would let in anybody. */
export const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'yandex.com', 'mail.com', 'zoho.com', 'walla.co.il', 'users.noreply.github.com']);

export class SsoError extends Error {}

// ---------------------------------------------------------------- settings (server-wide, in the root database)

export function ssoSettings(db: Db): SsoSettings {
  let providers: SsoProvider[] = [];
  let join: SsoJoin = { domains: [], role: 'member' };
  try { providers = JSON.parse(getSetting(db, 'sso_providers') || '[]'); } catch { /* none */ }
  try { const j = JSON.parse(getSetting(db, 'sso_join') || 'null'); if (j) join = { domains: Array.isArray(j.domains) ? j.domains : [], role: isRole(j.role) && j.role !== 'owner' ? j.role : 'member' }; } catch { /* none */ }
  return { providers, join };
}
export function saveProviders(db: Db, providers: SsoProvider[]): void { setSetting(db, 'sso_providers', JSON.stringify(providers)); }
export function saveJoin(db: Db, join: SsoJoin): void { setSetting(db, 'sso_join', JSON.stringify(join)); }

/** Checks and tidies a provider from the settings form. `prev`: the stored one, whose secret a masked value keeps. */
export function cleanProvider(input: Record<string, unknown>, prev: SsoProvider | null, taken: string[]): SsoProvider {
  const kind = (prev?.kind ?? input.kind) as SsoKind;
  if (!SSO_KINDS.includes(kind)) throw new SsoError(`Pick one of ${SSO_KINDS.join(', ')}.`);
  const clientId = String(input.clientId ?? prev?.clientId ?? '').trim();
  const rawSecret = String(input.clientSecret ?? '').trim();
  const clientSecret = !rawSecret || rawSecret.includes('••••') ? prev?.clientSecret ?? '' : rawSecret;
  if (!clientId) throw new SsoError('Enter the client ID from the provider.');
  if (!clientSecret) throw new SsoError('Enter the client secret from the provider.');
  const out: SsoProvider = {
    id: prev?.id ?? nextId(kind, taken), kind, clientId, clientSecret,
    name: String(input.name ?? prev?.name ?? '').trim().slice(0, 40) || KIND_NAME[kind],
    enabled: input.enabled === undefined ? prev?.enabled ?? true : !!input.enabled,
  };
  if (kind === 'oidc') {
    const issuer = String(input.issuer ?? prev?.issuer ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+/.test(issuer)) throw new SsoError('Enter the issuer URL, for example https://login.example.com.');
    if (issuer.startsWith('http:') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(issuer)) throw new SsoError('The issuer must use https.');
    out.issuer = issuer;
  }
  if (kind === 'microsoft') {
    const tenant = String(input.tenant ?? prev?.tenant ?? 'common').trim() || 'common';
    if (!/^(common|organizations|consumers|[0-9a-f-]{36}|[a-z0-9-]+(\.[a-z0-9-]+)+)$/i.test(tenant)) throw new SsoError('Tenant: common, organizations, consumers, a tenant ID or a domain.');
    out.tenant = tenant;
  }
  return out;
}
function nextId(kind: SsoKind, taken: string[]): string {
  if (kind !== 'oidc' && !taken.includes(kind)) return kind;
  for (let i = 1; ; i++) if (!taken.includes(`${kind}-${i}`)) return `${kind}-${i}`;
}

export function cleanJoin(input: Record<string, unknown>): SsoJoin {
  const raw = Array.isArray(input.domains) ? input.domains : String(input.domains ?? '').split(/[\s,]+/);
  const domains = [...new Set(raw.map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  for (const d of domains) {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new SsoError(`"${d}" isn't a domain, like acme.com.`);
    if (PUBLIC_DOMAINS.has(d)) throw new SsoError(`Anyone can get an address at ${d}: invite those people instead.`);
  }
  const role = input.role ?? 'member';
  if (!isRole(role) || role === 'owner') throw new SsoError('People who join get admin, member or viewer.');
  return { domains, role };
}

/** What the dashboard is shown: the secret masked. */
export const publicProvider = (p: SsoProvider) => ({ ...p, clientSecret: p.clientSecret ? `${p.clientSecret.slice(0, 4)}••••` : '' });

// ---------------------------------------------------------------- endpoints

const discovered = new Map<string, { at: number; e: Endpoints }>();

export async function endpointsOf(p: SsoProvider, overrides: EndpointOverrides = {}): Promise<Endpoints> {
  const o = overrides[p.kind] ?? {};
  if (p.kind === 'google') return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', issuer: 'https://accounts.google.com', ...o };
  if (p.kind === 'microsoft') {
    const base = `https://login.microsoftonline.com/${encodeURIComponent(p.tenant || 'common')}/oauth2/v2.0`;
    return { authorize: `${base}/authorize`, token: `${base}/token`, ...o };
  }
  if (p.kind === 'github') return { authorize: 'https://github.com/login/oauth/authorize', token: 'https://github.com/login/oauth/access_token', api: 'https://api.github.com', ...o };
  const issuer = p.issuer!;
  const hit = discovered.get(issuer);
  if (hit && Date.now() - hit.at < 3600e3) return { ...hit.e, ...o };
  const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (!r?.ok) throw new SsoError(`Couldn't read ${issuer}/.well-known/openid-configuration.`);
  const d = (await r.json()) as Record<string, string>;
  if (!d.authorization_endpoint || !d.token_endpoint) throw new SsoError(`${issuer} doesn't look like an OpenID Connect provider.`);
  const e = { authorize: d.authorization_endpoint, token: d.token_endpoint, issuer: d.issuer || issuer, userinfo: d.userinfo_endpoint };
  discovered.set(issuer, { at: Date.now(), e });
  return { ...e, ...o };
}

// ---------------------------------------------------------------- the flow

export interface Person { subject: string; email: string | null; emailVerified: boolean; name: string; why?: string }
interface Pending { provider: string; verifier: string; nonce: string; linkUser: number | null; expires: number }

const b64url = (b: Buffer) => b.toString('base64url');
const STATE_MINUTES = 10;

export class SsoFlows {
  private pending = new Map<string, Pending>();
  constructor(private overrides: EndpointOverrides = {}) {}

  async start(p: SsoProvider, redirectUri: string, linkUser: number | null = null, now = Date.now()): Promise<string> {
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    if (this.pending.size > 5000) throw new SsoError('Too many sign-ins in progress. Try again in a few minutes.');
    const e = await endpointsOf(p, this.overrides);
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(32));
    const nonce = b64url(crypto.randomBytes(16));
    this.pending.set(state, { provider: p.id, verifier, nonce, linkUser, expires: now + STATE_MINUTES * 60e3 });
    const q = new URLSearchParams({
      client_id: p.clientId, redirect_uri: redirectUri, response_type: 'code', state,
      scope: p.kind === 'github' ? 'read:user user:email' : 'openid email profile',
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    });
    if (p.kind !== 'github') q.set('nonce', nonce);
    if (p.kind === 'google' || p.kind === 'microsoft') q.set('prompt', 'select_account');
    return `${e.authorize}?${q}`;
  }

  /** The state a callback carries: used up whether or not the rest works. */
  take(state: string, providerId: string, now = Date.now()): Pending {
    const s = this.pending.get(state);
    this.pending.delete(state);
    if (!s || s.provider !== providerId || s.expires < now) throw new SsoError('This sign-in took too long or was already used. Try again.');
    return s;
  }

  async finish(p: SsoProvider, code: string, s: Pending, redirectUri: string, now = Date.now()): Promise<Person> {
    const e = await endpointsOf(p, this.overrides);
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: p.clientId, client_secret: p.clientSecret, code_verifier: s.verifier });
    const r = await fetch(e.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body, signal: AbortSignal.timeout(10000) }).catch(() => null);
    const tok = r ? ((await r.json().catch(() => ({}))) as Record<string, string>) : {};
    if (!r?.ok || tok.error || !(tok.id_token || tok.access_token)) {
      throw new SsoError(`${p.name} refused the sign-in${tok.error_description || tok.error ? `: ${tok.error_description || tok.error}` : ''}. Check the client ID, secret and redirect URL.`);
    }
    if (p.kind === 'github') return github(e, tok.access_token);
    if (!tok.id_token) throw new SsoError(`${p.name} sent no ID token.`);
    const c = claimsOf(tok.id_token);
    // Who issued it, for whom, until when, and for this sign-in.
    const iss = String(c.iss ?? '');
    if (p.kind === 'microsoft') {
      if (!/^[0-9a-f-]{36}$/.test(String(c.tid)) || iss !== `https://login.microsoftonline.com/${c.tid}/v2.0`) throw new SsoError('The token is not from Microsoft.');
      if (/^[0-9a-f-]{36}$/i.test(p.tenant ?? '') && c.tid !== p.tenant!.toLowerCase()) throw new SsoError('That Microsoft account belongs to another organization.');
    } else if (iss !== e.issuer && !(p.kind === 'google' && iss === 'accounts.google.com')) throw new SsoError(`The token is not from ${p.name}.`);
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!aud.includes(p.clientId)) throw new SsoError('The token was made for another application.');
    if (typeof c.exp !== 'number' || c.exp * 1000 < now - 60e3) throw new SsoError('The token has expired. Try again.');
    if (c.nonce !== s.nonce) throw new SsoError('The token is not for this sign-in. Try again.');
    if (!c.sub) throw new SsoError('The token names no one.');

    let email = typeof c.email === 'string' ? c.email : null;
    let verified = c.email_verified === true || c.email_verified === 'true';
    let why: string | undefined;
    if (p.kind === 'microsoft') {
      // Microsoft's email claim can be set by a tenant's admins, so it counts only for personal accounts (verified by
      // Microsoft) or when the app asks for xms_edov (the tenant owns the email's domain).
      email ||= typeof c.preferred_username === 'string' && c.preferred_username.includes('@') ? c.preferred_username : null;
      verified = c.tid === MSA_TENANT || c.xms_edov === true || c.xms_edov === 'true' || c.xms_edov === 1;
      if (!verified) why = 'Microsoft didn\'t confirm this work email: add the optional claim xms_edov to the app (docs/sign-in.md).';
    } else if (!email && e.userinfo && tok.access_token) {
      const u = await fetch(e.userinfo, { headers: { authorization: `Bearer ${tok.access_token}` }, signal: AbortSignal.timeout(10000) }).then((x) => (x.ok ? x.json() : {})).catch(() => ({})) as Record<string, unknown>;
      if (u.sub === c.sub && typeof u.email === 'string') { email = u.email; verified = u.email_verified === true; }
    }
    const name = String(c.name ?? [c.given_name, c.family_name].filter(Boolean).join(' ') ?? '').trim();
    return { subject: `${p.kind === 'microsoft' ? `${c.tid}:` : ''}${c.sub}`, email: email?.trim().toLowerCase() ?? null, emailVerified: !!email && verified, name, why };
  }
}

/** The claims of a JWT (not its signature: see the top of this file). */
export function claimsOf(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1];
  if (!part) throw new SsoError('The ID token is malformed.');
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>; } catch { throw new SsoError('The ID token is malformed.'); }
}

async function github(e: Endpoints, token: string): Promise<Person> {
  const get = async (path: string) => {
    const r = await fetch(`${e.api}${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'obzerver' }, signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (!r?.ok) throw new SsoError('GitHub didn\'t say who you are. Try again.');
    return r.json() as Promise<unknown>;
  };
  const user = (await get('/user')) as { id?: number; login?: string; name?: string | null };
  if (!user.id) throw new SsoError('GitHub didn\'t say who you are. Try again.');
  // The primary email, and only if GitHub verified it.
  const emails = (await get('/user/emails')) as { email: string; primary: boolean; verified: boolean }[];
  const primary = Array.isArray(emails) ? emails.find((m) => m.primary) : undefined;
  return {
    subject: String(user.id), email: primary?.email.toLowerCase() ?? null, emailVerified: !!primary?.verified, name: (user.name || user.login || '').trim(),
    why: primary && !primary.verified ? 'Verify your primary email on GitHub first.' : undefined,
  };
}
