// 0.27.0: accounts. People sign in with their own email and password instead of one shared dashboard password.
//   - Passwords: scrypt with a random salt per user (built into Node; nothing to install).
//   - Sessions: a random token in an HttpOnly cookie; only its SHA-256 is stored, so a copy of the database can't be used
//     to sign in. Each one is listed (browser, address, last seen) and can be revoked.
//   - Invites and password resets: single-use links with an expiry, stored as hashes too. Sent by email when SMTP is
//     configured; otherwise (and always) the link is shown to whoever created it, to pass on.
//   - The first account (the owner) is created by whoever opens a fresh server; on a server that had a dashboard password,
//     only by someone who knows it. From then on that password no longer signs anyone in.
// Sign-in with Google, Microsoft, GitHub or any OIDC provider (0.27.3): an account can have identities from them
// (provider + the provider's id for the person), with or without a password.
// Roles (0.27.1): an account-wide role (owner, or the default for every project), and optionally a different one per
// project (see permissions.ts).
import crypto from 'node:crypto';
import type { Db } from './db.js';
import { isProjectRole, type ProjectRole, type Role } from './permissions.js';

export type { Role, ProjectRole };
export interface User { id: number; email: string; name: string; role: Role; created: number; lastLogin: number | null; disabled: boolean; projects: Record<string, ProjectRole>; password: boolean; signIns: string[] }
/** 0.27.4: a personal MCP token. It acts as its person, with their role, in any project they can see. */
export interface PersonalToken { id: number; name: string; prefix: string; created: number; lastUsed: number | null; lastProject: string | null }
export const PAT_PREFIX = 'obz_pat_';
export interface Identity { id: number; provider: string; email: string | null; created: number; lastUsed: number | null }
export interface SessionInfo { id: string; created: number; lastSeen: number; expires: number; userAgent: string | null; ip: string | null; current: boolean }
export interface Invite { id: number; email: string; role: Role; created: number; expires: number; createdBy: string | null }

export const SESSION_DAYS = 30;
export const INVITE_DAYS = 7;
export const RESET_HOURS = 24;
export const MIN_PASSWORD = 10;

export const ACCOUNTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, pw_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member', created INTEGER NOT NULL, last_login INTEGER, disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  expires INTEGER NOT NULL, user_agent TEXT, ip TEXT
);
CREATE INDEX IF NOT EXISTS user_sessions_user ON user_sessions(user_id);
CREATE TABLE IF NOT EXISTS project_roles (
  user_id INTEGER NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (user_id, project)
);
CREATE TABLE IF NOT EXISTS user_identities (
  id INTEGER PRIMARY KEY, provider TEXT NOT NULL, subject TEXT NOT NULL, user_id INTEGER NOT NULL, email TEXT,
  created INTEGER NOT NULL, last_used INTEGER, UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user ON user_identities(user_id);
CREATE TABLE IF NOT EXISTS personal_tokens (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL,
  created INTEGER NOT NULL, last_used INTEGER, last_project TEXT
);
CREATE INDEX IF NOT EXISTS personal_tokens_user ON personal_tokens(user_id);
CREATE TABLE IF NOT EXISTS user_tokens (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, email TEXT, user_id INTEGER, role TEXT,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, used INTEGER, created_by INTEGER
);
`;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const SCRYPT = { N: 16384, r: 8, p: 1, len: 64 };

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** A password people can live with: long enough, and not the email or an obvious one. Null when fine. */
export function passwordProblem(pw: string, email = ''): string | null {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw.length > 200) return 'Use at most 200 characters.';
  const low = pw.toLowerCase();
  if (email && low.includes(email.toLowerCase().split('@')[0]) && email.split('@')[0].length >= 4) return "Don't use your email in the password.";
  if (/^(.)\1+$/.test(pw) || /^(password|obzerver|1234567890|qwertyuiop)/i.test(pw)) return 'Choose a password that is harder to guess.';
  return null;
}

const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
export class AccountError extends Error { constructor(message: string, public status = 400) { super(message); } }

type Row = { id: number; email: string; name: string; pw_hash: string; role: Role; created: number; last_login: number | null; disabled: number };

export class Accounts {
  constructor(private db: Db) { db.exec(ACCOUNTS_SCHEMA); }

  private toUser(r: Row): User {
    const projects: Record<string, ProjectRole> = {};
    // Owners have every project; a per-project role left from before they became owner is kept but unused.
    if (r.role !== 'owner') for (const p of this.db.all<{ project: string; role: string }>('SELECT project, role FROM project_roles WHERE user_id = ?', r.id)) if (isProjectRole(p.role)) projects[p.project] = p.role;
    const signIns = this.db.all<{ provider: string }>('SELECT DISTINCT provider FROM user_identities WHERE user_id = ? ORDER BY provider', r.id).map((x) => x.provider);
    return { id: r.id, email: r.email, name: r.name, role: r.role, created: r.created, lastLogin: r.last_login, disabled: !!r.disabled, projects, password: !!r.pw_hash, signIns };
  }

  /** The role someone has in a project: owner everywhere; else the project's own role, else their default. */
  roleIn(u: Pick<User, 'role' | 'projects'>, project: string): Role | ProjectRole {
    return u.role === 'owner' ? 'owner' : u.projects[project] ?? u.role;
  }

  /** A different role in one project than the default (null: back to the default). */
  setProjectRole(userId: number, project: string, role: ProjectRole | null): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    if (u.role === 'owner') throw new AccountError('Owners have every project. Change their role first.', 409);
    if (role === null || role === u.role) this.db.run('DELETE FROM project_roles WHERE user_id = ? AND project = ?', userId, project);
    else this.db.run('INSERT INTO project_roles(user_id, project, role) VALUES(?, ?, ?) ON CONFLICT(user_id, project) DO UPDATE SET role = excluded.role', userId, project, role);
  }

  /** A deleted project takes its roles with it. */
  dropProject(project: string): void { this.db.run('DELETE FROM project_roles WHERE project = ?', project); }

  count(): number { return this.db.get<{ n: number }>('SELECT COUNT(*) n FROM users')!.n; }
  list(): User[] { return this.db.all<Row>("SELECT * FROM users ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, name COLLATE NOCASE").map((r) => this.toUser(r)); }
  get(id: number): User | null { const r = this.db.get<Row>('SELECT * FROM users WHERE id = ?', id); return r ? this.toUser(r) : null; }
  byEmail(email: string): User | null { const r = this.db.get<Row>('SELECT * FROM users WHERE email = ?', email.trim()); return r ? this.toUser(r) : null; }

  create(email: string, name: string, password: string, role: Role, now = Date.now()): User {
    email = email.trim(); name = name.trim();
    if (!emailOk(email)) throw new AccountError('Enter a valid email address.');
    if (!name || name.length > 100) throw new AccountError('Enter your name (up to 100 characters).');
    const bad = passwordProblem(password, email);
    if (bad) throw new AccountError(bad);
    if (this.byEmail(email)) throw new AccountError('There is already an account with this email.', 409);
    const id = Number(this.db.run('INSERT INTO users(email, name, pw_hash, role, created) VALUES(?, ?, ?, ?, ?)', email, name, hashPassword(password), role, now).lastId);
    return this.get(id)!;
  }

  /** An account that signs in through a provider only (no password until they set one). */
  createExternal(email: string, name: string, role: Role, now = Date.now()): User {
    email = email.trim(); name = (name.trim() || email.split('@')[0]).slice(0, 100);
    if (!emailOk(email)) throw new AccountError('The provider gave no usable email address.');
    if (this.byEmail(email)) throw new AccountError('There is already an account with this email.', 409);
    const id = Number(this.db.run("INSERT INTO users(email, name, pw_hash, role, created) VALUES(?, ?, '', ?, ?)", email, name, role, now).lastId);
    return this.get(id)!;
  }

  // ---------------------------------------------------------------- personal MCP tokens (0.27.4)

  /** A new token for this person; the plain token is returned once and only its hash is kept. */
  createToken(userId: number, name: string, now = Date.now()): { token: string; info: PersonalToken } {
    name = name.trim().slice(0, 60) || 'MCP';
    if (this.tokens(userId).length >= 20) throw new AccountError('Up to 20 tokens per person: revoke one you no longer use.', 409);
    const token = `${PAT_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
    const id = Number(this.db.run('INSERT INTO personal_tokens(user_id, name, hash, prefix, created) VALUES(?, ?, ?, ?, ?)', userId, name, sha(token), token.slice(0, PAT_PREFIX.length + 6), now).lastId);
    return { token, info: this.tokens(userId).find((t) => t.id === id)! };
  }
  tokens(userId: number): PersonalToken[] {
    return this.db.all<{ id: number; name: string; prefix: string; created: number; last_used: number | null; last_project: string | null }>('SELECT id, name, prefix, created, last_used, last_project FROM personal_tokens WHERE user_id = ? ORDER BY created DESC', userId)
      .map((r) => ({ id: r.id, name: r.name, prefix: r.prefix, created: r.created, lastUsed: r.last_used, lastProject: r.last_project }));
  }
  revokeToken(userId: number, id: number): boolean { return this.db.run('DELETE FROM personal_tokens WHERE id = ? AND user_id = ?', id, userId).changes > 0; }
  /** The (enabled) person a token belongs to, noting when and where it was used. */
  byToken(token: string, project: string, now = Date.now()): User | null {
    if (!token.startsWith(PAT_PREFIX)) return null;
    const r = this.db.get<{ id: number; user_id: number; last_used: number | null }>('SELECT id, user_id, last_used FROM personal_tokens WHERE hash = ?', sha(token));
    if (!r) return null;
    const u = this.get(r.user_id);
    if (!u || u.disabled) return null;
    if (!r.last_used || now - r.last_used > 60e3) this.db.run('UPDATE personal_tokens SET last_used = ?, last_project = ? WHERE id = ?', now, project, r.id);
    return u;
  }

  // ---------------------------------------------------------------- identities (0.27.3)

  /** The account a provider's person is linked to. */
  byIdentity(provider: string, subject: string): User | null {
    const r = this.db.get<{ user_id: number }>('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?', provider, subject);
    return r ? this.get(r.user_id) : null;
  }
  link(userId: number, provider: string, subject: string, email: string | null, now = Date.now()): void {
    this.db.run('INSERT INTO user_identities(provider, subject, user_id, email, created, last_used) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(provider, subject) DO UPDATE SET email = excluded.email, last_used = excluded.last_used',
      provider, subject, userId, email, now, now);
  }
  identities(userId: number): Identity[] {
    return this.db.all<{ id: number; provider: string; email: string | null; created: number; last_used: number | null }>('SELECT id, provider, email, created, last_used FROM user_identities WHERE user_id = ? ORDER BY created', userId)
      .map((r) => ({ id: r.id, provider: r.provider, email: r.email, created: r.created, lastUsed: r.last_used }));
  }
  /** Removes a sign-in, unless it is the account's only way in. */
  unlink(userId: number, id: number): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    if (!this.identities(userId).some((i) => i.id === id)) throw new AccountError('No such sign-in.', 404);
    if (!u.password && this.identities(userId).length <= 1) throw new AccountError('This is your only way to sign in: set a password first.', 409);
    this.db.run('DELETE FROM user_identities WHERE id = ? AND user_id = ?', id, userId);
  }
  /** A pending invite for this email, used up (its role), or null. */
  takeInvite(email: string, now = Date.now()): Role | null {
    const r = this.db.get<{ id: number; role: Role }>("SELECT id, role FROM user_tokens WHERE kind = 'invite' AND email = ? COLLATE NOCASE AND used IS NULL AND expires > ?", email.trim(), now);
    if (!r) return null;
    this.db.run('UPDATE user_tokens SET used = ? WHERE id = ?', now, r.id);
    return r.role;
  }

  /** The user for an email and password, or null (same answer, same time, for an unknown email and a wrong password). */
  check(email: string, password: string): User | null {
    const r = this.db.get<Row>('SELECT * FROM users WHERE email = ?', email.trim());
    const ok = verifyPassword(password, r?.pw_hash || dummy());
    return r && ok && !r.disabled ? this.toUser(r) : null;
  }

  setPassword(userId: number, password: string): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    const bad = passwordProblem(password, u.email);
    if (bad) throw new AccountError(bad);
    this.db.run('UPDATE users SET pw_hash = ? WHERE id = ?', hashPassword(password), userId);
  }

  setDisabled(userId: number, disabled: boolean): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    if (disabled && u.role === 'owner' && this.owners() <= 1) throw new AccountError('This is the only owner: make someone else owner first.', 409);
    this.db.run('UPDATE users SET disabled = ? WHERE id = ?', disabled ? 1 : 0, userId);
    if (disabled) this.revokeAll(userId);
  }

  setRole(userId: number, role: Role): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    if (u.role === 'owner' && role !== 'owner' && this.owners() <= 1) throw new AccountError('This is the only owner: make someone else owner first.', 409);
    this.db.run('UPDATE users SET role = ? WHERE id = ?', role, userId);
  }

  remove(userId: number): void {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    if (u.role === 'owner' && this.owners() <= 1) throw new AccountError('This is the only owner: make someone else owner first.', 409);
    this.revokeAll(userId);
    this.db.run("DELETE FROM user_tokens WHERE user_id = ? AND kind = 'reset'", userId);
    this.db.run('DELETE FROM project_roles WHERE user_id = ?', userId);
    this.db.run('DELETE FROM user_identities WHERE user_id = ?', userId);
    this.db.run('DELETE FROM personal_tokens WHERE user_id = ?', userId);
    this.db.run('DELETE FROM users WHERE id = ?', userId);
  }

  private owners(): number { return this.db.get<{ n: number }>("SELECT COUNT(*) n FROM users WHERE role = 'owner' AND disabled = 0")!.n; }

  // ---------------------------------------------------------------- sessions

  startSession(userId: number, meta: { userAgent?: string | null; ip?: string | null }, now = Date.now()): { token: string; maxAge: number } {
    const t = token();
    this.db.run('INSERT INTO user_sessions(id, token_hash, user_id, created, last_seen, expires, user_agent, ip) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
      crypto.randomBytes(9).toString('base64url'), sha(t), userId, now, now, now + SESSION_DAYS * 86400e3, (meta.userAgent ?? '').slice(0, 300) || null, meta.ip ?? null);
    this.db.run('UPDATE users SET last_login = ? WHERE id = ?', now, userId);
    // Expired sessions go when someone signs in.
    this.db.run('DELETE FROM user_sessions WHERE expires < ?', now);
    return { token: t, maxAge: SESSION_DAYS * 86400 };
  }

  /** The signed-in user for a session token (sliding: each use within the last 30 days keeps it). */
  session(t: string | null | undefined, now = Date.now()): { user: User; sessionId: string } | null {
    if (!t) return null;
    const s = this.db.get<{ id: string; user_id: number; expires: number; last_seen: number }>('SELECT id, user_id, expires, last_seen FROM user_sessions WHERE token_hash = ?', sha(t));
    if (!s || s.expires < now) return null;
    const u = this.get(s.user_id);
    if (!u || u.disabled) return null;
    // Seen: written at most once a minute; the 30 days run from the last use.
    if (now - s.last_seen > 60000) this.db.run('UPDATE user_sessions SET last_seen = ?, expires = ? WHERE id = ?', now, now + SESSION_DAYS * 86400e3, s.id);
    return { user: u, sessionId: s.id };
  }

  sessions(userId: number, currentId: string | null): SessionInfo[] {
    return this.db.all<{ id: string; created: number; last_seen: number; expires: number; user_agent: string | null; ip: string | null }>(
      'SELECT id, created, last_seen, expires, user_agent, ip FROM user_sessions WHERE user_id = ? AND expires > ? ORDER BY last_seen DESC', userId, Date.now())
      .map((s) => ({ id: s.id, created: s.created, lastSeen: s.last_seen, expires: s.expires, userAgent: s.user_agent, ip: s.ip, current: s.id === currentId }));
  }

  revoke(userId: number, sessionId: string): boolean { return this.db.run('DELETE FROM user_sessions WHERE id = ? AND user_id = ?', sessionId, userId).changes > 0; }
  revokeOthers(userId: number, keepId: string): number { return this.db.run('DELETE FROM user_sessions WHERE user_id = ? AND id != ?', userId, keepId).changes; }
  revokeAll(userId: number): number { return this.db.run('DELETE FROM user_sessions WHERE user_id = ?', userId).changes; }
  endSession(t: string | null | undefined): void { if (t) this.db.run('DELETE FROM user_sessions WHERE token_hash = ?', sha(t)); }

  // ---------------------------------------------------------------- invites and resets

  invite(email: string, role: Role, createdBy: number | null, now = Date.now()): { token: string; invite: Invite } {
    email = email.trim();
    if (!emailOk(email)) throw new AccountError('Enter a valid email address.');
    if (this.byEmail(email)) throw new AccountError('There is already an account with this email.', 409);
    // A new invite for the same email replaces the old one.
    this.db.run("DELETE FROM user_tokens WHERE kind = 'invite' AND email = ? COLLATE NOCASE AND used IS NULL", email);
    const t = token();
    const id = Number(this.db.run("INSERT INTO user_tokens(kind, token_hash, email, role, created, expires, created_by) VALUES('invite', ?, ?, ?, ?, ?, ?)",
      sha(t), email, role, now, now + INVITE_DAYS * 86400e3, createdBy).lastId);
    return { token: t, invite: this.invites().find((i) => i.id === id)! };
  }

  invites(now = Date.now()): Invite[] {
    return this.db.all<{ id: number; email: string; role: Role; created: number; expires: number; by: string | null }>(
      "SELECT t.id, t.email, t.role, t.created, t.expires, u.name by FROM user_tokens t LEFT JOIN users u ON u.id = t.created_by WHERE t.kind = 'invite' AND t.used IS NULL AND t.expires > ? ORDER BY t.created DESC", now)
      .map((r) => ({ id: r.id, email: r.email, role: r.role, created: r.created, expires: r.expires, createdBy: r.by }));
  }

  cancelInvite(id: number): boolean { return this.db.run("DELETE FROM user_tokens WHERE id = ? AND kind = 'invite' AND used IS NULL", id).changes > 0; }

  /** What a link is, for the page that opens it (nothing is used up by looking). */
  peek(kind: 'invite' | 'reset', t: string, now = Date.now()): { email: string; role: Role | null } | null {
    const r = this.db.get<{ email: string | null; user_id: number | null; role: Role | null; expires: number; used: number | null }>(
      'SELECT email, user_id, role, expires, used FROM user_tokens WHERE kind = ? AND token_hash = ?', kind, sha(t));
    if (!r || r.used || r.expires < now) return null;
    const email = kind === 'invite' ? r.email : this.get(r.user_id ?? 0)?.email;
    return email ? { email, role: r.role } : null;
  }

  acceptInvite(t: string, name: string, password: string, now = Date.now()): User {
    const r = this.db.get<{ id: number; email: string; role: Role; expires: number; used: number | null }>("SELECT id, email, role, expires, used FROM user_tokens WHERE kind = 'invite' AND token_hash = ?", sha(t));
    if (!r || r.used || r.expires < now) throw new AccountError('This invite link has expired or was already used. Ask for a new one.', 410);
    const u = this.create(r.email, name, password, r.role, now);
    this.db.run('UPDATE user_tokens SET used = ? WHERE id = ?', now, r.id);
    return u;
  }

  resetLink(userId: number, createdBy: number | null, now = Date.now()): string {
    const u = this.get(userId);
    if (!u) throw new AccountError('No such account.', 404);
    this.db.run("DELETE FROM user_tokens WHERE kind = 'reset' AND user_id = ? AND used IS NULL", userId);
    const t = token();
    this.db.run("INSERT INTO user_tokens(kind, token_hash, user_id, created, expires, created_by) VALUES('reset', ?, ?, ?, ?, ?)", sha(t), userId, now, now + RESET_HOURS * 3600e3, createdBy);
    return t;
  }

  /** A new password from a reset link: every session of the account ends. */
  reset(t: string, password: string, now = Date.now()): User {
    const r = this.db.get<{ id: number; user_id: number; expires: number; used: number | null }>("SELECT id, user_id, expires, used FROM user_tokens WHERE kind = 'reset' AND token_hash = ?", sha(t));
    if (!r || r.used || r.expires < now) throw new AccountError('This reset link has expired or was already used. Ask for a new one.', 410);
    this.setPassword(r.user_id, password);
    this.db.run('UPDATE user_tokens SET used = ? WHERE id = ?', now, r.id);
    this.revokeAll(r.user_id);
    return this.get(r.user_id)!;
  }
}

// Verified against when the email is unknown, so both cases take the same time.
// Made on first use, not when the module loads (the browser demo loads it and never signs anyone in).
let DUMMY: string | null = null;
const dummy = (): string => (DUMMY ??= hashPassword(crypto.randomBytes(12).toString('hex')));
