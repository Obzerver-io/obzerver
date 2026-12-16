import { Trail } from '../lib/trail';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { ClipboardPlus, CheckCircle2, EyeOff, RotateCcw, Microscope } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ChangedBy } from '../components/Activity';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, time, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, Stat, StateTag, Empty, OpName, Ago } from '../components/ui';
import { ErrorStandsOutCard, FixesCard } from '../components/Investigate';
import { TimeChart, ChartCard, STATUS } from '../components/charts';
import { StackTrace } from '../components/StackTrace';

export default function ErrorGroup() {
  const { fp = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error, reload } = useApi<any>(`/api/errors/${fp}${win.q()}`, [win.tick]);
  // 0.26.0: the anomaly on this error's route, if there is one, to investigate.
  const { data: inv } = useApi<{ group: { groupId: number; open: boolean } | null }>(`/api/errors/${fp}/investigation`, [fp]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const g = data.group;
  const setStatus = async (status: string) => { await api(`/api/errors/${fp}`, { method: 'PATCH', json: { status } }); reload(); };
  const createIssue = async () => {
    const r = await api<{ id: number }>('/api/issues', { method: 'POST', json: { title: `${g.class}: ${String(g.message).slice(0, 110)}`, severity: g.handled ? 'low' : 'high', service: g.service, sourceType: 'error', sourceRef: fp, description: `Error group first seen ${new Date(g.firstSeen).toISOString()}${g.firstVersion ? ` in ${g.firstVersion}` : ''}.` } });
    nav(link(`/issues/${r.id}`));
  };
  return (
    <div className="flex flex-col gap-4">
      <Trail label={g.class} fallback={[{ path: link('/errors'), label: 'Errors' }]} />
      <div className="page-header flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h1 className="text-[19px] font-semibold tracking-tight" style={{ color: g.handled ? undefined : '#ff9b9b' }}>{g.class}</h1>
            {g.handled ? <StateTag kind="neutral">handled</StateTag> : <StateTag kind="crit">unhandled</StateTag>}
            <StateTag kind={g.status === 'resolved' ? 'good' : g.status === 'ignored' ? 'neutral' : 'warn'}>{g.status}</StateTag>
          </div>
          <div className="mt-1.5 text-[13.5px]">{g.message}</div>
          <div className="text-mute mt-1 text-[12px]">{g.service} · {g.operation ? <OpName name={g.operation} /> : 'no operation'} · fingerprint <span className="mono">{g.fingerprint}</span></div>
          {/* 0.27.4: who changed its status, and when. */}
          <ChangedBy key={g.status} target={`error:${g.fingerprint}`} className="mt-1" />
        </div>
        <div className="page-header-right flex gap-2 shrink-0">
          {inv?.group && <button className="btn btn-primary" onClick={() => nav(link(`/investigations/${inv.group!.groupId}`))}><Microscope size={13} />Investigate</button>}
          {data.issues[0] ? <button className="btn" onClick={() => nav(link(`/issues/${data.issues[0].id}`))}>Issue #{data.issues[0].id}</button> : <Can perm="data.triage"><button className="btn" onClick={createIssue}><ClipboardPlus size={13} />Create issue</button></Can>}
          <Can perm="data.triage">{g.status === 'open' ? (<>
            <button className="btn" onClick={() => setStatus('resolved')}><CheckCircle2 size={13} />Resolve</button>
            <button className="btn btn-ghost" onClick={() => setStatus('ignored')}><EyeOff size={13} />Ignore</button>
          </>) : <button className="btn" onClick={() => setStatus('open')}><RotateCcw size={13} />Reopen</button>}</Can>
        </div>
      </div>
      <div className="grid grid-cols-2 @3xl:grid-cols-5 gap-3">
        <Stat label="In this window" value={num(data.windowCount)} />
        <Stat label="All time" value={num(g.count)} />
        <Stat label="Users affected" value={num(data.users.length)} />
        <Stat label="First seen" value={<span className="text-[16px]"><Ago ts={g.firstSeen} /></span>} sub={g.firstVersion ? `in release ${g.firstVersion}` : undefined} />
        <Stat label="Last seen" value={<span className="text-[16px]"><Ago ts={g.lastSeen} /></span>} />
      </div>
      <ChartCard title="Occurrences"><TimeChart data={data.series.points} series={[{ key: 'count', label: 'Occurrences', color: g.handled ? '#82829a' : STATUS.crit, type: 'bar' }]} height={130} fmt={(v) => num(v)} /></ChartCard>
      <ErrorStandsOutCard fp={g.fingerprint} />
      <FixesCard fp={g.fingerprint} />
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Latest stack trace" sub={data.latest ? time(data.latest.ts, true) : undefined} className="@5xl:col-span-2">
          {data.latest ? <StackTrace frames={data.latest.frames} stack={data.latest.stack} /> : <Empty title="No occurrence stored" />}
        </Card>
        <div className="flex flex-col gap-3">
          <Card title="Releases" pad={false}>
            <DataTable rows={data.versions} cols={[
              { key: 'v', label: 'Version', render: (v: any) => <span className="mono">{v.version || '—'}</span> },
              { key: 'n', label: 'Events', num: true, render: (v: any) => num(v.n) },
              { key: 'l', label: 'Last', num: true, render: (v: any) => <span className="text-mute"><Ago ts={v.last} /></span> },
            ]} />
          </Card>
          <Card title="Operations" pad={false}>
            <DataTable rows={data.operations} empty={<Empty title="—" />} cols={[
              { key: 'o', label: 'Where', render: (o: any) => o.operation ? <OpName name={o.operation} /> : '—' },
              { key: 'n', label: 'Events', num: true, render: (o: any) => num(o.n) },
            ]} />
          </Card>
          {data.users.length > 0 && (
            <Card title="Affected users" pad={false}>
              <DataTable rows={data.users} maxHeight={220} onRow={(u: any) => nav(link(`/users/${enc(u.user_id)}`))} cols={[
                { key: 'u', label: 'User', render: (u: any) => u.user_id },
                { key: 'n', label: 'Events', num: true, render: (u: any) => num(u.n) },
              ]} />
            </Card>
          )}
        </div>
      </div>
      <Card title="Occurrences" sub="most recent 50" pad={false}>
        <DataTable rows={data.occurrences} onRow={(o: any) => o.execution_id && nav(link(`/executions/${o.execution_id}`))} cols={[
          { key: 't', label: 'Time', render: (o: any) => time(o.ts, true) },
          { key: 'v', label: 'Release', render: (o: any) => <span className="mono text-[11.5px]">{o.version || '—'}</span> },
          { key: 'i', label: 'Instance', render: (o: any) => <span className="mono text-[11.5px] text-ink2">{o.instance}</span> },
          { key: 'u', label: 'User', render: (o: any) => o.user_id || '—' },
          { key: 's', label: 'Status', render: (o: any) => o.http_status ?? '—' },
          { key: 'm', label: 'Message', render: (o: any) => <span className="text-mute truncate inline-block max-w-[380px] align-middle">{o.message}</span> },
          { key: 'x', label: '', render: (o: any) => o.execution_id ? <span className="link whitespace-nowrap">See trace →</span> : null },
        ]} />
      </Card>
    </div>
  );
}
