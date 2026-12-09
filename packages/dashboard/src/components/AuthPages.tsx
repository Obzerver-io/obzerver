// 0.27.0: the pages before the dashboard: sign in, create the first account, accept an invite, set a new password.
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { Input } from './form';
import { Logo, Wordmark } from './Layout';
import { Spinner } from './ui';

function Frame({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="h-full overflow-y-auto flex flex-col items-center justify-center gap-10 px-6 py-10">
      <div className="flex flex-col items-center gap-6 text-center">
        <div className="flex items-center gap-[18px] max-[480px]:scale-[0.72]"><Logo size={88} /><Wordmark size={64} /></div>
        <p className="m-0 text-[15px] text-[#a3a3b8]">Know your app is healthy. Zero-config observability for Express and Fastify.</p>
      </div>
      <div className={`card p-5 w-full ${wide ? 'max-w-[380px]' : 'max-w-[340px]'} flex flex-col gap-3`}>{children}</div>
    </div>
  );
}

const Field = ({ id, label, hint, ...p }: { id: string; label: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) => (
  <div className="flex flex-col gap-1">
    <label className="text-[12.5px] text-ink2" htmlFor={id}>{label}</label>
    <Input id={id} className="input h-9" {...p} />
    {hint && <div className="text-[11.5px] text-mute">{hint}</div>}
  </div>
);

function useSubmit(fn: () => Promise<void>) {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try { await fn(); } catch (x) { setErr((x as Error).message || 'Something went wrong'); } finally { setBusy(false); }
  };
  return { err, busy, submit };
}

const PW_HINT = 'At least 10 characters.';

/** Sign in: with an account (email and password), or with the dashboard password on a server without accounts. */
export function SignIn({ accounts, onDone }: { accounts: boolean; onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [pw, setPw] = useState('');
  const { err, busy, submit } = useSubmit(async () => { await api('/api/auth/login', { method: 'POST', json: accounts ? { email, password: pw } : { password: pw } }); onDone(); });
  return (
    <Frame>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {accounts && <Field id="obz-email" label="Email" type="email" autoComplete="username" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />}
        <Field id="obz-password" label={accounts ? 'Password' : 'Dashboard password'} type="password" autoComplete="current-password" autoFocus={!accounts} placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {err && <div className="text-[#ff8a8a] text-[12px]">{err}</div>}
        <button className="btn btn-primary justify-center h-9" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        {accounts && <div className="text-[11.5px] text-mute">Forgot your password? Ask an owner of this Obzerver for a reset link.</div>}
      </form>
    </Frame>
  );
}

/** The first account: its owner. On a server that had a dashboard password, only someone who knows it can create it. */
export function FirstAccount({ needsPassword, onDone }: { needsPassword: boolean; onDone: () => void }) {
  const [f, setF] = useState({ email: '', name: '', password: '', currentPassword: '' });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const { err, busy, submit } = useSubmit(async () => { await api('/api/auth/setup', { method: 'POST', json: f }); onDone(); });
  return (
    <Frame wide>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div>
          <div className="text-[14px] font-semibold">Create the owner account</div>
          <div className="text-[12.5px] text-mute mt-1">{needsPassword ? 'Obzerver now has accounts: everyone signs in with their own. You create the first one, then invite the rest of the team. The shared dashboard password stops working once this account exists.' : 'Everyone will sign in with their own account. You create the first one, then invite the rest of the team.'}</div>
        </div>
        {needsPassword && <Field id="obz-current" label="Current dashboard password" type="password" autoComplete="current-password" autoFocus value={f.currentPassword} onChange={set('currentPassword')} hint="Proves you may set this server up." />}
        <Field id="obz-name" label="Your name" autoComplete="name" autoFocus={!needsPassword} value={f.name} onChange={set('name')} />
        <Field id="obz-email" label="Email" type="email" autoComplete="username" value={f.email} onChange={set('email')} />
        <Field id="obz-new" label="Password" type="password" autoComplete="new-password" value={f.password} onChange={set('password')} hint={PW_HINT} />
        {err && <div className="text-[#ff8a8a] text-[12px]">{err}</div>}
        <button className="btn btn-primary justify-center h-9" disabled={busy}>{busy ? 'Creating…' : 'Create account'}</button>
      </form>
    </Frame>
  );
}

/** /invite/:token and /reset/:token: what the link is, then using it. */
export function LinkPage({ kind, token }: { kind: 'invite' | 'reset'; token: string }) {
  const [info, setInfo] = useState<{ email: string } | null | 'gone'>(null);
  const [f, setF] = useState({ name: '', password: '' });
  useEffect(() => { api<{ email: string }>(`/api/auth/link/${kind}/${encodeURIComponent(token)}`).then(setInfo).catch(() => setInfo('gone')); }, [kind, token]);
  const { err, busy, submit } = useSubmit(async () => {
    await api(`/api/auth/${kind}/${encodeURIComponent(token)}`, { method: 'POST', json: kind === 'invite' ? f : { password: f.password } });
    window.location.assign(`${import.meta.env.BASE_URL.replace(/\/$/, '')}/`);
  });
  if (info === null) return <Spinner />;
  if (info === 'gone') return <Frame><div className="text-[14px] font-semibold">This link no longer works</div><div className="text-[12.5px] text-mute">It has expired or was already used. Ask an owner of this Obzerver for a new one.</div></Frame>;
  return (
    <Frame wide>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div>
          <div className="text-[14px] font-semibold">{kind === 'invite' ? 'Join Obzerver' : 'Set a new password'}</div>
          <div className="text-[12.5px] text-mute mt-1">{kind === 'invite' ? <>Create your account for <span className="text-ink2">{info.email}</span>.</> : <>For <span className="text-ink2">{info.email}</span>. Every device signed in to this account will be signed out.</>}</div>
        </div>
        {kind === 'invite' && <Field id="obz-name" label="Your name" autoComplete="name" autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />}
        <Field id="obz-new" label={kind === 'invite' ? 'Password' : 'New password'} type="password" autoComplete="new-password" autoFocus={kind === 'reset'} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} hint={PW_HINT} />
        {err && <div className="text-[#ff8a8a] text-[12px]">{err}</div>}
        <button className="btn btn-primary justify-center h-9" disabled={busy}>{busy ? 'Saving…' : kind === 'invite' ? 'Create account' : 'Set password'}</button>
      </form>
    </Frame>
  );
}
