// 0.27.3: Settings → Sign-in. Google, Microsoft, GitHub and any OpenID Connect provider, and who may join by email
// domain. Server-wide: one set for the whole Obzerver, managed by owners and admins.
import { useState } from 'react';
import { LogIn, Plus, Pencil, Trash2, Globe, AlertTriangle } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useCan, RoleNote, ROLE_LABEL, type Role } from '../lib/auth';
import { Card, CopyButton, ErrorBox, Spinner, StateTag } from './ui';
import { Input, Select } from './form';
import { PlusTag } from './PlusTag';

type Kind = 'google' | 'microsoft' | 'github' | 'oidc';
interface Provider { id: string; kind: Kind; name: string; clientId: string; clientSecret: string; issuer?: string; tenant?: string; enabled: boolean }
interface SsoData { providers: Provider[]; join: { domains: string[]; role: Role } | null; kinds: { kind: Kind; name: string; plus?: boolean; available: boolean }[]; callbackBase: string; https: boolean; accounts: number }

/** Where to make the client ID and secret, per provider. */
const HOWTO: Record<Kind, string[]> = {
  google: ['Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID.', 'Application type: Web application. Add the redirect URL below under Authorized redirect URIs.'],
  microsoft: ['Microsoft Entra admin center → App registrations → New registration. Platform: Web, with the redirect URL below.', 'Certificates & secrets → New client secret. Token configuration → Add optional claim → ID → email and xms_edov, so work emails can be trusted.'],
  github: ['GitHub → Settings → Developer settings → OAuth Apps → New OAuth App.', 'Authorization callback URL: the redirect URL below. Then Generate a new client secret.'],
  oidc: ['Okta, Auth0, Keycloak, Authentik, Google Workspace, or anything with /.well-known/openid-configuration.', 'Create a web application with the redirect URL below and the scopes openid, email and profile.'],
};
const KIND_LABEL: Record<Kind, string> = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub', oidc: 'OpenID Connect' };

export function SsoCard() {
  const canManage = useCan()('settings.manage', 'account');
  const { data, error, reload } = useApi<SsoData>(canManage ? '/api/settings/sso' : null);
  const [edit, setEdit] = useState<Partial<Provider> | null>(null);
  if (!canManage) return <Card title={<Title />}><RoleNote account perm="settings.manage" what="setting up sign-in providers" /></Card>;
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  // 0.28.1: any OpenID Connect provider is Obzerver Plus: offered only where it works.
  const free = data.kinds.filter((k) => k.available && (k.kind === 'oidc' || !data.providers.some((p) => p.kind === k.kind)));
  const anyOidc = data.kinds.some((k) => k.kind === 'oidc' && k.available);
  return (
    <>
      <Card title={<Title />} sub={`Google, Microsoft, GitHub${anyOidc ? ' or any OpenID Connect provider' : ''}: people sign in with an account they already have`}
        right={<span className="text-[12px] text-mute">{data.accounts} account{data.accounts === 1 ? '' : 's'} on this Obzerver</span>}>
        <div className="flex flex-col gap-4 text-[12.5px]">
          {!data.https && (
            <div className="flex items-start gap-2 rounded-md border border-[#5a4a2a] bg-[#1b1710] px-3 py-2 text-[#e8c987]">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>Providers send people back only to an <b>https</b> address (or localhost). Set <span className="mono">OBZERVER_PUBLIC_URL</span> to your https address; until then, passwords work as before.</span>
            </div>
          )}
          {data.providers.length > 0 ? (
            <table className="w-full">
              <thead><tr className="text-mute text-left"><th className="font-normal py-1">Provider</th><th className="font-normal">Client ID</th><th className="font-normal">Redirect URL</th><th className="font-normal">Sign-in page</th><th /></tr></thead>
              <tbody>{data.providers.map((p) => (
                <tr key={p.id} className="border-t border-line">
                  <td className="py-2"><span className="font-medium">{p.name}</span>{p.kind === 'microsoft' && <span className="text-mute"> · {p.tenant}</span>}{p.kind === 'oidc' && <div className="text-mute mono text-[11px] truncate max-w-[220px]">{p.issuer}</div>}</td>
                  <td><div className="mono text-[11.5px] text-ink2 truncate w-[190px] pr-3" title={p.clientId}>{p.clientId}</div></td>
                  <td><span className="inline-flex items-center gap-1.5"><span className="mono text-[11.5px] text-ink2 truncate inline-block max-w-[360px]" title={`${data.callbackBase}${p.id}/callback`}>{data.callbackBase}{p.id}/callback</span><CopyButton className="btn btn-ghost h-6 px-1.5 text-[11px]" text={`${data.callbackBase}${p.id}/callback`} label="Copy" /></span></td>
                  <td>
                    <button className="inline-flex items-center gap-1.5" onClick={async () => { await api(`/api/settings/sso/providers/${p.id}`, { method: 'PUT', json: { enabled: !p.enabled } }); reload(); }}>
                      <StateTag kind={p.enabled ? 'good' : 'neutral'}>{p.enabled ? 'Shown' : 'Off'}</StateTag>
                    </button>
                  </td>
                  <td className="text-right whitespace-nowrap">
                    <button className="btn btn-ghost h-7 px-2" title="Edit" aria-label={`Edit ${p.name}`} onClick={() => setEdit(p)}><Pencil size={12} /></button>
                    <button className="btn btn-ghost h-7 px-2" title="Remove" aria-label={`Remove ${p.name}`} onClick={async () => { if (confirm(`Remove ${p.name}? People who sign in only with it will need a password or a reset link.`)) { await api(`/api/settings/sso/providers/${p.id}`, { method: 'DELETE' }); reload(); } }}><Trash2 size={12} /></button>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          ) : <div className="text-mute">No providers yet: people sign in with email and password.</div>}
          {!edit && (
            <div className="flex items-center gap-2 flex-wrap">
              {free.map((k) => <button key={k.kind} className="btn h-8" onClick={() => setEdit({ kind: k.kind, name: k.kind === 'oidc' ? '' : k.name, tenant: k.kind === 'microsoft' ? 'common' : undefined })}><Plus size={13} />{k.name}{k.plus && <PlusTag className="ml-1" />}</button>)}
            </div>
          )}
          {edit && <ProviderForm p={edit} callbackBase={data.callbackBase} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
        </div>
      </Card>
      {data.join && <JoinCard join={data.join} hasProviders={data.providers.some((p) => p.enabled)} onSaved={reload} />}
    </>
  );
}

const Title = () => <span className="inline-flex items-center gap-2"><LogIn size={14} className="text-mute" />Auth providers</span>;

function ProviderForm({ p, callbackBase, onClose, onSaved }: { p: Partial<Provider>; callbackBase: string; onClose: () => void; onSaved: () => void }) {
  const kind = p.kind!;
  const [f, setF] = useState({ name: p.name ?? '', clientId: p.clientId ?? '', clientSecret: p.clientSecret ?? '', issuer: p.issuer ?? '', tenant: p.tenant ?? 'common' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  // The redirect URL to register: known before saving except for an extra OIDC provider.
  const id = p.id ?? (kind === 'oidc' ? null : kind);
  return (
    <form className="rounded-md border border-line bg-[#101016] p-3 flex flex-col gap-3" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setErr('');
      try {
        if (p.id) await api(`/api/settings/sso/providers/${p.id}`, { method: 'PUT', json: f });
        else await api('/api/settings/sso/providers', { method: 'POST', json: { kind, ...f } });
        onSaved();
      } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
    }}>
      <div className="font-medium text-[13px]">{p.id ? `Edit ${p.name}` : `Add ${KIND_LABEL[kind]}`}</div>
      <ol className="list-decimal pl-5 text-ink2 flex flex-col gap-0.5">{HOWTO[kind].map((h) => <li key={h}>{h}</li>)}</ol>
      <div className="flex items-center gap-2">
        <span className="text-ink2">Redirect URL</span>
        {id ? <><span className="mono text-[11.5px]">{callbackBase}{id}/callback</span><CopyButton className="btn btn-ghost h-6 px-1.5 text-[11px]" text={`${callbackBase}${id}/callback`} label="Copy" /></> : <span className="text-mute">shown once it's saved (it ends in its own name)</span>}
      </div>
      <div className="flex gap-3 flex-wrap">
        {kind === 'oidc' && <Labeled label="Name on the sign-in page"><Input className="input h-8 w-[200px]" placeholder="Okta" value={f.name} onChange={set('name')} /></Labeled>}
        {kind === 'oidc' && <Labeled label="Issuer URL"><Input className="input h-8 w-[300px]" placeholder="https://acme.okta.com" value={f.issuer} onChange={set('issuer')} /></Labeled>}
        {kind === 'microsoft' && <Labeled label="Tenant" hint="common: any Microsoft account; or your tenant ID or domain"><Input className="input h-8 w-[260px]" value={f.tenant} onChange={set('tenant')} /></Labeled>}
        <Labeled label="Client ID"><Input className="input h-8 w-[300px]" value={f.clientId} onChange={set('clientId')} /></Labeled>
        <Labeled label="Client secret"><Input type="password" className="input h-8 w-[240px]" placeholder={p.id ? 'unchanged' : ''} value={f.clientSecret} onChange={set('clientSecret')} autoComplete="off" /></Labeled>
      </div>
      {err && <div className="text-bad">{err}</div>}
      <div className="flex gap-2">
        <button className="btn btn-primary h-8" disabled={busy || !f.clientId}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn btn-ghost h-8" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function JoinCard({ join, hasProviders, onSaved }: { join: NonNullable<SsoData['join']>; hasProviders: boolean; onSaved: () => void }) {
  const [domains, setDomains] = useState(join.domains.join(', '));
  const [role, setRole] = useState<Role>(join.role);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Globe size={14} className="text-mute" />Join by email domain<PlusTag /></span>} sub="people with a verified email at your company sign in without an invite">
      <form className="flex items-end gap-3 flex-wrap text-[12.5px]" onSubmit={async (e) => {
        e.preventDefault(); setMsg(null);
        try { await api('/api/settings/sso/join', { method: 'PUT', json: { domains, role } }); setMsg({ ok: true, text: 'Saved.' }); onSaved(); } catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
      }}>
        <Labeled label="Domains"><Input className="input h-8 w-[320px]" placeholder="acme.com, acme.co.il" value={domains} onChange={(e) => setDomains(e.target.value)} /></Labeled>
        <Labeled label="They join as"><Select className="select h-8 w-[130px]" value={role} onChange={(e) => setRole(e.target.value as Role)}>{(['admin', 'member', 'viewer'] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</Select></Labeled>
        <button className="btn btn-primary h-8">Save</button>
        {msg && <span className={msg.ok ? 'text-good' : 'text-bad'}>{msg.text}</span>}
      </form>
      <div className="text-mute text-[12px] mt-2">
        {hasProviders ? 'Empty: only invited people and existing accounts get in.' : 'Works once a provider above is set up.'} Public mail services (gmail.com, outlook.com…) can't be added: invite those people.
      </div>
    </Card>
  );
}

function Labeled({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return <label className="flex flex-col gap-1"><span className="text-ink2">{label}</span>{children}{hint && <span className="text-mute text-[11px]">{hint}</span>}</label>;
}
