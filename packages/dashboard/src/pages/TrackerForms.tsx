import { useState } from 'react';
import { PlugZap, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import { Field, StateTag, CopyButton } from '../components/ui';
import { PROVIDER_LABEL, type Provider, type TrackerSettings } from '../lib/trackers';
import { Input, Select } from '../components/form';
import { confirm } from '../components/feedback';

type Msg = { ok: boolean; text: string } | null;

const NOUN: Record<Provider, string> = { github: 'issue', linear: 'ticket', clickup: 'task', trello: 'card' };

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
          return e.target.checked ? `Alert-opened issues now get a ${PROVIDER_LABEL[provider]} ${NOUN[provider]}.` : 'Turned off.';
        })} />
        Open a {PROVIDER_LABEL[provider]} {NOUN[provider]} automatically for issues created by alerts
      </label>
      {other && !on && <div className="text-mute text-[12px] ml-6">Currently on for {other}; turning it on here switches it.</div>}
      <Note msg={msg} />
    </div>
  );
}

const CLOSE_WORDS: Record<Provider, { done: string; cancel: string }> = {
  github: { done: 'Closed (completed) issues', cancel: 'Issues closed as not planned' },
  linear: { done: 'Tickets moved to a completed state', cancel: 'Canceled tickets' },
  clickup: { done: 'Tasks moved to a closed or done status', cancel: '' },
  trello: { done: 'Cards moved to the done list', cancel: 'Cards archived outside the done list' },
};

/** How status gets back from the tracker. */
export function SyncExplainer({ provider, webhook }: { provider: Provider; webhook: boolean }) {
  const w = CLOSE_WORDS[provider];
  return (
    <div className="text-[12.5px] text-ink2 flex flex-col gap-1.5">
      <div>Linked tickets are checked every 2 minutes, so this works even when Obzerver is not reachable from the internet.{webhook ? ' A webhook makes it instant.' : ''}</div>
      <div>{w.done} start fix verification here. Reopened ones reopen the issue.{w.cancel ? ` ${w.cancel} close it without verification.` : ''} Verification results are posted back as a comment.</div>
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
      action={g && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!await confirm('Disconnect GitHub? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { github: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_220px_180px] gap-3">
        <Field label="Token" hint={<>Fine-grained token with <b>Issues: read and write</b> on the repository, or a classic token with <span className="mono">repo</span>.</>}>
          <Input className="input mono" type="password" autoComplete="off" placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <Field label="Repository"><Input className="input mono" placeholder="owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} /></Field>
        <Field label="Labels" hint="optional, comma-separated"><Input className="input" placeholder="bug, obzerver" value={labels} onChange={(e) => setLabels(e.target.value)} /></Field>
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
      action={l && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!await confirm('Disconnect Linear? Linked tickets stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { linear: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_auto_260px] gap-3 items-end">
        <Field label="API key" hint="Linear → Settings → Security & access → Personal API keys">
          <Input className="input mono" type="password" autoComplete="off" placeholder="lin_api_…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </Field>
        <button className="btn mb-[18px]" disabled={busy || !apiKey} onClick={() => run(async () => {
          const r = await api<{ detail: string; teams: Array<{ id: string; key: string; name: string }> }>('/api/settings/trackers/linear/test', { method: 'POST', json: { linear: { apiKey } } });
          setTeams(r.teams); if (!teamId && r.teams[0]) setTeamId(r.teams[0].id);
          return `${r.detail}. Pick the team for new tickets.`;
        })}><PlugZap size={13} />Connect</button>
        <Field label="Team" hint="new tickets are created here">
          <Select className="select" value={teamId} disabled={!teams.length} onChange={(e) => setTeamId(e.target.value)}>
            {!teams.length && <option value="">Connect first</option>}
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name}{t.key ? ` (${t.key})` : ''}</option>)}
          </Select>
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

export function ClickupForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const c = settings.clickup;
  const [token, setToken] = useState(c?.token || '');
  const [list, setList] = useState(c?.listId || '');
  const [listName, setListName] = useState(c?.listName || '');
  const { msg, busy, run } = useAction();
  if (c?.source === 'env') {
    return <ProviderHead p="clickup" status={<StateTag kind="good">connected via env</StateTag>}>
      <div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_CLICKUP_TOKEN</span> and <span className="mono">OBZERVER_CLICKUP_LIST</span> = <span className="mono">{c.listId}</span>. Change the environment variables to update it.</div>
    </ProviderHead>;
  }
  const body = { clickup: { token, listId: list, listName } };
  return (
    <ProviderHead p="clickup" status={c ? <span className="text-ink2 text-[12.5px]">Creating tasks in list <span className="text-ink">{c.listName || c.listId}</span></span> : null}
      action={c && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!await confirm('Disconnect ClickUp? Linked tasks stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { clickup: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_1fr] gap-3">
        <Field label="API token" hint="ClickUp → avatar → Settings → Apps → API Token (starts with pk_)">
          <Input className="input mono" type="password" autoComplete="off" placeholder="pk_…" value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <Field label="List" hint="paste the list's URL (…/v/li/901234567) or its id; new tasks go here">
          <Input className="input mono" placeholder="https://app.clickup.com/…/v/li/…" value={list} onChange={(e) => { setList(e.target.value); setListName(''); }} />
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn" disabled={busy || !token} onClick={() => run(async () => { const r = await api<{ detail: string; listName?: string }>('/api/settings/trackers/clickup/test', { method: 'POST', json: body }); if (r.listName) setListName(r.listName); return r.detail; })}><PlugZap size={13} />Test</button>
        <button className="btn btn-primary" disabled={busy || !token || !list} onClick={() => run(async () => {
          const r = await api<{ listName?: string }>('/api/settings/trackers/clickup/test', { method: 'POST', json: body });
          await api('/api/settings/trackers', { method: 'PUT', json: { clickup: { token, listId: list, listName: r.listName || listName } } }); onSaved(); return 'Saved.';
        })}>Save</button>
        <Note msg={msg} />
      </div>
    </ProviderHead>
  );
}

export function TrelloForm({ settings, onSaved }: { settings: TrackerSettings; onSaved: () => void }) {
  const t = settings.trello;
  const [apiKey, setApiKey] = useState(t?.apiKey || '');
  const [token, setToken] = useState(t?.token || '');
  const [boards, setBoards] = useState<Array<{ id: string; name: string }>>(t ? [{ id: t.boardId, name: t.boardName || t.boardId }] : []);
  const [boardId, setBoardId] = useState(t?.boardId || '');
  const [lists, setLists] = useState<Array<{ id: string; name: string }>>(t ? [{ id: t.listId, name: t.listName || t.listId }, { id: t.doneListId, name: t.doneListName || t.doneListId }] : []);
  const [listId, setListId] = useState(t?.listId || '');
  const [doneListId, setDoneListId] = useState(t?.doneListId || '');
  const { msg, busy, run } = useAction();
  if (t?.source === 'env') {
    return <ProviderHead p="trello" status={<StateTag kind="good">connected via env</StateTag>}>
      <div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_TRELLO_KEY</span>, <span className="mono">_TOKEN</span>, <span className="mono">_LIST</span> and <span className="mono">_DONE_LIST</span>. Change the environment variables to update it.</div>
    </ProviderHead>;
  }
  const loadLists = (board: string) => run(async () => {
    const r = await api<{ detail: string; lists: Array<{ id: string; name: string }> }>('/api/settings/trackers/trello/test', { method: 'POST', json: { trello: { apiKey, token, boardId: board } } });
    setLists(r.lists);
    const done = r.lists.find((l) => /done|complete|closed/i.test(l.name));
    setListId(r.lists[0]?.id || ''); setDoneListId(done?.id || r.lists.at(-1)?.id || '');
    return `${r.detail}. Pick the lists.`;
  });
  const name = (arr: Array<{ id: string; name: string }>, id: string) => arr.find((x) => x.id === id)?.name;
  return (
    <ProviderHead p="trello" status={t ? <span className="text-ink2 text-[12.5px]">Creating cards in <span className="text-ink">{t.boardName || 'board'} → {t.listName || 'list'}</span>, done list <span className="text-ink">{t.doneListName || '—'}</span></span> : null}
      action={t && <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!await confirm('Disconnect Trello? Linked cards stay linked but stop syncing.')) return 'Kept.'; await api('/api/settings/trackers', { method: 'PUT', json: { trello: null } }); onSaved(); return 'Disconnected.'; })}><Trash2 size={13} />Disconnect</button>}>
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_1fr_auto] gap-3 items-end">
        <Field label="API key" hint={<>From a Power-Up at <span className="mono">trello.com/power-ups/admin</span> → API key</>}>
          <Input className="input mono" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </Field>
        <Field label="Token" hint="generated from the same page (Token link next to the key)">
          <Input className="input mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
        </Field>
        <button className="btn mb-[18px]" disabled={busy || !apiKey || !token} onClick={() => run(async () => {
          const r = await api<{ detail: string; boards: Array<{ id: string; name: string }> }>('/api/settings/trackers/trello/test', { method: 'POST', json: { trello: { apiKey, token } } });
          setBoards(r.boards); return r.detail;
        })}><PlugZap size={13} />Connect</button>
      </div>
      <div className="grid grid-cols-1 @lg:grid-cols-3 gap-3">
        <Field label="Board">
          <Select className="select" value={boardId} disabled={!boards.length} onChange={(e) => { setBoardId(e.target.value); if (e.target.value) loadLists(e.target.value); }}>
            <option value="">{boards.length ? 'Pick a board' : 'Connect first'}</option>
            {boards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Field label="New cards go to">
          <Select className="select" value={listId} disabled={!lists.length} onChange={(e) => setListId(e.target.value)}>
            {!lists.length && <option value="">Pick a board first</option>}
            {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
        <Field label="Done list" hint="moving a card here starts verification">
          <Select className="select" value={doneListId} disabled={!lists.length} onChange={(e) => setDoneListId(e.target.value)}>
            {!lists.length && <option value="">Pick a board first</option>}
            {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn btn-primary" disabled={busy || !apiKey || !token || !boardId || !listId || !doneListId} onClick={() => run(async () => {
          await api('/api/settings/trackers', { method: 'PUT', json: { trello: {
            apiKey, token, boardId, boardName: name(boards, boardId), listId, listName: name(lists, listId), doneListId, doneListName: name(lists, doneListId),
          } } });
          onSaved(); return 'Saved.';
        })}>Save</button>
        <Note msg={msg} />
      </div>
    </ProviderHead>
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
        <Field label="Signing secret"><Input className="input mono w-80" type="password" placeholder={settings.webhooks.linear.secretSet ? 'saved (enter a new one to replace)' : 'lin_wh_…'} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
        <button className="btn mb-[18px]" disabled={busy || !secret} onClick={() => run(async () => { await api('/api/settings/trackers', { method: 'PUT', json: { linearWebhookSecret: secret } }); setSecret(''); onSaved(); return 'Signing secret saved.'; })}>Save</button>
      </div>
      <Note msg={msg} />
      <div className="text-mute">Checked against its signature and timestamp; it never needs the dashboard password.</div>
    </div>
  );
}
