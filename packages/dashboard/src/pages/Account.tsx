// 0.27.0: your account: who you are, your password, and every device signed in to it.
// 0.27.4: your own MCP tokens: agents act as you, with your role.
import { useState } from 'react';
import { KeyRound, LogOut, MonitorSmartphone, UserRound, Bot, Trash2 } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { signOut, initials, ROLE_LABEL, type Role } from '../lib/auth';
import { Ago, Card, CopyButton, ErrorBox, PageHeader, Spinner, StateTag } from '../components/ui';
import { Input, Select } from '../components/form';

interface Session { id: string; created: number; lastSeen: number; userAgent: string | null; ip: string | null; current: boolean }
interface AccountData { user: { name: string; email: string; role: string; password: boolean }; sessions: Session[] }

/** "Chrome on macOS" from a user agent: enough to recognise a device. */
export function deviceOf(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici|python|Go-http/i.test(ua) ? 'A script' : 'A browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export default function AccountPage() {
  const { data, error, reload } = useApi<AccountData>('/api/account');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const others = data.sessions.filter((s) => !s.current).length;
  return (
    <div className="flex flex-col gap-4 max-w-[860px]">
      <PageHeader icon={<UserRound size={18} className="text-brand" />} title="Your account" sub="how you sign in to Obzerver" />
      <Card title="You">
        <div className="flex items-center gap-3">
          <span className="w-10 h-10 rounded-full grid place-items-center text-[14px] font-semibold bg-[rgba(255,61,127,.15)] text-brand">{initials(data.user.name)}</span>
          <div className="flex flex-col">
            <span className="text-[14px] font-medium">{data.user.name}</span>
            <span className="text-[12.5px] text-mute">{data.user.email}</span>
          </div>
          <StateTag kind={data.user.role === 'owner' ? 'good' : data.user.role === 'admin' ? 'warn' : 'neutral'}>{ROLE_LABEL[data.user.role as Role] ?? data.user.role}</StateTag>
          <button className="btn h-8 ml-auto" onClick={signOut}><LogOut size={13} />Sign out</button>
        </div>
      </Card>
      <PasswordCard hasPassword={data.user.password} onDone={reload} />
      <McpTokensCard />
      <Card title={<span className="inline-flex items-center gap-2"><MonitorSmartphone size={14} className="text-mute" />Signed in</span>} sub="each device stays signed in for 30 days after it was last used"
        right={others > 0 ? <button className="btn h-7 text-[12px]" onClick={async () => { await api('/api/account/sessions/revoke-others', { method: 'POST' }); reload(); }}>Sign out everywhere else</button> : undefined}>
        <table className="w-full text-[12.5px]">
          <thead><tr className="text-mute text-left"><th className="font-normal py-1">Device</th><th className="font-normal">Address</th><th className="font-normal">Signed in</th><th className="font-normal">Last used</th><th /></tr></thead>
          <tbody>{data.sessions.map((s) => (
            <tr key={s.id} className="border-t border-line">
              <td className="py-2">{deviceOf(s.userAgent)}{s.current && <span className="ml-2"><StateTag kind="good">This device</StateTag></span>}</td>
              <td className="mono text-ink2">{s.ip ?? '—'}</td>
              <td className="text-ink2"><Ago ts={s.created} /></td>
              <td className="text-ink2">{s.current ? 'now' : <Ago ts={s.lastSeen} />}</td>
              <td className="text-right">{!s.current && <button className="btn btn-ghost h-7 text-[12px]" onClick={async () => { await api(`/api/account/sessions/${s.id}`, { method: 'DELETE' }); reload(); }}>Sign out</button>}</td>
            </tr>
          ))}</tbody>
        </table>
      </Card>
    </div>
  );
}

function PasswordCard({ hasPassword, onDone }: { hasPassword: boolean; onDone: () => void }) {
  const [f, setF] = useState({ current: '', next: '' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Card title={<span className="inline-flex items-center gap-2"><KeyRound size={14} className="text-mute" />Password</span>} sub={hasPassword ? 'changing it signs out every other device' : 'you sign in through a provider; a password lets you sign in without it too'}>
      <form className="flex items-end gap-3 flex-wrap text-[12.5px]" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setMsg(null);
        try {
          const r = await api<{ signedOut: number }>('/api/account/password', { method: 'POST', json: f });
          setF({ current: '', next: '' });
          setMsg({ ok: true, text: `Password ${hasPassword ? 'changed' : 'set'}.${r.signedOut ? ` ${r.signedOut} other device${r.signedOut === 1 ? ' was' : 's were'} signed out.` : ''}` });
          onDone();
        } catch (x) { setMsg({ ok: false, text: (x as Error).message }); } finally { setBusy(false); }
      }}>
        {hasPassword && <label className="flex flex-col gap-1"><span className="text-ink2">Current password</span><Input type="password" autoComplete="current-password" className="input h-8 w-[220px]" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>}
        <label className="flex flex-col gap-1"><span className="text-ink2">New password</span><Input type="password" autoComplete="new-password" className="input h-8 w-[220px]" placeholder="At least 10 characters" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
        <button className="btn btn-primary h-8" disabled={busy || (hasPassword && !f.current) || !f.next}>{busy ? 'Saving…' : hasPassword ? 'Change password' : 'Set a password'}</button>
        {msg && <span className={msg.ok ? 'text-good' : 'text-bad'}>{msg.text}</span>}
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- 0.27.4: personal MCP tokens

interface PersonalToken { id: number; name: string; prefix: string; created: number; lastUsed: number | null; lastProject: string | null }

function McpTokensCard() {
  const { data, reload } = useApi<{ tokens: PersonalToken[]; url: string; projects: { slug: string; name: string }[] }>('/api/account/tokens');
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [project, setProject] = useState('default');
  const [err, setErr] = useState('');
  if (!data) return null;
  const token = fresh ?? '<your token>';
  const url = `${data.url}${project === 'default' ? '' : `?project=${encodeURIComponent(project)}`}`;
  const claudeCmd = `claude mcp add --transport http obzerver ${url} --header "Authorization: Bearer ${token}"`;
  const mcpJson = JSON.stringify({ mcpServers: { obzerver: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
  const projectName = (slug: string | null) => data.projects.find((p) => p.slug === slug)?.name ?? slug;
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Bot size={14} className="text-mute" />MCP tokens</span>} sub="for Claude Code, Cursor and other agents: they act as you, with your role, in the projects you can see">
      <div className="flex flex-col gap-3 text-[12.5px]">
        {data.tokens.length > 0 && (
          <table className="w-full">
            <thead><tr className="text-mute text-left"><th className="font-normal py-1">Name</th><th className="font-normal">Token</th><th className="font-normal">Made</th><th className="font-normal">Last used</th><th /></tr></thead>
            <tbody>{data.tokens.map((t) => (
              <tr key={t.id} className="border-t border-line">
                <td className="py-2 font-medium">{t.name}</td>
                <td className="mono text-[11.5px] text-ink2">{t.prefix}…</td>
                <td className="text-ink2"><Ago ts={t.created} /></td>
                <td className="text-ink2">{t.lastUsed ? <><Ago ts={t.lastUsed} />{t.lastProject && data.projects.length > 1 ? ` · ${projectName(t.lastProject)}` : ''}</> : 'never'}</td>
                <td className="text-right"><button className="btn btn-ghost h-7 px-2" title="Revoke" aria-label={`Revoke ${t.name}`} onClick={async () => {
                  if (!confirm(`Revoke "${t.name}"? Agents using it stop working at once.`)) return;
                  await api(`/api/account/tokens/${t.id}`, { method: 'DELETE' }); reload();
                }}><Trash2 size={12} /></button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        <form className="flex items-center gap-2 flex-wrap" onSubmit={async (e) => {
          e.preventDefault(); setErr('');
          try { const r = await api<{ token: string }>('/api/account/tokens', { method: 'POST', json: { name } }); setFresh(r.token); setName(''); reload(); } catch (x) { setErr((x as Error).message); }
        }}>
          <Input className="input h-8 w-[300px]" placeholder="Name, e.g. Claude Code on my laptop" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn btn-primary h-8">Make a token</button>
          {err && <span className="text-bad">{err}</span>}
        </form>
        {fresh && (
          <div className="rounded-lg border border-[#3b3315] bg-[#1d1a0e] p-3 flex flex-col gap-2">
            <div><b>Copy the token now.</b> <span className="text-ink2">Only its hash is kept, so it can't be shown again.</span></div>
            <div className="flex items-center gap-2"><div className="code flex-1 !py-2 break-all">{fresh}</div><CopyButton text={fresh} className="btn h-8" /></div>
          </div>
        )}
        <div className="flex items-center gap-2">
          <span className="text-ink2">Connect to</span>
          <Select className="select h-7 w-[200px] text-[12px]" value={project} onChange={(e) => setProject(e.target.value)}>{data.projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}</Select>
          <span className="text-mute">one MCP server entry per project</span>
        </div>
        <div>
          <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Claude Code</span><CopyButton text={claudeCmd} className="btn h-6 text-[11px]" /></div>
          <div className="code">{claudeCmd}</div>
        </div>
        <details>
          <summary className="cursor-pointer text-ink2 text-[12px]">Cursor / generic mcp.json</summary>
          <div className="mt-1 flex justify-end"><CopyButton text={mcpJson} className="btn h-6 text-[11px]" /></div>
          <div className="code mt-1">{mcpJson}</div>
        </details>
      </div>
    </Card>
  );
}
