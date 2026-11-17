// Issue tracker integrations: GitHub Issues and Linear.
//
// The Obzerver issue stays the verification engine (linked to telemetry); the ticket in GitHub or
// Linear is where people work. The two are kept in step:
//   - a ticket closed or completed there      → the issue starts verification here
//   - a ticket reopened there                 → the issue reopens here
//   - an issue resolved here                  → the ticket is closed there
//   - verification passes / fails / times out → a comment there (and a reopen when it fails)
// Status comes in by polling (works behind a firewall) and, when configured, by signed webhooks.
import crypto from 'node:crypto';
import { getSetting, setSetting, type Db, type Row } from './db.js';
import { addTimeline, issueRow, resolveIssue, type Issue, type IssueStatus, type VerificationChange } from './issues.js';

export type Provider = 'github' | 'linear';
export const PROVIDERS: readonly Provider[] = ['github', 'linear'];
export const PROVIDER_LABEL: Record<Provider, string> = { github: 'GitHub', linear: 'Linear' };

export interface GithubConfig { token: string; repo: string; labels: string[] }
export interface LinearConfig { apiKey: string; teamId: string; teamName?: string }

export interface TrackerSettings {
  github: GithubConfig | null;
  linear: LinearConfig | null;
  /** Where issues opened by alerts also get a ticket. */
  autoCreate: Provider | null;
  /** Shared secret GitHub signs webhooks with (generated here). */
  githubWebhookSecret: string;
  /** Signing secret Linear generated for the webhook (pasted here). */
  linearWebhookSecret: string;
}

/** Ticket state normalised across trackers. */
export type TicketState = 'open' | 'closed' | 'canceled';

export interface Ticket { provider: Provider; id: string; key: string; url: string; state: TicketState; stateName: string }

export class TrackerError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

const env = (k: string): string | undefined => process.env[k]?.trim() || undefined;
const GITHUB_API = () => (env('OBZERVER_GITHUB_API_URL') || 'https://api.github.com').replace(/\/$/, '');
const LINEAR_API = () => env('OBZERVER_LINEAR_API_URL') || 'https://api.linear.app/graphql';

// ---------------------------------------------------------------- settings

function stored(db: Db): Partial<TrackerSettings> {
  try { return JSON.parse(getSetting(db, 'trackers') || '{}') as Partial<TrackerSettings>; } catch { return {}; }
}

/** Effective settings: env vars (OBZERVER_GITHUB_TOKEN + _REPO, OBZERVER_LINEAR_API_KEY + _TEAM) win per provider. */
export function trackerSettings(db: Db): TrackerSettings & { source: Record<Provider, 'env' | 'settings' | null> } {
  const s = stored(db);
  const ghEnv = env('OBZERVER_GITHUB_TOKEN') && env('OBZERVER_GITHUB_REPO')
    ? { token: env('OBZERVER_GITHUB_TOKEN')!, repo: env('OBZERVER_GITHUB_REPO')!, labels: (env('OBZERVER_GITHUB_LABELS') || '').split(',').map((l) => l.trim()).filter(Boolean) }
    : null;
  const lnEnv = env('OBZERVER_LINEAR_API_KEY') && env('OBZERVER_LINEAR_TEAM')
    ? { apiKey: env('OBZERVER_LINEAR_API_KEY')!, teamId: env('OBZERVER_LINEAR_TEAM')! }
    : null;
  let githubWebhookSecret = s.githubWebhookSecret || '';
  if (!githubWebhookSecret) {
    githubWebhookSecret = crypto.randomBytes(24).toString('hex');
    setSetting(db, 'trackers', JSON.stringify({ ...s, githubWebhookSecret }));
  }
  const autoEnv = env('OBZERVER_TRACKER_AUTO_CREATE') as Provider | undefined;
  return {
    github: ghEnv || s.github || null,
    linear: lnEnv || s.linear || null,
    autoCreate: (autoEnv && PROVIDERS.includes(autoEnv) ? autoEnv : s.autoCreate) || null,
    githubWebhookSecret,
    linearWebhookSecret: env('OBZERVER_LINEAR_WEBHOOK_SECRET') || s.linearWebhookSecret || '',
    source: { github: ghEnv ? 'env' : s.github ? 'settings' : null, linear: lnEnv ? 'env' : s.linear ? 'settings' : null },
  };
}

/** "https://github.com/acme/shop.git" → "acme/shop". */
export const normalizeRepo = (repo: string): string =>
  repo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/^git@github\.com:/, '').replace(/\.git$/, '').replace(/\/$/, '');

export const mask = (secret: string): string => (secret.length > 8 ? `${secret.slice(0, 4)}••••${secret.slice(-4)}` : '••••');

/** Settings for the dashboard: secrets masked. */
export function publicTrackerSettings(db: Db) {
  const s = trackerSettings(db);
  return {
    github: s.github ? { repo: s.github.repo, labels: s.github.labels, token: mask(s.github.token), source: s.source.github } : null,
    linear: s.linear ? { teamId: s.linear.teamId, teamName: s.linear.teamName ?? null, apiKey: mask(s.linear.apiKey), source: s.source.linear } : null,
    autoCreate: s.autoCreate,
    webhooks: {
      github: { path: '/api/integrations/github/webhook', secret: s.githubWebhookSecret },
      linear: { path: '/api/integrations/linear/webhook', secretSet: !!s.linearWebhookSecret },
    },
  };
}

export interface TrackerSettingsInput {
  github?: { token?: string; repo?: string; labels?: string[] | string } | null;
  linear?: { apiKey?: string; teamId?: string; teamName?: string } | null;
  autoCreate?: Provider | null;
  linearWebhookSecret?: string;
}

/** Save from the dashboard. A masked secret means "keep the stored one"; null removes a provider. */
export function saveTrackerSettings(db: Db, input: TrackerSettingsInput): void {
  const cur = stored(db);
  const next: Partial<TrackerSettings> = { ...cur };
  const keep = (v: string | undefined, old: string | undefined) => (v === undefined || v.includes('••••') ? old || '' : v.trim());
  if (input.github === null) next.github = null;
  else if (input.github) {
    const repo = normalizeRepo(input.github.repo ?? cur.github?.repo ?? '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new TrackerError('Repository must look like owner/name', 400);
    const token = keep(input.github.token, cur.github?.token);
    if (!token) throw new TrackerError('A GitHub token is required', 400);
    const labels = Array.isArray(input.github.labels) ? input.github.labels : String(input.github.labels ?? (cur.github?.labels || []).join(',')).split(',');
    next.github = { token, repo, labels: labels.map((l) => l.trim()).filter(Boolean) };
  }
  if (input.linear === null) next.linear = null;
  else if (input.linear) {
    const apiKey = keep(input.linear.apiKey, cur.linear?.apiKey);
    if (!apiKey) throw new TrackerError('A Linear API key is required', 400);
    const teamId = (input.linear.teamId ?? cur.linear?.teamId ?? '').trim();
    if (!teamId) throw new TrackerError('Pick a Linear team', 400);
    next.linear = { apiKey, teamId, teamName: input.linear.teamName ?? cur.linear?.teamName };
  }
  if (input.autoCreate !== undefined) {
    if (input.autoCreate !== null && !PROVIDERS.includes(input.autoCreate)) throw new TrackerError('autoCreate must be github, linear or null', 400);
    next.autoCreate = input.autoCreate;
  }
  if (input.linearWebhookSecret !== undefined) next.linearWebhookSecret = keep(input.linearWebhookSecret, cur.linearWebhookSecret);
  setSetting(db, 'trackers', JSON.stringify(next));
}

// ---------------------------------------------------------------- clients

interface Client {
  /** Check the credentials; Linear also lists the teams to pick from. */
  test(): Promise<{ ok: true; detail: string; teams?: Array<{ id: string; key: string; name: string }> }>;
  create(title: string, body: string): Promise<Ticket>;
  get(id: string): Promise<Ticket>;
  comment(id: string, body: string): Promise<void>;
  close(id: string): Promise<void>;
  reopen(id: string): Promise<void>;
}

async function http(url: string, init: RequestInit & { label: string }): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  } catch (e) {
    throw new TrackerError(`${init.label}: ${(e as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const msg = (body as { message?: string } | null)?.message || (typeof body === 'string' ? body.slice(0, 200) : res.statusText);
    throw new TrackerError(`${init.label} returned ${res.status}: ${msg}`, res.status === 401 || res.status === 403 || res.status === 404 ? 400 : 502);
  }
  return body;
}

export function githubClient(cfg: GithubConfig): Client {
  const base = GITHUB_API();
  const headers = {
    authorization: `Bearer ${cfg.token}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'obzerver', 'content-type': 'application/json',
  };
  const call = (method: string, p: string, body?: unknown) =>
    http(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), label: 'GitHub' }) as Promise<Row>;
  const toTicket = (i: Row): Ticket => ({
    provider: 'github', id: String(i.number), key: `#${i.number}`, url: i.html_url,
    state: i.state === 'open' ? 'open' : i.state_reason === 'not_planned' ? 'canceled' : 'closed',
    stateName: i.state === 'open' ? 'Open' : i.state_reason === 'not_planned' ? 'Closed (not planned)' : 'Closed',
  });
  const repo = `/repos/${cfg.repo}`;
  return {
    async test() {
      const r = await call('GET', repo);
      if (r.has_issues === false) throw new TrackerError(`Issues are turned off for ${cfg.repo}`, 400);
      return { ok: true, detail: `Connected to ${r.full_name || cfg.repo}` };
    },
    async create(title, body) { return toTicket(await call('POST', `${repo}/issues`, { title, body, labels: cfg.labels })); },
    async get(id) { return toTicket(await call('GET', `${repo}/issues/${id}`)); },
    async comment(id, body) { await call('POST', `${repo}/issues/${id}/comments`, { body }); },
    async close(id) { await call('PATCH', `${repo}/issues/${id}`, { state: 'closed', state_reason: 'completed' }); },
    async reopen(id) { await call('PATCH', `${repo}/issues/${id}`, { state: 'open' }); },
  };
}

export function linearClient(cfg: LinearConfig): Client {
  const gql = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const r = await http(LINEAR_API(), {
      method: 'POST', label: 'Linear',
      headers: { authorization: cfg.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    }) as { data?: T; errors?: Array<{ message: string }> };
    if (r.errors?.length) throw new TrackerError(`Linear: ${r.errors.map((e) => e.message).join('; ')}`, 400);
    return r.data as T;
  };
  type LIssue = { id: string; identifier: string; url: string; state: { type: string; name: string } };
  const fields = 'id identifier url state { type name }';
  const toTicket = (i: LIssue): Ticket => ({
    provider: 'linear', id: i.id, key: i.identifier, url: i.url, stateName: i.state.name,
    state: i.state.type === 'completed' ? 'closed' : i.state.type === 'canceled' ? 'canceled' : 'open',
  });
  // Workflow states differ per team: pick the first of the wanted type by position.
  const stateOfType = async (types: string[]): Promise<string> => {
    const d = await gql<{ team: { states: { nodes: Array<{ id: string; type: string; position: number }> } } }>(
      'query ObzTeamStates($id: String!) { team(id: $id) { states { nodes { id type position } } } }', { id: cfg.teamId });
    for (const t of types) {
      const s = d.team.states.nodes.filter((n) => n.type === t).sort((a, b) => a.position - b.position)[0];
      if (s) return s.id;
    }
    throw new TrackerError(`Linear team has no ${types.join('/')} state`, 400);
  };
  const setState = async (id: string, types: string[]) => {
    const stateId = await stateOfType(types);
    await gql('mutation ObzUpdate($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }', { id, stateId });
  };
  return {
    async test() {
      const d = await gql<{ viewer: { name: string }; teams: { nodes: Array<{ id: string; key: string; name: string }> } }>(
        'query ObzTest { viewer { name } teams { nodes { id key name } } }');
      return { ok: true, detail: `Connected as ${d.viewer.name}`, teams: d.teams.nodes };
    },
    async create(title, body) {
      const d = await gql<{ issueCreate: { success: boolean; issue: LIssue } }>(
        `mutation ObzCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${fields} } } }`,
        { input: { teamId: cfg.teamId, title, description: body } });
      if (!d.issueCreate.success) throw new TrackerError('Linear did not create the issue');
      return toTicket(d.issueCreate.issue);
    },
    async get(id) {
      const d = await gql<{ issue: LIssue }>(`query ObzIssue($id: String!) { issue(id: $id) { ${fields} } }`, { id });
      return toTicket(d.issue);
    },
    async comment(id, body) {
      await gql('mutation ObzComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }', { input: { issueId: id, body } });
    },
    close: (id) => setState(id, ['completed']),
    reopen: (id) => setState(id, ['unstarted', 'backlog', 'started']),
  };
}

export function clientFor(db: Db, provider: Provider): Client {
  const s = trackerSettings(db);
  if (provider === 'github' && s.github) return githubClient(s.github);
  if (provider === 'linear' && s.linear) return linearClient(s.linear);
  throw new TrackerError(`${PROVIDER_LABEL[provider]} is not connected (Integrations → ${PROVIDER_LABEL[provider]})`, 400);
}

/** Test connection with unsaved values (masked secrets fall back to the stored ones). */
export async function testTracker(db: Db, provider: Provider, input: TrackerSettingsInput): Promise<Awaited<ReturnType<Client['test']>>> {
  const cur = trackerSettings(db);
  const pick = (v: string | undefined, old: string | undefined) => (v && !v.includes('••••') ? v.trim() : old || '');
  if (provider === 'github') {
    const token = pick(input.github?.token, cur.github?.token);
    const repo = normalizeRepo(input.github?.repo || cur.github?.repo || '');
    if (!token || !repo) throw new TrackerError('Enter a token and a repository', 400);
    return githubClient({ token, repo, labels: [] }).test();
  }
  const apiKey = pick(input.linear?.apiKey, cur.linear?.apiKey);
  if (!apiKey) throw new TrackerError('Enter a Linear API key', 400);
  return linearClient({ apiKey, teamId: input.linear?.teamId || cur.linear?.teamId || '' }).test();
}

// ---------------------------------------------------------------- ticket body

const fence = (s: string) => '```\n' + s.replace(/```/g, '``​`') + '\n```';

/** Markdown with the context an engineer (or a coding agent) needs, from the issue's telemetry. */
export function ticketBody(db: Db, issue: Issue, provider: Provider, publicUrl: string | null): string {
  const out: string[] = [];
  out.push(`**Reported by Obzerver** · severity **${issue.severity}**${issue.service ? ` · app \`${issue.service}\`` : ''}`);
  if (issue.description) out.push('', issue.description);

  if (issue.sourceType === 'error' && issue.sourceRef) {
    const g = db.get('SELECT * FROM error_groups WHERE fingerprint = ?', issue.sourceRef);
    const last = db.get<{ stack: string | null; trace_id: string | null }>('SELECT stack, trace_id FROM errors WHERE fingerprint = ? ORDER BY ts DESC LIMIT 1', issue.sourceRef);
    const users = db.get<{ n: number }>('SELECT COUNT(DISTINCT user_id) n FROM errors WHERE fingerprint = ? AND user_id IS NOT NULL', issue.sourceRef)?.n ?? 0;
    if (g) {
      out.push('', '### Error', `\`${g.class}: ${String(g.message).slice(0, 300)}\``, '');
      if (g.operation) out.push(`- **Where:** \`${g.operation}\``);
      out.push(`- **Occurrences:** ${g.count} · **users affected:** ${users}`);
      out.push(`- **First seen:** ${new Date(g.first_seen).toISOString()}${g.first_version ? ` in release \`${g.first_version}\`` : ''}`);
      out.push(`- **Last seen:** ${new Date(g.last_seen).toISOString()}`);
      if (last?.stack) {
        const stack = String(last.stack).split('\n').slice(0, 15).join('\n');
        out.push('', provider === 'github' ? `<details><summary>Stack trace</summary>\n\n${fence(stack)}\n\n</details>` : `**Stack trace**\n\n${fence(stack)}`);
      }
    }
  } else if (issue.sourceType === 'execution' && issue.sourceRef) {
    const t = db.get('SELECT name, service, version, status, duration, ts, error_class, error_message FROM traces WHERE id = ?', Number(issue.sourceRef));
    if (t) {
      out.push('', '### Execution', `- **Operation:** \`${t.name}\`${t.status ? ` → ${t.status}` : ''} in ${Math.round(t.duration)} ms`);
      out.push(`- **When:** ${new Date(t.ts).toISOString()}${t.version ? ` · release \`${t.version}\`` : ''}`);
      if (t.error_class) out.push(`- **Error:** \`${t.error_class}: ${String(t.error_message || '').slice(0, 300)}\``);
    }
  } else if (issue.sourceType === 'operation' && issue.sourceRef) {
    out.push('', `- **Operation:** \`${issue.sourceRef}\``);
  }

  const link = publicUrl ? `${publicUrl.replace(/\/$/, '')}/issues/${issue.id}` : null;
  out.push('', '---');
  out.push(link ? `[Open in Obzerver](${link}) · issue #${issue.id}` : `Obzerver issue #${issue.id}`);
  out.push('When this ticket is closed, Obzerver checks the fix against live traffic and comments here with the result.');
  return out.join('\n');
}

// ---------------------------------------------------------------- linking and sync

function saveTicket(db: Db, issueId: number, t: Ticket, now = Date.now()): void {
  db.run('UPDATE issues SET ext_provider = ?, ext_id = ?, ext_key = ?, ext_url = ?, ext_state = ?, ext_synced = ?, updated = ? WHERE id = ?',
    t.provider, t.id, t.key, t.url, t.state, now, now, issueId);
}

/** Create a ticket for an issue and link it. */
export async function createTicket(db: Db, issueId: number, provider: Provider, publicUrl: string | null): Promise<Ticket> {
  const r = db.get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!r) throw new TrackerError('Issue not found', 404);
  if (r.ext_provider) throw new TrackerError(`Already linked to ${PROVIDER_LABEL[r.ext_provider as Provider]} ${r.ext_key}`, 409);
  const issue = issueRow(r);
  const t = await clientFor(db, provider).create(issue.title, ticketBody(db, issue, provider, publicUrl));
  saveTicket(db, issueId, t);
  addTimeline(db, issueId, `Linked to ${PROVIDER_LABEL[provider]} ${t.key}`);
  return t;
}

const OPEN_HERE: IssueStatus[] = ['open', 'in_progress', 'unverified'];
const DONE_HERE: IssueStatus[] = ['verifying', 'resolved', 'closed'];

/** Bring the issue in line with its ticket's state. Returns what happened (null = nothing to do). */
export function applyTicketState(db: Db, issueId: number, state: TicketState, stateName: string, now = Date.now()): string | null {
  const r = db.get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!r) return null;
  const prev = r.ext_state as TicketState | null;
  db.run('UPDATE issues SET ext_state = ?, ext_synced = ? WHERE id = ?', state, now, issueId);
  if (prev === state) return null;
  const where = `${PROVIDER_LABEL[r.ext_provider as Provider]} ${r.ext_key}`;
  const status = r.status as IssueStatus;
  if (state === 'closed' && OPEN_HERE.includes(status)) {
    resolveIssue(db, issueId, `${where} closed (${stateName})`, now);
    return 'resolved';
  }
  if (state === 'canceled' && status !== 'closed') {
    db.run("UPDATE issues SET status = 'closed' WHERE id = ?", issueId);
    addTimeline(db, issueId, `${where} canceled (${stateName}): closed without verification`, now);
    return 'canceled';
  }
  if (state === 'open' && DONE_HERE.includes(status) && prev && prev !== 'open') {
    db.run("UPDATE issues SET status = 'open', resolved_at = NULL WHERE id = ?", issueId);
    addTimeline(db, issueId, `${where} reopened`, now);
    return 'reopened';
  }
  return null;
}

/** Poll linked tickets and apply their state. Runs every couple of minutes; webhooks make it instant. */
export async function syncTickets(db: Db, log?: (m: string) => void, now = Date.now()): Promise<number> {
  const rows = db.all(`SELECT id, ext_provider, ext_id FROM issues WHERE ext_provider IS NOT NULL
    AND (status != 'closed' OR updated > ?) ORDER BY ext_synced ASC LIMIT 50`, now - 7 * 86400e3);
  let changed = 0;
  for (const r of rows) {
    try {
      const t = await clientFor(db, r.ext_provider as Provider).get(r.ext_id);
      if (applyTicketState(db, r.id, t.state, t.stateName, now)) changed++;
    } catch (e) { log?.(`ticket sync #${r.id}: ${(e as Error).message}`); }
  }
  return changed;
}

async function safely(db: Db, issueId: number, what: string, fn: () => Promise<unknown>, log?: (m: string) => void): Promise<void> {
  try { await fn(); } catch (e) {
    const msg = `${what} failed: ${(e as Error).message}`;
    addTimeline(db, issueId, msg);
    log?.(`issue #${issueId}: ${msg}`);
  }
}

/** An issue was resolved in Obzerver: close its ticket. */
export async function onIssueResolved(db: Db, issueId: number, log?: (m: string) => void): Promise<void> {
  const r = db.get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!r?.ext_provider || r.ext_state !== 'open') return;
  const client = clientFor(db, r.ext_provider as Provider);
  await safely(db, issueId, `Closing ${r.ext_key}`, async () => {
    await client.close(r.ext_id);
    await client.comment(r.ext_id, r.status === 'verifying'
      ? 'Marked resolved in Obzerver. Verifying the fix against live traffic; the result will be posted here.'
      : 'Marked resolved in Obzerver.');
    db.run("UPDATE issues SET ext_state = 'closed', ext_synced = ? WHERE id = ?", Date.now(), issueId);
  }, log);
}

/** Verification finished: report on the ticket, and reopen it when the fix did not hold. */
export async function onVerification(db: Db, changes: VerificationChange[], log?: (m: string) => void): Promise<void> {
  for (const c of changes) {
    const r = db.get('SELECT * FROM issues WHERE id = ?', c.issueId);
    if (!r?.ext_provider) continue;
    const client = clientFor(db, r.ext_provider as Provider);
    const release = r.fix_version ? ` in release \`${r.fix_version}\`` : '';
    if (c.status === 'closed') {
      await safely(db, c.issueId, `Reporting to ${r.ext_key}`, async () => {
        await client.comment(r.ext_id, `✅ **Verified fixed by Obzerver**${release}. ${c.reason}`);
        if (r.ext_state === 'open') { await client.close(r.ext_id); db.run("UPDATE issues SET ext_state = 'closed' WHERE id = ?", c.issueId); }
      }, log);
    } else if (c.status === 'open') {
      await safely(db, c.issueId, `Reopening ${r.ext_key}`, async () => {
        await client.reopen(r.ext_id);
        await client.comment(r.ext_id, `🔁 **Reopened by Obzerver: the fix did not hold**${release}. ${c.reason}`);
        db.run("UPDATE issues SET ext_state = 'open', ext_synced = ? WHERE id = ?", Date.now(), c.issueId);
      }, log);
    } else if (c.status === 'unverified') {
      await safely(db, c.issueId, `Reporting to ${r.ext_key}`, () => client.comment(r.ext_id,
        '⚠️ **Obzerver could not verify this fix** after 7 days (not enough traffic on the affected code). Close it manually if you are confident.'), log);
    }
  }
}

// ---------------------------------------------------------------- webhooks

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function verifyGithubSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  return safeEqual(`sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`, header);
}

export function verifyLinearSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!secret || !header) return false;
  return safeEqual(crypto.createHmac('sha256', secret).update(raw).digest('hex'), header);
}

/** GitHub `issues` event → the linked issue (matched by repository and number). */
export function handleGithubEvent(db: Db, event: string | undefined, payload: Row): string {
  if (event === 'ping') return 'pong';
  if (event !== 'issues' || !payload?.issue) return 'ignored';
  const repo = trackerSettings(db).github?.repo;
  if (repo && String(payload.repository?.full_name || '').toLowerCase() !== repo.toLowerCase()) return 'other repository';
  const r = db.get<{ id: number }>("SELECT id FROM issues WHERE ext_provider = 'github' AND ext_id = ?", String(payload.issue.number));
  if (!r) return 'not linked';
  const i = payload.issue;
  const state: TicketState = i.state === 'open' ? 'open' : i.state_reason === 'not_planned' ? 'canceled' : 'closed';
  return applyTicketState(db, r.id, state, state === 'open' ? 'Open' : state === 'canceled' ? 'Closed (not planned)' : 'Closed') || 'no change';
}

/** Linear `Issue` update → the linked issue (matched by Linear issue id). */
export function handleLinearEvent(db: Db, payload: Row): string {
  if (payload?.type !== 'Issue' || !payload.data?.id) return 'ignored';
  const r = db.get<{ id: number }>("SELECT id FROM issues WHERE ext_provider = 'linear' AND ext_id = ?", String(payload.data.id));
  if (!r) return 'not linked';
  const type = payload.data.state?.type as string | undefined;
  if (!type) return 'no state';
  const state: TicketState = type === 'completed' ? 'closed' : type === 'canceled' ? 'canceled' : 'open';
  return applyTicketState(db, r.id, state, payload.data.state?.name || type) || 'no change';
}
