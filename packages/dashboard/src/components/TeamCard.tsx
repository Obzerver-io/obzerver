// 0.27.0: Settings → Team. Who can sign in, invites by link (and email when SMTP is set up), reset links for anyone
// locked out. 0.27.1: roles, and a different role per project. On a server without accounts: create the first one here, which turns sign-in on.
import { Fragment, useState } from 'react';
import { Users, Mail, Link2, Trash2, UserPlus, FolderKanban } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useAuth, ROLE_LABEL, type Role, type ProjectRole } from '../lib/auth';
import { Ago, Card, CopyButton, ErrorBox, Spinner, StateTag } from './ui';
import { Input, Select } from './form';
import { useWin } from '../lib/ctx';
import { hasPlus } from '../lib/plus';

interface Member { id: number; email: string; name: string; role: Role; projects: Record<string, ProjectRole>; created: number; lastLogin: number | null; disabled: boolean; password?: boolean; signIns?: string[] }

/** 0.27.3: how someone signs in: "Password · Google". */
const PROVIDER: Record<string, string> = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub' };
const howIn = (u: Member) => [...(u.password === false ? [] : ['Password']), ...(u.signIns ?? []).map((id) => PROVIDER[id.split('-')[0]] ?? 'SSO')].join(' · ');
interface Invite { id: number; email: string; role: Role; created: number; expires: number; createdBy: string | null }
interface TeamData {
  users: Member[]; invites: Invite[]; emailReady: boolean; canManage: boolean; you: number; yourRole: Role;
  projects: { slug: string; name: string }[]; roles: { role: Role; info: string }[]; projectRoles: { role: ProjectRole; info: string }[];
}

export function TeamCard() {
  const { auth, refresh } = useAuth();
  if (auth && auth.setup) return <FirstAccountCard onDone={refresh} />;
  return <Team />;
}

const roleKind = (r: Role | ProjectRole) => (r === 'owner' ? 'good' : r === 'admin' ? 'warn' : 'neutral');

/** "All projects", or the exceptions: "Admin in Payments · no access to Staging". */
function projectSummary(u: Member, projects: TeamData['projects']): string {
  if (u.role === 'owner') return 'All projects';
  const name = (slug: string) => projects.find((p) => p.slug === slug)?.name ?? slug;
  const ex = Object.entries(u.projects).map(([slug, r]) => (r === 'none' ? `no access to ${name(slug)}` : `${ROLE_LABEL[r]} in ${name(slug)}`));
  return ex.length ? ex.join(' · ') : 'All projects';
}

function Team() {
  const { refresh } = useAuth();
  const { data, error, reload } = useApi<TeamData>('/api/team');
  const [email, setEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('member');
  const { meta } = useWin();
  const [open, setOpen] = useState<number | null>(null);
  const [made, setMade] = useState<{ what: string; link: string; emailed: boolean; to: string } | null>(null);
  const [err, setErr] = useState('');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const act = async (fn: () => Promise<unknown>) => { setErr(''); try { await fn(); reload(); refresh(); } catch (x) { setErr((x as Error).message); } };
  const owner = data.yourRole === 'owner';
  // Admins manage everyone but owners, and can't change themselves or make owners.
  const canEdit = (u: Member) => data.canManage && u.id !== data.you && (owner || u.role !== 'owner');
  const roles = data.roles.filter((r) => owner || r.role !== 'owner');
  const multi = data.projects.length > 1;
  // 0.28.1: a different role per project is Obzerver Plus; without it the column only says what each person has.
  const perProject = hasPlus(meta, 'identity');
  return (
    <Card title={<span id="team" className="inline-flex items-center gap-2"><Users size={14} className="text-mute" />Team</span>} sub={`${data.users.length} account${data.users.length === 1 ? '' : 's'}: everyone signs in with their own`}>
      <div className="flex flex-col gap-4 text-[12.5px]">
        <table className="w-full">
          <thead><tr className="text-mute text-left"><th className="font-normal py-1">Name</th><th className="font-normal">Email</th><th className="font-normal">Role</th>{multi && <th className="font-normal">Projects</th>}<th className="font-normal">Last sign-in</th><th /></tr></thead>
          <tbody>{data.users.map((u) => (
            <Fragment key={u.id}>
              <tr className={`border-t border-line ${u.disabled ? 'opacity-55' : ''}`}>
                <td className="py-2 font-medium">{u.name}{u.id === data.you && <span className="text-mute font-normal"> (you)</span>}</td>
                <td className="text-ink2">{u.email}<div className="text-mute text-[11px]">{howIn(u)}</div></td>
                <td>{u.disabled ? <StateTag kind="neutral">Disabled</StateTag> : canEdit(u) ? (
                  <Select className="select h-7 w-[112px] text-[12px]" aria-label={`Role of ${u.name}`} value={u.role} onChange={(e) => {
                    const role = e.target.value as Role;
                    if (role === 'owner' && !confirm(`Make ${u.name} an owner? Owners can do everything, including removing you.`)) return;
                    act(() => api(`/api/team/${u.id}`, { method: 'POST', json: { role } }));
                  }}>{roles.map((r) => <option key={r.role} value={r.role}>{ROLE_LABEL[r.role]}</option>)}</Select>
                ) : <StateTag kind={roleKind(u.role)}>{ROLE_LABEL[u.role]}</StateTag>}</td>
                {multi && <td className="text-ink2">
                  {perProject && canEdit(u) && u.role !== 'owner' ? (
                    <button className="link inline-flex items-center gap-1" onClick={() => setOpen(open === u.id ? null : u.id)}><FolderKanban size={12} />{projectSummary(u, data.projects)}</button>
                  ) : projectSummary(u, data.projects)}
                </td>}
                <td className="text-ink2">{u.lastLogin ? <Ago ts={u.lastLogin} /> : 'never'}</td>
                <td className="text-right whitespace-nowrap">
                  {canEdit(u) && (
                    <span className="inline-flex gap-1">
                      <button className="btn btn-ghost h-7 text-[12px]" title="A link to set a new password" onClick={() => act(async () => { const r = await api<{ link: string; emailed: boolean }>(`/api/team/${u.id}/reset`, { method: 'POST' }); setMade({ what: 'Reset link', ...r, to: u.email }); })}><Link2 size={12} />Reset link</button>
                      <button className="btn btn-ghost h-7 text-[12px]" onClick={() => act(() => api(`/api/team/${u.id}`, { method: 'POST', json: { disabled: !u.disabled } }))}>{u.disabled ? 'Enable' : 'Disable'}</button>
                      <button className="btn btn-ghost h-7 px-2" title="Remove" aria-label={`Remove ${u.name}`} onClick={() => confirm(`Remove ${u.name}? They are signed out at once.`) && act(() => api(`/api/team/${u.id}`, { method: 'DELETE' }))}><Trash2 size={12} /></button>
                    </span>
                  )}
                </td>
              </tr>
              {open === u.id && multi && perProject && canEdit(u) && u.role !== 'owner' && (
                <tr><td colSpan={6} className="pb-3">
                  <div className="rounded-md border border-line bg-[#101016] px-3 py-2 flex flex-col gap-1.5">
                    <div className="text-mute">{u.name} is {u.role === 'admin' ? 'an' : 'a'} {ROLE_LABEL[u.role].toLowerCase()} by default. A different role in a project:</div>
                    {data.projects.map((p) => (
                      <div key={p.slug} className="flex items-center gap-3">
                        <span className="w-[160px] truncate">{p.name}</span>
                        <Select className="select h-7 w-[210px] text-[12px]" aria-label={`Role of ${u.name} in ${p.name}`} value={u.projects[p.slug] ?? ''}
                          onChange={(e) => act(() => api(`/api/team/${u.id}/projects`, { method: 'PUT', json: { project: p.slug, role: e.target.value || null } }))}>
                          <option value="">{`Their default (${ROLE_LABEL[u.role]})`}</option>
                          {data.projectRoles.filter((r) => r.role !== u.role).map((r) => <option key={r.role} value={r.role}>{ROLE_LABEL[r.role]}</option>)}
                        </Select>
                      </div>
                    ))}
                  </div>
                </td></tr>
              )}
            </Fragment>
          ))}</tbody>
        </table>

        {data.canManage && (
          <div className="flex flex-col gap-2">
            <form className="flex items-center gap-2 flex-wrap" onSubmit={(e) => { e.preventDefault(); act(async () => { const r = await api<{ link: string; emailed: boolean; invite: Invite }>('/api/team/invites', { method: 'POST', json: { email, role: inviteRole } }); setMade({ what: 'Invite link', link: r.link, emailed: r.emailed, to: r.invite.email }); setEmail(''); }); }}>
              <Input type="email" className="input h-8 w-[280px]" placeholder="colleague@company.com" value={email} onChange={(e) => setEmail(e.target.value)} />
              <Select className="select h-8 w-[112px]" aria-label="Role for the invite" value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>{roles.map((r) => <option key={r.role} value={r.role}>{ROLE_LABEL[r.role]}</option>)}</Select>
              <button className="btn btn-primary h-8" disabled={!email.trim()}><UserPlus size={13} />Invite</button>
              <span className="text-mute">{data.emailReady ? 'They get an email with a link, and you get the link too.' : 'You get a link to send them. With SMTP set up (Integrations → Email), it is emailed too.'}</span>
            </form>
            {made && (
              <div className="rounded-md border border-line px-3 py-2 flex items-center gap-2 flex-wrap bg-[#101016]">
                {made.emailed ? <Mail size={13} className="text-good" /> : <Link2 size={13} className="text-mute" />}
                <span className="text-ink2">{made.what} for {made.to}{made.emailed ? ' (emailed)' : ''}: works once, for {made.what === 'Invite link' ? '7 days' : '24 hours'}.</span>
                <span className="mono text-[11.5px] text-ink truncate max-w-[420px]">{made.link}</span>
                <CopyButton className="btn h-7 text-[12px] ml-auto" text={made.link} label="Copy link" />
              </div>
            )}
            {data.invites.length > 0 && (
              <div className="flex flex-col gap-1">
                <div className="text-mute">Waiting to join</div>
                {data.invites.map((i) => (
                  <div key={i.id} className="flex items-center gap-3 border-t border-line pt-1.5">
                    <span>{i.email}</span>
                    <StateTag kind={roleKind(i.role)}>{ROLE_LABEL[i.role]}</StateTag>
                    <span className="text-mute">invited <Ago ts={i.created} />{i.createdBy ? ` by ${i.createdBy}` : ''} · {inTime(i.expires)}</span>
                    {(owner || i.role !== 'owner') && <button className="btn btn-ghost h-7 text-[12px] ml-auto" onClick={() => act(() => api(`/api/team/invites/${i.id}`, { method: 'DELETE' }))}>Cancel</button>}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {err && <div className="text-bad">{err}</div>}

        <div className="grid grid-cols-1 @lg:grid-cols-2 gap-x-6 gap-y-1 border-t border-line pt-3 text-[12px]">
          {data.roles.map((r) => <div key={r.role}><span className="font-medium">{ROLE_LABEL[r.role]}</span> <span className="text-mute">{r.info}</span></div>)}
        </div>
      </div>
    </Card>
  );
}

/** On a server without accounts (open on this machine): create the owner, which turns sign-in on. */
function FirstAccountCard({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ name: '', email: '', password: '' });
  const [err, setErr] = useState('');
  return (
    <Card title={<span id="team" className="inline-flex items-center gap-2"><Users size={14} className="text-mute" />Team</span>} sub="no accounts yet: anyone who can open this dashboard can use it">
      <form className="flex items-end gap-3 flex-wrap text-[12.5px]" onSubmit={async (e) => {
        e.preventDefault(); setErr('');
        try { await api('/api/auth/setup', { method: 'POST', json: f }); onDone(); } catch (x) { setErr((x as Error).message); }
      }}>
        <div className="w-full text-ink2">Create the owner account to require signing in. Then invite your team.</div>
        <label className="flex flex-col gap-1"><span className="text-ink2">Your name</span><Input className="input h-8 w-[180px]" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label className="flex flex-col gap-1"><span className="text-ink2">Email</span><Input type="email" className="input h-8 w-[220px]" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label className="flex flex-col gap-1"><span className="text-ink2">Password</span><Input type="password" autoComplete="new-password" className="input h-8 w-[200px]" placeholder="At least 10 characters" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        <button className="btn btn-primary h-8">Create account</button>
        {err && <div className="w-full text-bad">{err}</div>}
      </form>
    </Card>
  );
}

/** "expires in 6 days", "expires in 5 hours": the time left on a link. */
function inTime(ts: number): string {
  const ms = ts - Date.now();
  if (ms <= 0) return 'expired';
  const h = ms / 3600e3;
  return h >= 36 ? `expires in ${Math.round(h / 24)} days` : h >= 1.5 ? `expires in ${Math.round(h)} hours` : 'expires within the hour';
}
