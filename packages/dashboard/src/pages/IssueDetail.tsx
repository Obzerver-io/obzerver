import { Trail } from '../lib/trail';
import { useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { ShieldCheck, RefreshCw, Unlink } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ChangedBy } from '../components/Activity';
import { useWin, useLinkQS } from '../lib/ctx';
import { time } from '../lib/format';
import { Card, Spinner, ErrorBox, StateTag, KV, CopyButton, Field, Ago } from '../components/ui';
import { ISSUE_STATUS, SEVERITY } from './Issues';
import { TicketBadge, useTrackers, PROVIDER_LABEL, type Provider } from '../lib/trackers';
import { DatePicker, Input, Select } from '../components/form';
import { confirm } from '../components/feedback';
import { useTenantHref, hasPlus } from '../lib/plus';

const VERDICT: Record<string, { kind: 'good' | 'crit' | 'neutral' | 'warn'; label: string }> = {
  fixed: { kind: 'good', label: 'Fixed' }, not_fixed: { kind: 'crit', label: 'Not fixed' }, too_early: { kind: 'warn', label: 'Too early to tell' }, not_enough_data: { kind: 'neutral', label: 'Not enough data' },
};

export default function IssueDetail() {
  const { id } = useParams();
  const win = useWin();
  const tenantHref = useTenantHref();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error, reload } = useApi<any>(`/api/issues/${id}`, [id, win.tick]);
  const [comment, setComment] = useState('');
  const [verify, setVerify] = useState<any>(null);
  const [ver, setVer] = useState('');
  const { connected } = useTrackers();
  const [ticketMsg, setTicketMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [ticketBusy, setTicketBusy] = useState(false);
  const ticketAction = async (fn: () => Promise<string>) => {
    setTicketBusy(true); setTicketMsg(null);
    try { setTicketMsg({ ok: true, text: await fn() }); reload(); } catch (e) { setTicketMsg({ ok: false, text: (e as Error).message }); } finally { setTicketBusy(false); }
  };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const patch = async (b: any) => { await api(`/api/issues/${id}`, { method: 'PATCH', json: b }); reload(); win.refresh(); };
  const inc = data.incident;
  const versions = (win.meta?.versions || []).filter((v) => !data.service || v.service === data.service).map((v) => v.version);
  const summary = [
    `Issue #${data.id}: ${data.title}`,
    `Status: ${data.status} · Severity: ${data.severity}${data.owner ? ` · Owner: ${data.owner}` : ''}`,
    inc ? `Error: ${inc.error}\nOperation: ${inc.operation}\nStarted: ${new Date(inc.start).toISOString()}${inc.end ? `\nEnded: ${new Date(inc.end).toISOString()}` : ''}\nIntroduced in: ${inc.introducedIn || 'unknown'}${data.fixVersion ? `\nFixed in: ${data.fixVersion}` : ''}\nOccurrences: ${inc.occurrences}\nAffected users: ${inc.users.length}${inc.tenants.length ? `\nTenants: ${inc.tenants.map((t: any) => t.name).join(', ')}` : ''}` : '',
    'Timeline:', ...data.timeline.map((t: any) => `- ${new Date(t.ts).toISOString()} ${t.text}`),
  ].filter(Boolean).join('\n');
  const sourceLink = data.sourceType === 'error' ? `/errors/${data.sourceRef}` : data.sourceType === 'execution' ? `/executions/${data.sourceRef}` : data.sourceType === 'alert' ? '/alerts' : data.sourceType === 'secret' ? `/security?tab=secrets&fp=${data.sourceRef}` : data.sourceType === 'vulnerability' ? `/security?tab=vulnerabilities&package=${encodeURIComponent(data.sourceRef)}` : null;
  return (
    <div className="flex flex-col gap-4">
      <Trail label={`#${data.id} ${data.title}`} fallback={[{ path: link('/issues'), label: 'Issues' }]} />
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5"><span className="text-mute text-[19px]">#{data.id}</span><h1 className="text-[19px] font-semibold tracking-tight">{data.title}</h1></div>
          <div className="flex items-center gap-2 mt-1.5"><StateTag kind={ISSUE_STATUS[data.status]?.kind || 'neutral'}>{ISSUE_STATUS[data.status]?.label || data.status}</StateTag><span className="text-mute text-[12px]">opened <Ago ts={data.created} />{data.sourceType ? ` from ${data.sourceType}` : ''}</span>{sourceLink && <button className="link text-[12px]" onClick={() => nav(link(sourceLink))}>view source →</button>}</div>
          <ChangedBy key={`${data.status}-${data.updated ?? ''}`} target={`issue:${data.id}`} className="mt-1" />
        </div>
        <div className="flex gap-2">
          <CopyButton text={summary} label="Copy summary" />
          {['open', 'in_progress', 'unverified'].includes(data.status) && <button className="btn btn-primary" onClick={() => patch({ status: 'resolved' })}>Mark resolved</button>}
          {['resolved', 'closed', 'verifying'].includes(data.status) && <button className="btn" onClick={() => patch({ status: 'open' })}>Reopen</button>}
        </div>
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <div className="@5xl:col-span-2 flex flex-col gap-3">
          {data.description && <Card title="Description"><div className="whitespace-pre-wrap text-[13px]">{data.description}</div></Card>}
          {inc && (
            <Card title="Incident record">
              <KV items={[
                ['Error', <span className="text-[#ff9b9b]">{inc.error}</span>], ['Operation', <span className="mono">{inc.operation}</span>],
                ['Started', time(inc.start, true)], ['Ended', inc.end ? time(inc.end, true) : 'ongoing'], ['Last seen', <Ago ts={inc.lastSeen} />],
                ['Introduced in', <span className="mono">{inc.introducedIn || '—'}</span>], ['Fixed in', <span className="mono">{data.fixVersion || '—'}</span>],
                ['Occurrences', inc.occurrences], ['Users affected', inc.users.length], ['Tenants', inc.tenants.length ? <span>{inc.tenants.map((t: any, i: number) => <span key={`${t.guessed}|${t.name}`}>{i > 0 && ', '}<Link to={tenantHref(t.name, t.guessed)} className="underline decoration-dotted underline-offset-4 hover:text-ink">{t.name}</Link></span>)}</span> : '—'],
              ]} />
            </Card>
          )}
          <Card title={<span className="inline-flex items-center gap-2"><ShieldCheck size={14} />Did a release fix this?</span>}>
            <div className="flex items-end gap-2">
              <Field label="Release"><Select className="select w-48" value={ver} onChange={(e) => setVer(e.target.value)}><option value="">{data.fixVersion ? `Fix version (${data.fixVersion})` : 'Since resolution'}</option>{[...new Set(versions)].map((v) => <option key={v}>{v}</option>)}</Select></Field>
              <button className="btn" onClick={async () => setVerify(await api(`/api/issues/${id}/verify${ver ? `?version=${encodeURIComponent(ver)}` : ''}`))}>Check</button>
              {ver && ver !== data.fixVersion && <button className="btn btn-ghost" onClick={() => patch({ fixVersion: ver })}>Set as fix version</button>}
            </div>
            {verify && (
              <div className="mt-3 flex flex-col gap-1.5">
                <div className="flex items-center gap-2"><StateTag kind={VERDICT[verify.verdict]?.kind || 'neutral'}>{VERDICT[verify.verdict]?.label || verify.verdict}</StateTag><span className="text-ink2">{verify.reason}</span></div>
                {verify.newErrorGroupsInRelease > 0 && <div className="text-mute text-[12px]">Note: {verify.newErrorGroupsInRelease} new error group(s) appeared in that release.</div>}
              </div>
            )}
            <div className="text-mute text-[11.5px] mt-3">Marking an issue with a measurable scope as resolved moves it to Verifying: it closes on its own once the fix holds, reopens if the failure returns, and becomes Unverified after 7 days without a conclusion.</div>
          </Card>
          <Card title="Timeline">
            <div className="flex flex-col gap-2">
              {[...data.timeline].reverse().map((t: any, i: number) => (
                <div key={i} className="flex gap-3 text-[12.5px]"><span className="text-mute w-[130px] shrink-0 tabular-nums">{time(t.ts, true)}</span><span>{t.text}</span></div>
              ))}
            </div>
            <form className="flex gap-2 mt-3" onSubmit={(e) => { e.preventDefault(); if (comment) { patch({ comment }); setComment(''); } }}>
              <Input className="input flex-1" placeholder="Add a comment" value={comment} onChange={(e) => setComment(e.target.value)} /><button className="btn">Comment</button>
            </form>
          </Card>
        </div>
        <div className="flex flex-col gap-3">
        <Card title="Ticket" sub={data.ticket ? 'kept in step with this issue' : connected.length ? 'track the work where your team works' : undefined}>
          {data.ticket ? (
            <div className="flex flex-col gap-2.5">
              <div><TicketBadge ticket={data.ticket} /></div>
              <div className="text-mute text-[11.5px]">{data.ticket.syncedAt ? <>Checked <Ago ts={data.ticket.syncedAt} />. </> : ''}Closing it starts verification here; the result is posted on the ticket.</div>
              <div className="flex gap-2">
                {hasPlus(win.meta, 'tickets') && <button className="btn h-7" disabled={ticketBusy} onClick={() => ticketAction(async () => { await api(`/api/issues/${id}/ticket/sync`, { method: 'POST' }); return 'Synced.'; })}><RefreshCw size={12} />Sync now</button>}
                <button className="btn btn-ghost h-7" disabled={ticketBusy} onClick={() => ticketAction(async () => { if (!await confirm('Unlink the ticket? It is not deleted.')) return 'Kept.'; await api(`/api/issues/${id}/ticket`, { method: 'DELETE' }); return 'Unlinked.'; })}><Unlink size={12} />Unlink</button>
              </div>
            </div>
          ) : connected.length ? (
            <div className="flex flex-wrap gap-2">
              {connected.map((p: Provider) => (
                <button key={p} className="btn" disabled={ticketBusy} onClick={() => ticketAction(async () => { const t = await api<{ key: string }>(`/api/issues/${id}/ticket`, { method: 'POST', json: { provider: p } }); return `Created ${PROVIDER_LABEL[p]} ${t.key}.`; })}>Create in {PROVIDER_LABEL[p]}</button>
              ))}
            </div>
          ) : (
            <div className="text-mute text-[12.5px]">Connect GitHub or Linear in <button className="link" onClick={() => nav(link('/integrations'))}>Integrations</button> to open tickets from issues.</div>
          )}
          {ticketMsg && <div className="text-[12px] mt-2" style={{ color: ticketMsg.ok ? '#5fd38a' : '#ff8a8a' }}>{ticketMsg.text}</div>}
        </Card>
        <Card title="Details">
          <div className="flex flex-col gap-3">
            <Field label="Status"><Select className="select" value={data.status} onChange={(e) => patch({ status: e.target.value })}>{Object.entries(ISSUE_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</Select></Field>
            <Field label="Severity"><Select className="select" value={data.severity} onChange={(e) => patch({ severity: e.target.value })}>{Object.keys(SEVERITY).map((s) => <option key={s}>{s}</option>)}</Select></Field>
            <Field label="Owner"><Input className="input" defaultValue={data.owner || ''} onBlur={(e) => e.target.value !== (data.owner || '') && patch({ owner: e.target.value })} placeholder="name or email" /></Field>
            <Field label="Due date"><DatePicker className="w-full" value={data.due ? new Date(data.due).toISOString().slice(0, 10) : ''} placeholder="No due date" onChange={(v) => patch({ due: v ? new Date(v).getTime() : null })} /></Field>
            <KV items={[['Application', data.service || '—'], ['Created', time(data.created, true)], ['Updated', <Ago ts={data.updated} />]]} />
            <button className="btn btn-ghost justify-center text-[#ff8a8a]" onClick={async () => { if (await confirm('Delete this issue?')) { await api(`/api/issues/${id}`, { method: 'DELETE' }); nav(link('/issues')); } }}>Delete issue</button>
          </div>
        </Card>
        </div>
      </div>
    </div>
  );
}
