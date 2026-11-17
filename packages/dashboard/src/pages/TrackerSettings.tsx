import { useState } from 'react';
import { ListTodo, PlugZap, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { Card, Field, StateTag, CopyButton } from '../components/ui';
import { PROVIDER_LABEL, type Provider, type TrackerSettings } from '../lib/trackers';

type Msg = { ok: boolean; text: string } | null;

/** Setup & settings → Issue trackers: connect GitHub and Linear, choose auto-create, show webhook setup. */
export default function TrackerSettingsCard({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const [auto, setAuto] = useState<Provider | ''>(settings.autoCreate || '');
  const [msg, setMsg] = useState<Msg>(null);
  const saveAuto = async (v: Provider | '') => {
    setAuto(v); setMsg(null);
    try { await api('/api/settings/trackers', { method: 'PUT', json: { autoCreate: v || null } }); onSaved(); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };
  const connected = (['github', 'linear'] as Provider[]).filter((p) => settings[p]);
  return (
    <Card title={<span className="inline-flex items-center gap-2"><ListTodo size={14} />Issue trackers</span>}
      sub="turn issues into GitHub or Linear tickets; closing the ticket starts fix verification here, and the result is posted back"
      right={connected.length ? <StateTag kind="good">{connected.map((p) => PROVIDER_LABEL[p]).join(' + ')}</StateTag> : <StateTag kind="neutral">not connected</StateTag>}>
      <div className="flex flex-col gap-5">
        <GithubForm key={`github:${JSON.stringify(settings.github)}`} settings={settings} onSaved={onSaved} />
        <div className="border-t border-line" />
        <LinearForm key={`linear:${JSON.stringify(settings.linear)}`} settings={settings} onSaved={onSaved} />
        <div className="border-t border-line" />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Field label="Open a ticket automatically for issues created by alerts" hint="manual issues always offer a choice">
            <select className="select w-64" value={auto} disabled={!connected.length} onChange={(e) => saveAuto(e.target.value as Provider | '')}>
              <option value="">Off</option>
              {connected.map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}
            </select>
          </Field>
          <div className="text-[12px] text-ink2 flex flex-col gap-1.5">
            <div className="font-medium text-ink">How status gets back here</div>
            <div>Linked tickets are checked every 2 minutes, so it works even when this server is not reachable from the internet.</div>
            <div>For instant updates, add a webhook (below). Closed or Done tickets start verification; reopened ones reopen the issue; canceled or not-planned ones close it without verification.</div>
          </div>
        </div>
        {connected.length > 0 && <Webhooks settings={settings} origin={origin} onSaved={onSaved} />}
        {msg && <div className="text-[12.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</div>}
      </div>
    </Card>
  );
}

function useAction() {
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  return { msg, busy, run };
}

const Note = ({ msg }: { msg: Msg }) => (msg ? <div className="text-[12.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</div> : null);

function GithubForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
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
    <ProviderHead p="github" status={g ? <StateTag kind="good">{g.repo}</StateTag> : null}
      action={g && <button className="btn btn-ghost h-7 px-2" title="Disconnect" onClick={() => run(async () => { if (!window.confirm('Disconnect GitHub? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { github: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} /></button>}>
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

function LinearForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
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
    <ProviderHead p="linear" status={l ? <StateTag kind="good">{l.teamName || 'team set'}</StateTag> : null}
      action={l && <button className="btn btn-ghost h-7 px-2" title="Disconnect" onClick={() => run(async () => { if (!window.confirm('Disconnect Linear? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { linear: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} /></button>}>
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

function ProviderHead({ p, status, action, children }: { p: Provider; status?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2"><span className="font-medium">{PROVIDER_LABEL[p]}</span>{status}<span className="flex-1" />{action}</div>
      {children}
    </div>
  );
}

function Webhooks({ settings, origin, onSaved }: { settings: TrackerSettings; origin: string; onSaved: () => void }) {
  const [secret, setSecret] = useState('');
  const { msg, busy, run } = useAction();
  const gh = `${origin}${settings.webhooks.github.path}`;
  const lin = `${origin}${settings.webhooks.linear.path}`;
  return (
    <details className="text-[12.5px]">
      <summary className="cursor-pointer text-ink2 hover:text-ink">Webhooks for instant updates (optional)</summary>
      <div className="flex flex-col gap-4 mt-3">
        {settings.github && (
          <div className="flex flex-col gap-1.5">
            <div className="font-medium">GitHub</div>
            <div className="text-ink2">Repository → Settings → Webhooks → Add webhook. Content type <span className="mono">application/json</span>, event <b>Issues</b>.</div>
            <div className="flex items-center gap-2"><span className="text-mute w-24">Payload URL</span><span className="mono break-all">{gh}</span><CopyButton text={gh} className="btn btn-ghost h-7" label="" /></div>
            <div className="flex items-center gap-2"><span className="text-mute w-24">Secret</span><span className="mono break-all">{settings.webhooks.github.secret}</span><CopyButton text={settings.webhooks.github.secret} className="btn btn-ghost h-7" label="" /></div>
          </div>
        )}
        {settings.linear && (
          <div className="flex flex-col gap-1.5">
            <div className="font-medium">Linear</div>
            <div className="text-ink2">Linear → Settings → API → Webhooks → New webhook, data change events for <b>Issues</b>. Then paste the signing secret Linear shows.</div>
            <div className="flex items-center gap-2"><span className="text-mute w-24">URL</span><span className="mono break-all">{lin}</span><CopyButton text={lin} className="btn btn-ghost h-7" label="" /></div>
            <div className="flex items-end gap-2">
              <Field label="Signing secret">{/* write-only */}<input className="input mono w-80" type="password" placeholder={settings.webhooks.linear.secretSet ? 'saved (enter a new one to replace)' : 'lin_wh_…'} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <button className="btn mb-[18px]" disabled={busy || !secret} onClick={() => run(async () => { await api('/api/settings/trackers', { method: 'PUT', json: { linearWebhookSecret: secret } }); setSecret(''); onSaved(); return 'Signing secret saved.'; })}>Save</button>
            </div>
          </div>
        )}
        <Note msg={msg} />
        <div className="text-mute">Webhook requests are checked against their signature; they do not need the dashboard password.</div>
      </div>
    </details>
  );
}
