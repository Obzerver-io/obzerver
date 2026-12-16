import { Trail } from '../lib/trail';
import { qUnscoped } from '../components/Scope';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, pct } from '../lib/format';
import { useTenantHref } from '../lib/plus';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, OpName, Stat } from '../components/ui';
import { SessionBlock, LastSeen, type Session } from '../components/sessions';

export default function UserDetail() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const tenantHref = useTenantHref();
  const { data, error } = useApi<any>(`/api/users/${encodeURIComponent(id)}${qUnscoped(win.q())}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const sessions: Session[] = data.sessions;
  const more = data.sessionCount > sessions.length;
  return (
    <div className="flex flex-col gap-4">
      <Trail label={id} fallback={[{ path: link('/users'), label: 'Users' }]} />
      <PageHeader title={id} sub={data.tenants.length ? <span className="inline-flex items-center gap-1.5">tenant {data.tenants.map((t: string, i: number) => <span key={t}>{i > 0 && ', '}<Link to={tenantHref(t, data.tenantGuessed)} className="text-ink2 hover:text-ink underline decoration-dotted underline-offset-4">{t}</Link></span>)}{data.tenantGuessed && <span className="text-[10.5px] text-mute border border-line rounded px-1 py-[0.5px]">email domain</span>}</span> : undefined} right={<div className="flex items-center gap-3"><LastSeen ts={data.lastSeen} /><button type="button" className="btn" title="Every page narrowed to this user: requests, queries, errors, logs" onClick={() => { const l = link('/'); nav(`${l}${l.includes('?') ? '&' : '?'}user=${encodeURIComponent(id)}`); }}>See the dashboard as this user</button></div>} />
      <div className={`grid grid-cols-2 gap-3 ${data.rateLimited > 0 ? '@3xl:grid-cols-5' : '@3xl:grid-cols-4'}`}>
        <Stat label="Actions in window" value={num(data.actionCount)} />
        <Stat label="Failed" value={num(data.failedCount)} color={data.failedCount ? '#ff8a8a' : undefined} />
        <Stat label="Sessions" value={num(data.sessionCount)} />
        <Stat label="Distinct errors" value={num(data.errors.length)} />
        {data.rateLimited > 0 && <Stat label="Rate limited" value={num(data.rateLimited)} sub={`${pct(data.rateLimitedShare)} of requests answered 429`} color="#ffb27a" />}
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Activity replay" sub={more ? `latest ${sessions.length} of ${num(data.sessionCount)} sessions, newest first` : 'newest first'} pad={false} className="@5xl:col-span-2"
          right={data.sessionCount > 0 && <Link to={link(`/users/${encodeURIComponent(id)}/sessions`)} className="text-[12px] text-ink2 hover:text-ink border border-line hover:border-line2 rounded-md px-2.5 py-1 whitespace-nowrap">All sessions ({num(data.sessionCount)}) →</Link>}>
          {sessions.length === 0 ? <Empty title="No activity in this window" /> : (
            <div className="max-h-[560px] overflow-auto">
              {sessions.map((s) => <SessionBlock key={s.n} s={s} />)}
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
