// 0.27.1: roles, built on permissions. Every API route names the one permission it needs (or that it is public or for
// any signed-in person); each role is a preset bundle of permissions. Free has the four presets below; Plus can later let
// owners build their own bundles and scopes without touching the routes.
//
// Where a role applies:
//   - Owner is account-wide: owners can do everything in every project.
//   - Everyone else has a default role for all projects, and can have a different one in a given project, including
//     'none' (the project is hidden from them).
//   - Account-wide things (the team, projects, the server's email/AI/plan settings) go by the default role.

export const PERMISSIONS = [
  'data.view', // see the project's data: requests, traces, errors, logs, settings pages (secrets are never shown)
  'data.triage', // resolve/ignore errors and leaks, issues and tickets, incident updates, run detection
  'ask.use', // ask Obzeri (costs AI tokens)
  'alerts.manage', // alert rules, SLOs, simple alerts and their test sends
  'status.manage', // status pages (public)
  'keys.manage', // API keys and the MCP token
  'settings.manage', // redaction, integrations, email, AI provider, plan and LLM settings, SQL Server collectors
  'team.manage', // invite, reset links, roles, disable and remove (never owners, unless you are one)
  'projects.manage', // create, rename and delete projects
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type Role = (typeof ROLES)[number];
/** A role in one project: one of the shared roles, or no access at all. Owners have no per-project role. */
export type ProjectRole = Exclude<Role, 'owner'> | 'none';
export const PROJECT_ROLES: ProjectRole[] = ['admin', 'member', 'viewer', 'none'];

const VIEWER: Permission[] = ['data.view'];
const MEMBER: Permission[] = [...VIEWER, 'data.triage', 'ask.use', 'alerts.manage'];
const ADMIN: Permission[] = [...MEMBER, 'status.manage', 'keys.manage', 'settings.manage', 'team.manage'];
export const ROLE_PERMISSIONS: Record<Role | 'none', Permission[]> = {
  owner: [...PERMISSIONS],
  admin: ADMIN,
  member: MEMBER,
  viewer: VIEWER,
  none: [],
};

export const ROLE_INFO: Record<Role | 'none', string> = {
  owner: 'Everything, in every project, including projects and other owners',
  admin: 'Everything in the project, plus keys, settings and the team; not projects or owners',
  member: 'Looks into and works on problems: triage, alerts and SLOs, Ask Obzeri',
  viewer: 'Sees everything, changes nothing',
  none: 'Does not see this project',
};

export const isRole = (r: unknown): r is Role => typeof r === 'string' && (ROLES as readonly string[]).includes(r);
export const isProjectRole = (r: unknown): r is ProjectRole => typeof r === 'string' && (PROJECT_ROLES as readonly string[]).includes(r);
export const can = (role: Role | ProjectRole | null | undefined, p: Permission): boolean => !!role && ROLE_PERMISSIONS[role].includes(p);

/** What a route needs. `public`: no sign-in (it checks its own token, or is for everyone). `self`: any signed-in person. */
export type Need = { perm: Permission; scope: 'project' | 'account' } | 'public' | 'self';
const P = (perm: Permission): Need => ({ perm, scope: 'project' });
const A = (perm: Permission): Need => ({ perm, scope: 'account' });

/**
 * Every API route that changes something, and the reads that need more than data.view. A route under /api/ that changes
 * something and is not listed here makes the server refuse to start, so a new one can't ship unguarded.
 */
export const ROUTES: Record<string, Need> = {
  // sign-in, links, public pages and signed webhooks
  'GET /api/auth': 'public', 'POST /api/auth/login': 'public', 'POST /api/auth/setup': 'public', 'POST /api/auth/logout': 'public',
  'GET /api/auth/link/:kind/:token': 'public', 'GET /api/auth/sso/:id/start': 'public', 'GET /api/auth/sso/:id/callback': 'public', 'POST /api/auth/invite/:token': 'public', 'POST /api/auth/reset/:token': 'public',
  'GET /api/public/status/:slug': 'public', 'GET /api/health': 'public',
  'POST /api/integrations/github/webhook': 'public', 'POST /api/integrations/linear/webhook': 'public',
  'POST /api/integrations/:project/github/webhook': 'public', 'POST /api/integrations/:project/linear/webhook': 'public',

  // you
  'GET /api/account': 'self', 'POST /api/account/password': 'self', 'DELETE /api/account/sessions/:id': 'self',
  'POST /api/account/sessions/revoke-others': 'self', 'DELETE /api/account/identities/:id': 'self',
  'GET /api/account/tokens': 'self', 'POST /api/account/tokens': 'self', 'DELETE /api/account/tokens/:id': 'self',
  'GET /api/activity': A('settings.manage'),
  // Free and Plus (0.28.0): everyone sees the plan; owners add or remove the license
  'GET /api/plus': 'self', 'PUT /api/plus/license': A('projects.manage'), 'DELETE /api/plus/license': A('projects.manage'), 'GET /api/team': 'self', 'GET /api/projects': 'self',

  // the team and projects (account-wide)
  'POST /api/team/invites': A('team.manage'), 'DELETE /api/team/invites/:id': A('team.manage'), 'POST /api/team/:id/reset': A('team.manage'),
  'POST /api/team/:id': A('team.manage'), 'DELETE /api/team/:id': A('team.manage'), 'PUT /api/team/:id/projects': A('team.manage'),
  'POST /api/projects': A('projects.manage'), 'PATCH /api/projects/:slug': A('projects.manage'), 'DELETE /api/projects/:slug': A('projects.manage'),

  // server-wide settings (one per server, not per project)
  'PUT /api/settings/email': A('settings.manage'), 'POST /api/settings/email/test': A('settings.manage'),
  'PUT /api/settings/ai': A('settings.manage'), 'POST /api/settings/ai/test': A('settings.manage'), 'POST /api/settings/ai/models': A('settings.manage'),
  'PUT /api/ai/usage': A('settings.manage'),
  // sign-in providers and who may join (0.27.3)
  'GET /api/settings/sso': A('settings.manage'), 'POST /api/settings/sso/providers': A('settings.manage'),
  'PUT /api/settings/sso/providers/:id': A('settings.manage'), 'DELETE /api/settings/sso/providers/:id': A('settings.manage'), 'PUT /api/settings/sso/join': A('settings.manage'),
  'PUT /api/usage': A('settings.manage'), 'POST /api/usage/pause': A('settings.manage'), 'POST /api/usage/resume': A('settings.manage'),

  // triage
  'PATCH /api/errors/:fp': P('data.triage'), 'POST /api/secrets/:fp': P('data.triage'), 'POST /api/anomalies/detect': P('data.triage'),
  'POST /api/alerts/events/read': P('data.triage'),
  'POST /api/issues': P('data.triage'), 'PATCH /api/issues/:id': P('data.triage'), 'DELETE /api/issues/:id': P('data.triage'),
  'POST /api/issues/:id/ticket': P('data.triage'), 'DELETE /api/issues/:id/ticket': P('data.triage'), 'POST /api/issues/:id/ticket/sync': P('data.triage'),
  'PATCH /api/incidents/:id': P('data.triage'), 'DELETE /api/incidents/:id': P('data.triage'), 'POST /api/status-pages/:id/incidents': P('data.triage'),

  // the assistant
  'POST /api/ai/ask': P('ask.use'),

  // alerts and SLOs
  'POST /api/alerts': P('alerts.manage'), 'PUT /api/alerts/:id': P('alerts.manage'), 'DELETE /api/alerts/:id': P('alerts.manage'),
  'POST /api/alerts/:id/test': P('alerts.manage'), 'POST /api/alerts/evaluate': P('alerts.manage'),
  'PUT /api/simple/alerts': P('alerts.manage'), 'POST /api/simple/alerts/test': P('alerts.manage'),
  'POST /api/slos': P('alerts.manage'), 'PUT /api/slos/:id': P('alerts.manage'), 'DELETE /api/slos/:id': P('alerts.manage'),

  // status pages
  'POST /api/status-pages': P('status.manage'), 'PUT /api/status-pages/:id': P('status.manage'), 'DELETE /api/status-pages/:id': P('status.manage'),

  // keys
  'POST /api/keys': P('keys.manage'), 'POST /api/keys/:id/rotate': P('keys.manage'), 'DELETE /api/keys/:id': P('keys.manage'),
  'POST /api/settings/mcp-token': P('keys.manage'),

  // the project's settings
  'PUT /api/redaction': P('settings.manage'),
  'PUT /api/settings/trackers': P('settings.manage'), 'POST /api/settings/trackers/:provider/test': P('settings.manage'),
  'PUT /api/llm/billing/:provider': P('settings.manage'), 'DELETE /api/llm/billing/:provider': P('settings.manage'), 'POST /api/llm/billing/sync': P('settings.manage'),
  'PUT /api/llm/budget': P('settings.manage'), 'PUT /api/llm/content': P('settings.manage'), 'PUT /api/llm/prices': P('settings.manage'),
  'POST /api/sqlserver/servers': P('settings.manage'), 'PUT /api/sqlserver/servers/:id': P('settings.manage'), 'DELETE /api/sqlserver/servers/:id': P('settings.manage'),
  'POST /api/sqlserver/test': P('settings.manage'),
};

/** What a route needs; reads not listed need data.view; anything else not listed is null (refused). */
export function needOf(method: string, url: string): Need | null {
  const m = method === 'HEAD' ? 'GET' : method;
  const hit = ROUTES[`${m} ${url}`];
  if (hit) return hit;
  return m === 'GET' ? P('data.view') : null;
}

/** Plain words for a refusal: what the role is and what it would take. */
export function deniedText(perm: Permission, role: Role | ProjectRole | null): string {
  const who = role === 'none' ? 'You have no access to this project' : `Your role${role ? ` (${role})` : ''} can't do this`;
  const need = [...ROLES].reverse().find((r) => ROLE_PERMISSIONS[r].includes(perm));
  return `${who}: it takes ${need === 'owner' ? 'an owner' : `${need === 'admin' ? 'an' : 'a'} ${need} or above`}.`;
}
