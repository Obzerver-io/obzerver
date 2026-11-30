import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Users as UsersIcon, Search } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, ago, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, Seg } from '../components/ui';

export default function Users() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [group, setGroup] = useState<'user' | 'customer'>('user');
  const [q, setQ] = useState('');
  const { data, error } = useApi<any[]>(`/api/users${win.q({ groupBy: group === 'customer' ? 'customer' : '' })}`, [win.tick, group]);
  const rows = (data || []).filter((r) => !q || (r.userId || r.customer).toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<UsersIcon size={18} className="text-brand" />} title="Users"
        sub={<>Who is affected. Users come from <span className="mono">req.user.id</span>, the <span className="mono">http.getUserId</span> option or <span className="mono">obzerver.setUser()</span>.</>} />
      <Card pad={false} title={
        <div className="flex items-center gap-2">
          <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><input className="input pl-8 w-[260px] h-7" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <Seg value={group} onChange={setGroup} options={[{ id: 'user', label: 'By user' }, { id: 'customer', label: 'By customer (email domain)' }]} />
        </div>
      }>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : group === 'user' ? (
            <DataTable rows={rows} initialSort="calls" onRow={(r: any) => nav(link(`/users/${enc(r.userId)}`))} rowKey={(r: any) => r.userId}
              paged noun="users" resetKey={`${q}|${group}|${win.service}|${win.env}`}
              empty={data.length > 0
                ? <Empty title="No users match the filter">Change or clear the filter above to see more.</Empty>
                : <Empty title="No identified users">Set http.getUserId in the SDK options, or populate req.user.</Empty>}
              cols={[
                { key: 'u', label: 'User', sort: (r: any) => r.userId, render: (r: any) => <span className="font-medium">{r.userId}</span> },
                { key: 'c', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'o', label: 'Operations', num: true, sort: (r: any) => r.operations, render: (r: any) => num(r.operations) },
                { key: 'f', label: 'Failure rate', num: true, sort: (r: any) => r.failureRate, render: (r: any) => <span style={{ color: r.failureRate > 2 ? '#ff8a8a' : r.failureRate > 0 ? 'var(--color-ink2)' : 'var(--color-mute)' }}>{pct(r.failureRate)} <span className="text-mute text-[11px]">({r.failed})</span></span> },
                { key: 'a', label: 'Avg latency', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'l', label: 'Last seen', num: true, sort: (r: any) => r.lastSeen, render: (r: any) => <span className="text-ink2">{ago(r.lastSeen)}</span> },
              ]} />
          ) : (
            <DataTable rows={rows} initialSort="calls" rowKey={(r: any) => r.customer}
              paged noun="customers" resetKey={`${q}|${group}|${win.service}|${win.env}`}
              empty={data.length > 0
                ? <Empty title="No customers match the filter">Change or clear the filter above to see more.</Empty>
                : <Empty title="No customers yet">Customers are the email domains of identified users.</Empty>}
              cols={[
                { key: 'c', label: 'Customer', sort: (r: any) => r.customer, render: (r: any) => <span className="font-medium">{r.customer}</span> },
                { key: 'u', label: 'Users', num: true, sort: (r: any) => r.users, render: (r: any) => num(r.users) },
                { key: 'n', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'f', label: 'Failure rate', num: true, sort: (r: any) => r.failureRate, render: (r: any) => <span style={{ color: r.failureRate > 2 ? '#ff8a8a' : undefined }}>{pct(r.failureRate)} <span className="text-mute text-[11px]">({r.failed})</span></span> },
                { key: 'l', label: 'Last seen', num: true, sort: (r: any) => r.lastSeen, render: (r: any) => ago(r.lastSeen) },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}
