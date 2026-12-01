import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bug } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Spark, Empty, Seg, StateTag, OpName, Ago } from '../components/ui';
import { STATUS } from '../components/charts';

export default function Errors() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [handled, setHandled] = useState<'0' | '1' | 'all'>('0');
  const [status, setStatus] = useState<'open' | 'resolved' | 'ignored' | ''>('');
  const { data, error } = useApi<any[]>(`/api/errors${win.q({ handled, status })}`, [win.tick]);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Bug size={18} className="text-brand" />} title="Errors"
        sub="Grouped into defects by class and stack shape. Unhandled = 5xx or a thrown job/process error; a 4xx from your own code is your API working." />
      <Card pad={false} title={
        <div className="flex items-center gap-2">
          <Seg value={handled} onChange={setHandled} options={[{ id: '0', label: 'Unhandled' }, { id: '1', label: 'Handled' }, { id: 'all', label: 'All' }]} />
          <Seg value={status} onChange={setStatus} options={[{ id: '', label: 'Any status' }, { id: 'open', label: 'Open' }, { id: 'resolved', label: 'Resolved' }, { id: 'ignored', label: 'Ignored' }]} />
        </div>
      }>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={data} initialSort="count" onRow={(g: any) => nav(link(`/errors/${g.fingerprint}`))} rowKey={(g: any) => g.fingerprint}
              empty={<Empty title="No errors in this window" icon={<span className="text-[18px]">✓</span>}>Nothing matched these filters.</Empty>}
              cols={[
                { key: 'e', label: 'Error', sort: (g: any) => g.class, render: (g: any) => (
                  <div className="min-w-0 max-w-[560px]">
                    <div className="flex items-center gap-2">
                      <span className="font-medium" style={{ color: g.handled ? 'var(--color-ink)' : '#ff9b9b' }}>{g.class}</span>
                      {g.isNew && <StateTag kind="serious">new</StateTag>}
                      {g.status !== 'open' && <StateTag kind={g.status === 'resolved' ? 'good' : 'neutral'}>{g.status}</StateTag>}
                    </div>
                    <div className="text-mute truncate text-[12px]">{g.message}</div>
                  </div>
                ) },
                { key: 'op', label: 'Where', render: (g: any) => <div className="min-w-0"><div className="truncate max-w-[220px]">{g.operation ? <OpName name={g.operation} /> : '—'}</div><div className="text-mute text-[11px]">{g.service}</div></div> },
                { key: 'trend', label: 'Trend', render: (g: any) => <Spark data={g.spark} color={g.handled ? '#82829a' : STATUS.crit} w={80} h={20} /> },
                { key: 'count', label: 'Events', num: true, sort: (g: any) => g.count, render: (g: any) => num(g.count) },
                { key: 'users', label: 'Users', num: true, sort: (g: any) => g.users, render: (g: any) => num(g.users) },
                { key: 'rel', label: 'Introduced', render: (g: any) => <span className="mono text-[11.5px] text-ink2">{g.firstVersion || '—'}</span> },
                { key: 'first', label: 'First seen', num: true, sort: (g: any) => g.firstSeen, render: (g: any) => <span className="text-mute"><Ago ts={g.firstSeen} /></span> },
                { key: 'last', label: 'Last seen', num: true, sort: (g: any) => g.lastSeen, render: (g: any) => <span className="text-ink2"><Ago ts={g.lastSeen} /></span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}
