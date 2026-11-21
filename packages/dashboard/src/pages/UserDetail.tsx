import { useParams, Link, useNavigate } from 'react-router-dom';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, OpName, StatusBadge, Stat } from '../components/ui';

export default function UserDetail() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/users/${encodeURIComponent(id)}${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const failed = data.actions.filter((a: any) => a.failed).length;
  // Group consecutive actions into sessions (gap > 30 min).
  const sessions: any[][] = [];
  for (const a of data.actions) {
    const cur = sessions[sessions.length - 1];
    if (cur && cur[cur.length - 1].ts - a.ts < 30 * 60e3) cur.push(a); else sessions.push([a]);
  }
  return (
    <div className="flex flex-col gap-4">
      <Link to={link('/users')} className="text-mute hover:text-ink text-[12px] -mb-2">← Users</Link>
      <PageHeader title={id} sub={id.includes('@') ? `customer ${id.split('@')[1]}` : undefined} />
      <div className="grid grid-cols-2 @3xl:grid-cols-4 gap-3">
        <Stat label="Actions in window" value={num(data.actions.length)} />
        <Stat label="Failed" value={num(failed)} color={failed ? '#ff8a8a' : undefined} />
        <Stat label="Sessions" value={num(sessions.length)} />
        <Stat label="Distinct errors" value={num(data.errors.length)} />
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Activity replay" sub="newest first, grouped into sessions" pad={false} className="@5xl:col-span-2">
          {sessions.length === 0 ? <Empty title="No activity in this window" /> : (
            <div className="max-h-[560px] overflow-auto">
              {sessions.map((s, i) => (
                <div key={i}>
                  <div className="px-3.5 py-1.5 text-[11px] uppercase tracking-wider text-mute bg-[#111118] border-b border-line sticky top-0">Session · {time(s[s.length - 1].ts, true)} → {time(s[0].ts)} · {s.length} actions</div>
                  {s.map((a: any) => (
                    <div key={a.id} className="flex items-center gap-3 px-3.5 py-1.5 border-b border-[#1b1b23] hover:bg-[#16161e] cursor-pointer" onClick={() => nav(link(`/executions/${a.id}`))}>
                      <span className="mono text-mute text-[11.5px] w-16">{time(a.ts)}</span>
                      <span className="flex-1 min-w-0"><OpName name={a.name} />{a.error_message && <span className="text-[#ff9b9b] text-[12px] ml-2 truncate">{a.error_message}</span>}</span>
                      <StatusBadge status={a.status} />
                      <span className="w-16 text-right tabular-nums">{ms(a.duration)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </Card>
        <div className="flex flex-col gap-3">
          <Card title="Actions" pad={false}>
            <DataTable rows={data.operations} cols={[
              { key: 'n', label: 'Operation', render: (o: any) => <OpName name={o.name} /> },
              { key: 'c', label: 'Calls', num: true, render: (o: any) => num(o.calls) },
              { key: 'f', label: 'Failed', num: true, render: (o: any) => o.failed ? <span style={{ color: '#ff8a8a' }}>{o.failed}</span> : <span className="text-mute">0</span> },
            ]} />
          </Card>
          <Card title="Common paths" sub="action → next action" pad={false}>
            {data.paths.length ? data.paths.map((p: any) => <div key={p.path} className="flex justify-between gap-2 px-3.5 py-1.5 border-b border-[#1b1b23] text-[12px]"><span className="mono truncate">{p.path}</span><span className="tabular-nums text-ink2">{p.n}</span></div>) : <Empty title="Not enough actions" />}
          </Card>
          {data.errors.length > 0 && (
            <Card title="Errors hit" pad={false}>
              <DataTable rows={data.errors} onRow={(e: any) => nav(link(`/errors/${e.fingerprint}`))} cols={[
                { key: 'c', label: 'Error', render: (e: any) => <span className="text-[#ff9b9b]">{e.class}</span> },
                { key: 'n', label: 'Count', num: true, render: (e: any) => e.n },
              ]} />
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
