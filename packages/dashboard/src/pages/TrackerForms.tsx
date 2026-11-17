import { useState } from 'react';
import { PlugZap, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { Field, StateTag, CopyButton } from '../components/ui';
import { PROVIDER_LABEL, type Provider, type TrackerSettings } from '../lib/trackers';

type Msg = { ok: boolean; text: string } | null;

/** Use this tracker for issues opened by alerts (one tracker at a time). */
export function AutoCreateToggle({ provider, settings, onSaved }: { provider: Provider; settings: TrackerSettings; onSaved: () => void }) {
  const { msg, busy, run } = useAction();
  const on = settings.autoCreate === provider;
  const other = settings.autoCreate && settings.autoCreate !== provider ? PROVIDER_LABEL[settings.autoCreate] : null;
  return (
    <div className="flex flex-col gap-1.5">
      <label className="inline-flex items-center gap-2 text-[13px] cursor-pointer">
        <input type="checkbox" checked={on} disabled={busy || !settings[provider]} onChange={(e) => run(async () => {
          await api('/api/settings/trackers', { method: 'PUT', json: { autoCreate: e.target.checked ? provider : null } }); onSaved();
          return e.target.checked ? `Alert-opened issues now get a ${PROVIDER_LABEL[provider]} ticket.` : 'Turned off.';
        })} />
        Open a {PROVIDER_LABEL[provider]} ticket automatically for issues created by alerts
      </label>
      {other && !on && <div className="text-mute text-[12px] ml-6">Currently on for {other}; turning it on here switches it.</div>}
      <Note msg={msg} />
    </div>
  );
}

/** How status gets back from the tracker. */
export function SyncExplainer() {
  return (
    <div className="text-[12.5px] text-ink2 flex flex-col gap-1.5">
      <div>Linked tickets are checked every 2 minutes, so this works even when Obzerver is not reachable from the internet. A webhook makes it instant.</div>
      <div>Closed or Done tickets start fix verification here. Reopened tickets reopen the issue. Canceled or not-planned tickets close it without verification. Verification results are posted back on the ticket.</div>
    </div>
  );
}

export function useAction() {
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  return { msg, busy, run };
}

export const Note = ({ msg }: { msg: Msg }) => (msg ? <div className="text-[12.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</div> : null);

export function GithubForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const g = settings.github;
  const [token, setToken] = useState(g?.token || '');
  const [repo, setRepo] = useState(g?.repo || '');
  const [labels, setLabels] = useState((g?.labels || []).join(', '));
  const { msg, busy, run } = useAction();
  const body = { github: { token, repo, labels } };
  if (g?.source === 'env') {
    return <ProviderHead p="github" status={<StateTag kind="good">connected via env</StateTag>}>
      <div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_GITHUB_TOKEN</span> and <span className="mono">OBZERVER_GITHUB_REPO</span> = <span className="mono">{g.repo}</span>. Change the environment variables to update it.</div>
    </ProviderHead>;
  }
  return (
    <ProviderHead p="github" status={g ? <span className="text-ink2 text-[12.5px]">Creating tickets in <span className="mono text-ink">{g.repo}</span></span> : null}
      action={g && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!window.confirm('Disconnect GitHub? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { github: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 md:grid-cols-[1fr_220px_180px] gap-3">
        <Field label="Token" hint={<>Fine-grained token with <b>Issues: read and write</b> on the repository, or a classic token with <span className="mono">repo</span>.</>}>
          <input className="input mono" type="password" autoComplete="off" placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <Field label="Repository"><input className="input mono" placeholder="owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} /></Field>
        <Field label="Labels" hint="optional, comma-separated"><input className="input" placeholder="bug, obzerver" value={labels} onChange={(e) => setLabels(e.target.value)} /></Field>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn" disabled={busy || !token || !repo} onClick={() => run(async () => (await api<{ detail: string }>('/api/settings/trackers/github/test', { method: 'POST', json: body })).detail)}><PlugZap size={13} />Test</button>
        <button className="btn btn-primary" disabled={busy || !token || !repo} onClick={() => run(async () => { await api('/api/settings/trackers', { method: 'PUT', json: body }); onSaved(); return 'Saved.'; })}>Save</button>
        <Note msg={msg} />
      </div>
    </ProviderHead>
  );
}

export function LinearForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const l = settings.linear;
  const [apiKey, setApiKey] = useState(l?.apiKey || '');
  const [teams, setTeams] = useState<Array<{ id: string; key: string; name: string }>>(l ? [{ id: l.teamId, key: '', name: l.teamName || l.teamId }] : []);
  const [teamId, setTeamId] = useState(l?.teamId || '');
  const { msg, busy, run } = useAction();
  if (l?.source === 'env') {
    return <ProviderHead p="linear" status={<StateTag kind="good">connected via env</StateTag>}>
      <div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_LINEAR_API_KEY</span> and <span className="mono">OBZERVER_LINEAR_TEAM</span> = <span className="mono">{l.teamId}</span>. Change the environment variables to update it.</div>
    </ProviderHead>;
  }
  const team = teams.find((t) => t.id === teamId);
  return (
    <ProviderHead p="linear" status={l ? <span className="text-ink2 text-[12.5px]">Creating tickets in team <span className="text-ink">{l.teamName || l.teamId}</span></span> : null}
      action={l && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!window.confirm('Disconnect Linear? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { linear: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_260px] gap-3 items-end">
        <Field label="API key" hint="Linear → Settings → Security & access → Personal API keys">
          <input className="input mono" type="password" autoComplete="off" placeholder="lin_api_…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </Field>
        <button className="btn mb-[18px]" disabled={busy || !apiKey} onClick={() => run(async () => {
          const r = await api<{ detail: string; teams: Array<{ id: string; key: string; name: string }> }>('/api/settings/trackers/linear/test', { method: 'POST', json: { linear: { apiKey } } });
          setTeams(r.teams); if (!teamId && r.teams[0]) setTeamId(r.teams[0].id);
          return `${r.detail}. Pick the team for new tickets.`;
        })}><PlugZap size={13} />Connect</button>
        <Field label="Team" hint="new tickets are created here">
          <select className="select" value={teamId} disabled={!teams.length} onChange={(e) => setTeamId(e.target.value)}>
            {!teams.length && <option value="">Connect first</option>}
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name}{t.key ? ` (${t.key})` : ''}</option>)}
          </select>
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn btn-primary" disabled={busy || !apiKey || !teamId} onClick={() => run(async () => { await api('/api/settings/trackers', { method: 'PUT', json: { linear: { apiKey, teamId, teamName: team?.name } } }); onSaved(); return 'Saved.'; })}>Save</button>
        <Note msg={msg} />
      </div>
    </ProviderHead>
  );
}

function ProviderHead({ status, action, children }: { p: Provider; status?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      {(status || action) && <div className="flex items-center gap-2">{status}<span className="flex-1" />{action}</div>}
      {children}
    </div>
  );
}

export function GithubWebhook({ settings }: { settings: TrackerSettings }) {
  const url = `${window.location.origin}${settings.webhooks.github.path}`;
  return (
    <div className="flex flex-col gap-2 text-[12.5px]">
      <div className="text-ink2">Repository → Settings → Webhooks → Add webhook. Content type <span className="mono">application/json</span>, event <b>Issues</b>.</div>
      <div className="flex items-center gap-2"><span className="text-mute w-24 shrink-0">Payload URL</span><span className="mono break-all">{url}</span><CopyButton text={url} className="btn btn-ghost h-7" label="" /></div>
      <div className="flex items-center gap-2"><span className="text-mute w-24 shrink-0">Secret</span><span className="mono break-all">{settings.webhooks.github.secret}</span><CopyButton text={settings.webhooks.github.secret} className="btn btn-ghost h-7" label="" /></div>
      <div className="text-mute">Checked against its signature; it never needs the dashboard password.</div>
    </div>
  );
}

export function LinearWebhook({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const url = `${window.location.origin}${settings.webhooks.linear.path}`;
  const [secret, setSecret] = useState('');
  const { msg, busy, run } = useAction();
  return (
    <div className="flex flex-col gap-2 text-[12.5px]">
      <div className="text-ink2">Linear → Settings → API → Webhooks → New webhook, data change events for <b>Issues</b>. Then paste the signing secret Linear shows.</div>
      <div className="flex items-center gap-2"><span className="text-mute w-24 shrink-0">URL</span><span className="mono break-all">{url}</span><CopyButton text={url} className="btn btn-ghost h-7" label="" /></div>
      <div className="flex items-end gap-2">
        <Field label="Signing secret"><input className="input mono w-80" type="password" placeholder={settings.webhooks.linear.secretSet ? 'saved (enter a new one to replace)' : 'lin_wh_…'} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
        <button className="btn mb-[18px]" disabled={busy || !secret} onClick={() => run(async () => { await api('/api/settings/trackers', { method: 'PUT', json: { linearWebhookSecret: secret } }); setSecret(''); onSaved(); return 'Signing secret saved.'; })}>Save</button>
      </div>
      <Note msg={msg} />
      <div className="text-mute">Checked against its signature and timestamp; it never needs the dashboard password.</div>
    </div>
  );
}
