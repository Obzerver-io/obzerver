// 0.27.4: who did what. Every change made through the API by a signed-in person (or their MCP token) is written down
// with who, when, in which project, and in words: "resolved error TypeError: Cannot read…", "rotated API key ci".
// Pages show it where it matters ("Resolved by Dana · 2h ago"); Settings → Activity shows the last 7 days.
// Kept 90 days (0.28.2: or what Obzerver Plus's audit log set, up to 3 years). Sign-ins and failed sign-ins are written
// down too (0.28.2), with the address they came from. The searchable, exportable audit log on top of it is Plus.
import { getSetting, type Db } from './db.js';

export const ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, user_id INTEGER, user_name TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'dashboard',
  project TEXT, action TEXT NOT NULL, target TEXT, text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);
CREATE INDEX IF NOT EXISTS activity_target ON activity(target, ts);
`;
export const ACTIVITY_DAYS = 90;
/** How long entries are kept: Plus's audit log sets it (activity_keep_days); a license that ends deletes nothing. */
export const activityKeepDays = (db: Db): number => Math.max(ACTIVITY_DAYS, Number(getSetting(db, 'activity_keep_days')) || ACTIVITY_DAYS);
/** What Settings → Activity shows without Plus. */
export const ACTIVITY_VIEW_DAYS = 7;

export interface ActivityEntry { id: number; ts: number; userId: number | null; userName: string; via: string; project: string | null; action: string; target: string | null; text: string; ip: string | null }

type P = Record<string, string>;
type B = Record<string, unknown>;
/** What a route did, in words, and what it did it to (`kind:id`, for "Resolved by …" on that thing's page). */
/** `who`: an account's name by id (null once it's gone). */
type Describe = (p: P, b: B, who: (id: number) => string | null) => { text: string; target?: string } | null;
const KIND: Record<string, string> = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub', oidc: 'OpenID Connect' };
const roleWord = (r: unknown) => (r === 'none' ? 'no access' : r === null ? 'their default role' : str(r));

const str = (v: unknown, max = 60) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const statusWord: Record<string, string> = { resolved: 'resolved', ignored: 'ignored', open: 'reopened', muted: 'muted' };

/** Route (as in permissions.ts) → what it did. A route not listed is recorded by its method and path. */
export const DESCRIBE: Record<string, Describe> = {
  'PATCH /api/errors/:fp': (p, b) => ({ text: `${statusWord[String(b.status)] ?? 'changed'} an error`, target: `error:${p.fp}` }),
  'POST /api/attacks/:id': (p, b) => ({ text: `${statusWord[String(b.status)] ?? 'changed'} an attack`, target: `attack:${p.id}` }),
  'POST /api/vulnerabilities/status': (_p, b) => ({ text: `${b.status === 'ignored' ? 'ignored' : 'reopened'} ${Array.isArray(b.advisories) && b.advisories.length === 1 ? `${str(b.advisories[0])} in` : 'the vulnerabilities of'} ${str(b.name)}`, target: `vulnerability:${str(b.name, 214)}` }),
  'POST /api/vulnerabilities/issue': (_p, b) => ({ text: `opened an issue for ${str(b.name)}`, target: `vulnerability:${str(b.name, 214)}` }),
  'POST /api/vulnerabilities/check': () => null,
  'PUT /api/vulnerabilities/settings': (_p, b) => ({ text: typeof b.on === 'boolean' ? `turned the check for known vulnerabilities ${b.on ? 'on' : 'off'}` : 'changed which packages are checked for known vulnerabilities' }),
  'POST /api/secrets/:fp': (p, b) => ({ text: `${statusWord[String(b.status)] ?? 'changed'} a secret leak`, target: `secret:${p.fp}` }),
  'POST /api/anomalies/detect': () => ({ text: 'ran anomaly detection' }),
  'POST /api/forecasts/:id/dismiss': (p) => ({ text: 'dismissed a forecast', target: `forecast:${p.id}` }),
  'POST /api/forecasts/run': () => ({ text: 'ran forecasts' }),
  'POST /api/alerts/events/read': () => null, // marking alerts read is not worth a line
  'POST /api/issues': (_p, b) => ({ text: `created issue "${str(b.title)}"` }),
  'PATCH /api/issues/:id': (p, b) => ({ text: b.status ? `set issue #${p.id} to ${str(b.status)}` : `edited issue #${p.id}`, target: `issue:${p.id}` }),
  'DELETE /api/issues/:id': (p) => ({ text: `deleted issue #${p.id}`, target: `issue:${p.id}` }),
  'POST /api/issues/:id/ticket': (p) => ({ text: `opened a ticket for issue #${p.id}`, target: `issue:${p.id}` }),
  'DELETE /api/issues/:id/ticket': (p) => ({ text: `unlinked the ticket of issue #${p.id}`, target: `issue:${p.id}` }),
  'POST /api/issues/:id/ticket/sync': () => null,
  'PATCH /api/incidents/:id': (p, b) => ({ text: b.status ? `set incident #${p.id} to ${str(b.status)}` : `updated incident #${p.id}`, target: `incident:${p.id}` }),
  'DELETE /api/incidents/:id': (p) => ({ text: `deleted incident #${p.id}`, target: `incident:${p.id}` }),
  'POST /api/status-pages/:id/incidents': (_p, b) => ({ text: `posted incident "${str(b.title)}"` }),
  'POST /api/ai/ask': () => null, // counted in Usage → Ask Obzeri instead
  'POST /api/alerts': (_p, b) => ({ text: `created alert rule "${str(b.name)}"` }),
  'PUT /api/alerts/:id': (p, b) => ({ text: `edited alert rule "${str(b.name) || `#${p.id}`}"`, target: `alert:${p.id}` }),
  'DELETE /api/alerts/:id': (p) => ({ text: `deleted alert rule #${p.id}`, target: `alert:${p.id}` }),
  'POST /api/alerts/:id/test': (p) => ({ text: `sent a test of alert rule #${p.id}`, target: `alert:${p.id}` }),
  'POST /api/alerts/evaluate': () => null,
  'PUT /api/simple/alerts': () => ({ text: 'changed alerts' }),
  'POST /api/simple/alerts/test': () => ({ text: 'sent a test alert' }),
  'POST /api/slos': (_p, b) => ({ text: `created SLO "${str(b.name)}"` }),
  'PUT /api/slos/:id': (p, b) => ({ text: `edited SLO "${str(b.name) || `#${p.id}`}"`, target: `slo:${p.id}` }),
  'DELETE /api/slos/:id': (p) => ({ text: `deleted SLO #${p.id}`, target: `slo:${p.id}` }),
  'POST /api/status-pages': (_p, b) => ({ text: `created status page "${str(b.name)}"` }),
  'PUT /api/status-pages/:id': (p, b) => ({ text: `edited status page "${str(b.name) || `#${p.id}`}"`, target: `status-page:${p.id}` }),
  'DELETE /api/status-pages/:id': (p) => ({ text: `deleted status page #${p.id}`, target: `status-page:${p.id}` }),
  'POST /api/keys': (_p, b) => ({ text: `created ${str(b.kind) || 'an'} API key "${str(b.name)}"` }),
  'POST /api/keys/:id/rotate': (p) => ({ text: `rotated API key #${p.id}`, target: `key:${p.id}` }),
  'DELETE /api/keys/:id': (p) => ({ text: `revoked API key #${p.id}`, target: `key:${p.id}` }),
  'POST /api/settings/mcp-token': () => ({ text: 'made a new shared MCP token (the old one stopped working)' }),
  'PUT /api/redaction': () => ({ text: 'changed redaction rules' }),
  'PUT /api/settings/trackers': () => ({ text: 'changed issue tracker settings' }),
  'POST /api/settings/trackers/:provider/test': () => null,
  'PUT /api/llm/billing/:provider': (p) => ({ text: `connected ${p.provider} billing` }),
  'DELETE /api/llm/billing/:provider': (p) => ({ text: `disconnected ${p.provider} billing` }),
  'POST /api/llm/billing/sync': () => null,
  'PUT /api/llm/budget': () => ({ text: 'changed the LLM budget' }),
  'PUT /api/llm/content': () => ({ text: 'changed which LLM content is kept' }),
  'PUT /api/llm/prices': () => ({ text: 'changed LLM prices' }),
  'POST /api/sqlserver/servers': (_p, b) => ({ text: `added SQL Server "${str(b.name)}"` }),
  'PUT /api/sqlserver/servers/:id': (p) => ({ text: `edited SQL Server #${p.id}` }),
  'DELETE /api/sqlserver/servers/:id': (p) => ({ text: `removed SQL Server #${p.id}` }),
  'POST /api/sqlserver/test': () => null,
  // account-wide
  'PUT /api/settings/email': () => ({ text: 'changed email (SMTP) settings' }),
  'POST /api/settings/email/test': () => null,
  'PUT /api/settings/ai': () => ({ text: 'changed the AI provider' }),
  'POST /api/settings/ai/test': () => null, 'POST /api/settings/ai/models': () => null,
  'PUT /api/ai/usage': () => ({ text: 'changed Ask Obzeri limits' }),
  'PUT /api/usage': () => ({ text: 'changed the plan or usage limits' }),
  'POST /api/usage/pause': () => ({ text: 'paused data collection' }),
  'POST /api/usage/resume': () => ({ text: 'resumed data collection' }),
  'POST /api/settings/sso/providers': (_p, b) => ({ text: `added sign-in with ${str(b.name) || KIND[String(b.kind)] || str(b.kind)}` }),
  'PUT /api/settings/sso/providers/:id': (p, b) => ({ text: b.enabled === false ? `turned off sign-in with ${p.id}` : b.enabled === true && Object.keys(b).length === 1 ? `turned on sign-in with ${p.id}` : `edited sign-in provider ${p.id}` }),
  'DELETE /api/settings/sso/providers/:id': (p) => ({ text: `removed sign-in provider ${p.id}` }),
  'PUT /api/settings/sso/join': (_p, b) => ({ text: `set who may join by domain: ${str(Array.isArray(b.domains) ? b.domains.join(', ') : b.domains) || 'nobody'}` }),
  'POST /api/team/invites': (_p, b) => ({ text: `invited ${str(b.email)} as ${str(b.role) || 'member'}` }),
  'DELETE /api/team/invites/:id': () => ({ text: 'cancelled an invite' }),
  'POST /api/team/:id/reset': (p, _b, who) => ({ text: `made a password reset link for ${who(+p.id) ?? 'an account'}`, target: `user:${p.id}` }),
  'POST /api/team/:id': (p, b, who) => ({ text: b.role ? `made ${who(+p.id) ?? 'an account'} ${str(b.role)}` : `${b.disabled === true ? 'disabled' : 'enabled'} ${who(+p.id) ?? 'an account'}`, target: `user:${p.id}` }),
  'PUT /api/team/:id/projects': (p, b, who) => ({ text: `gave ${who(+p.id) ?? 'an account'} ${roleWord(b.role)} in ${str(b.project)}`, target: `user:${p.id}` }),
  'DELETE /api/team/:id': (p) => ({ text: 'removed an account', target: `user:${p.id}` }),
  'PUT /api/plus/license': () => ({ text: 'added an Obzerver Plus license' }),
  'DELETE /api/plus/license': () => ({ text: 'removed the Obzerver Plus license' }),
  // your own account
  'POST /api/account/tokens': (_p, b) => ({ text: `made a personal MCP token "${str(b.name) || 'MCP'}"` }),
  'DELETE /api/account/tokens/:id': () => ({ text: 'revoked a personal MCP token' }),
  'POST /api/account/password': () => ({ text: 'changed their password' }),
  'DELETE /api/account/identities/:id': () => ({ text: 'disconnected a sign-in provider' }),
  'POST /api/projects': (_p, b) => ({ text: `created project "${str(b.name)}"` }),
  'PATCH /api/projects/:slug': (p, b) => ({ text: `renamed project ${p.slug} to "${str(b.name)}"` }),
  'DELETE /api/projects/:slug': (p) => ({ text: `deleted project ${p.slug}` }),
};

export class Activity {
  private writes = 0;
  constructor(private db: Db, private who: (id: number) => string | null = () => null) {
    db.exec(ACTIVITY_SCHEMA);
    // 0.28.2: where a change or sign-in came from.
    if (!db.all<{ name: string }>('PRAGMA table_info(activity)').some((c) => c.name === 'ip')) db.exec('ALTER TABLE activity ADD COLUMN ip TEXT');
  }

  /** One change. Returns false when the route isn't worth a line. */
  record(e: { route: string; params: P; body: B; userId: number | null; userName: string; via?: string; project: string | null; ip?: string | null }, now = Date.now()): boolean {
    const d = DESCRIBE[e.route];
    const what = d ? d(e.params, e.body ?? {}, this.who) : { text: e.route.toLowerCase() };
    if (!what) return false;
    this.event({ action: e.route, text: what.text, target: what.target ?? null, userId: e.userId, userName: e.userName, via: e.via, project: e.project, ip: e.ip ?? null }, now);
    return true;
  }

  /**
   * Anything else worth a line (0.28.2): sign-ins (`auth.login`), failed ones (`auth.failed`, by the email tried),
   * sign-outs, and what Plus records itself (an audit export).
   */
  event(e: { action: string; text: string; target?: string | null; userId: number | null; userName: string; via?: string; project?: string | null; ip?: string | null }, now = Date.now()): void {
    this.db.run('INSERT INTO activity(ts, user_id, user_name, via, project, action, target, text, ip) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
      now, e.userId, e.userName.slice(0, 200), e.via ?? 'dashboard', e.project ?? null, e.action, e.target ?? null, e.text.slice(0, 500), e.ip ?? null);
    if (++this.writes % 500 === 0) this.prune(now);
  }

  prune(now = Date.now()): void { this.db.run('DELETE FROM activity WHERE ts < ?', now - activityKeepDays(this.db) * 86400e3); }

  /** The newest first, from `since`; optionally one person's or one project's (account-wide entries included). */
  list(o: { since: number; userId?: number; project?: string; limit?: number }): ActivityEntry[] {
    const where = ['ts >= ?'];
    const args: (string | number)[] = [o.since];
    if (o.userId) { where.push('user_id = ?'); args.push(o.userId); }
    if (o.project) { where.push('(project = ? OR project IS NULL)'); args.push(o.project); }
    return this.db.all<Row>(`SELECT * FROM activity WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`, ...args, Math.min(o.limit ?? 200, 1000)).map(toEntry);
  }

  /** The latest change to one thing in a project ("Resolved by Dana"). */
  last(project: string, target: string): ActivityEntry | null {
    const r = this.db.get<Row>('SELECT * FROM activity WHERE project = ? AND target = ? ORDER BY ts DESC, id DESC LIMIT 1', project, target);
    return r ? toEntry(r) : null;
  }
  /** The latest change to each of several things (lists: keys, errors). */
  lastOf(project: string, targets: string[]): Record<string, ActivityEntry> {
    if (!targets.length) return {};
    const out: Record<string, ActivityEntry> = {};
    for (let i = 0; i < targets.length; i += 500) {
      const part = targets.slice(i, i + 500);
      const rows = this.db.all<Row>(`SELECT * FROM activity WHERE project = ? AND target IN (${part.map(() => '?').join(',')}) ORDER BY ts ASC, id ASC`, project, ...part);
      for (const r of rows) out[r.target!] = toEntry(r);
    }
    return out;
  }
}

export interface Row { id: number; ts: number; user_id: number | null; user_name: string; via: string; project: string | null; action: string; target: string | null; text: string; ip: string | null }
export const toEntry = (r: Row): ActivityEntry => ({ id: r.id, ts: r.ts, userId: r.user_id, userName: r.user_name, via: r.via, project: r.project, action: r.action, target: r.target, text: r.text, ip: r.ip ?? null });
