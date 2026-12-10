// 0.27.0: your account: who you are, your password, and every device signed in to it.
// 0.27.3: the providers you sign in with (Google, Microsoft, GitHub, OIDC): connect and disconnect.
import { useEffect, useState } from 'react';
import { KeyRound, LogIn, LogOut, MonitorSmartphone, UserRound } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { signOut, initials, ROLE_LABEL, type Role, type SsoOption } from '../lib/auth';
import { SsoButtons } from '../components/AuthPages';
import { Ago, Card, ErrorBox, PageHeader, Spinner, StateTag } from '../components/ui';
import { Input } from '../components/form';

interface Session { id: string; created: number; lastSeen: number; userAgent: string | null; ip: string | null; current: boolean }
interface Identity { id: number; provider: string; name: string; email: string | null; created: number; lastUsed: number | null }
interface AccountData { user: { name: string; email: string; role: string; password: boolean }; sessions: Session[]; identities: Identity[]; providers: SsoOption[] }

/** "Chrome on macOS" from a user agent: enough to recognise a device. */
export function deviceOf(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici|python|Go-http/i.test(ua) ? 'A script' : 'A browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export default function AccountPage() {
  const { data, error, reload } = useApi<AccountData>('/api/account');
  // What came back from connecting a provider (?connected=… or ?sso_error=…), shown once.
  const [back] = useState(() => { const q = new URLSearchParams(window.location.search); return { connected: q.get('connected'), error: q.get('sso_error') }; });
  useEffect(() => { if (back.connected || back.error) window.history.replaceState(null, '', window.location.pathname); }, [back]);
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
      {(data.identities.length > 0 || data.providers.length > 0) && <SignInsCard data={data} back={back} onChange={reload} />}
      <PasswordCard hasPassword={data.user.password} onDone={reload} />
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

function SignInsCard({ data, back, onChange }: { data: AccountData; back: { connected: string | null; error: string | null }; onChange: () => void }) {
  const [err, setErr] = useState('');
  const unconnected = data.providers.filter((p) => !data.identities.some((i) => i.provider === p.id));
  const connected = back.connected ? data.providers.find((p) => p.id === back.connected)?.name ?? back.connected : null;
  return (
    <Card title={<span className="inline-flex items-center gap-2"><LogIn size={14} className="text-mute" />Sign-in with</span>} sub="providers you can sign in with instead of a password">
      <div className="flex flex-col gap-3 text-[12.5px]">
        {connected && <div className="text-good">{connected} is connected: you can sign in with it now.</div>}
        {(back.error || err) && <div className="text-bad">{back.error || err}</div>}
        {data.identities.length > 0 && (
          <table className="w-full">
            <tbody>{data.identities.map((i) => (
              <tr key={i.id} className="border-t border-line first:border-t-0">
                <td className="py-2 font-medium w-[180px]">{i.name}</td>
                <td className="text-ink2">{i.email ?? '—'}</td>
                <td className="text-ink2">connected <Ago ts={i.created} />{i.lastUsed ? <> · last used <Ago ts={i.lastUsed} /></> : null}</td>
                <td className="text-right"><button className="btn btn-ghost h-7 text-[12px]" onClick={async () => {
                  setErr('');
                  try { await api(`/api/account/identities/${i.id}`, { method: 'DELETE' }); onChange(); } catch (x) { setErr((x as Error).message); }
                }}>Disconnect</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {unconnected.length > 0 && <div className="flex flex-col gap-1.5 max-w-[300px]"><SsoButtons options={unconnected} link /></div>}
      </div>
    </Card>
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
