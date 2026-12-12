import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Users as UsersIcon, Search } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { useTenantHref } from '../lib/plus';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, Seg, Ago } from '../components/ui';
import { Input } from '../components/form';

/** A code name in running text. */
const C = ({ children }: { children: string }) => <code className="mono text-[11.5px] text-ink2 bg-[#1b1b24] border border-line rounded px-1 py-[1px]">{children}</code>;

/** A tenant's name; one from the email domain says so. */
export function TenantName({ name, guessed, more = 0, strong }: { name: string | null; guessed?: boolean; more?: number; strong?: boolean }) {
  if (!name) return <span className="text-mute">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className={strong ? 'font-medium' : 'text-ink2'}>{name}</span>
      {guessed && <span className="text-[10.5px] text-mute border border-line rounded px-1 py-[0.5px]" title="No tenant was set for these requests; this is the email domain">email domain</span>}
      {more > 0 && <span className="text-[11px] text-mute">+{more}</span>}
    </span>
  );
}

export default function Users() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [group, setGroup] = useState<'user' | 'tenant'>('user');
  const [params] = useSearchParams();
  const [q, setQ] = useState(() => params.get('tenant') ?? '');
  const { data, error } = useApi<any[]>(`/api/users${win.q({ groupBy: group === 'tenant' ? 'tenant' : '' })}`, [win.tick, group]);
  const needle = q.toLowerCase();
  // While the other list loads, the previous one's rows are still here: show only rows of this list.
  const mine = data ? data.filter((r) => (group === 'user') === (r.userId !== undefined)) : null;
  const ready = !!mine && (mine.length > 0 || !data!.length);
  const rows = (mine || []).filter((r) => !q || (group === 'user' ? [r.userId, r.tenant] : [r.tenant]).some((x) => x && String(x).toLowerCase().includes(needle)));
  // A tenant's row opens its page (Plus) or the dashboard narrowed to it; "(no tenant)" has neither.
  const tenantHref = useTenantHref();
  const openTenant = (r: any) => { if (r.tenant !== '(no tenant)') nav(tenantHref(r.tenant, r.guessed)); };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<UsersIcon size={18} className="text-brand" />} title="Users"
        sub={<span className="flex flex-col gap-1.5 mt-0.5">
          <span>Who is affected. Users come from <C>req.user.id</C>, <C>http.getUserId</C> or <C>obzerver.setUser()</C>.</span>
          <span>Tenants come from <C>req.user.tenantId</C> / <C>orgId</C>, <C>http.getTenantId</C> or <C>obzerver.setTenant()</C>; without them, the email domain.</span>
        </span>} />
      <Card pad={false} title={
        <div className="flex items-center gap-2">
          <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><Input className="input pl-8 w-[260px] h-7" placeholder={group === 'user' ? 'Filter users or tenants' : 'Filter tenants'} value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <Seg value={group} onChange={setGroup} options={[{ id: 'user', label: 'By user' }, { id: 'tenant', label: 'By tenant' }]} />
        </div>
      }>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !ready ? <Spinner /> : group === 'user' ? (
            <DataTable key="users" rows={rows} initialSort="c" onRow={(r: any) => nav(link(`/users/${enc(r.userId)}`))} rowKey={(r: any) => r.userId}
              paged noun="users" resetKey={`${q}|${group}|${win.service}|${win.env}`}
              empty={mine!.length > 0
                ? <Empty title="No users match the filter">Change or clear the filter above to see more.</Empty>
                : <Empty title="No identified users">Set http.getUserId in the SDK options, or populate req.user.</Empty>}
              cols={[
                { key: 'u', label: 'User', sort: (r: any) => r.userId, render: (r: any) => <span className="font-medium">{r.userId}</span> },
                { key: 't', label: 'Tenant', sort: (r: any) => r.tenant || '', render: (r: any) => r.tenant ? <Link to={tenantHref(r.tenant, r.tenantGuessed)} onClick={(e) => e.stopPropagation()} className="hover:underline decoration-dotted underline-offset-4"><TenantName name={r.tenant} guessed={r.tenantGuessed} more={r.tenants > 1 ? r.tenants - 1 : 0} /></Link> : <TenantName name={null} /> },
                { key: 'c', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'o', label: 'Operations', num: true, sort: (r: any) => r.operations, render: (r: any) => num(r.operations) },
                { key: 'f', label: 'Failure rate', num: true, sort: (r: any) => r.failureRate, render: (r: any) => <span style={{ color: r.failureRate > 2 ? '#ff8a8a' : r.failureRate > 0 ? 'var(--color-ink2)' : 'var(--color-mute)' }}>{pct(r.failureRate)} <span className="text-mute text-[11px]">({r.failed})</span></span> },
                { key: 'a', label: 'Avg latency', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'l', label: 'Last seen', num: true, sort: (r: any) => r.lastSeen, render: (r: any) => <span className="text-ink2"><Ago ts={r.lastSeen} /></span> },
              ]} />
          ) : (
            <DataTable key="tenants" rows={rows} initialSort="n" rowKey={(r: any) => `${r.tenant}|${r.guessed}`} onRow={openTenant}
              paged noun="tenants" resetKey={`${q}|${group}|${win.service}|${win.env}`}
              empty={mine!.length > 0
                ? <Empty title="No tenants match the filter">Change or clear the filter above to see more.</Empty>
                : <Empty title="No tenants yet">Set http.getTenantId in the SDK options, or req.user.tenantId; without them, users are grouped by email domain.</Empty>}
              cols={[
                { key: 'c', label: 'Tenant', sort: (r: any) => r.tenant, render: (r: any) => <TenantName name={r.tenant} guessed={r.guessed} strong /> },
                { key: 'u', label: 'Users', num: true, sort: (r: any) => r.users, render: (r: any) => num(r.users) },
                { key: 'n', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'f', label: 'Failure rate', num: true, sort: (r: any) => r.failureRate, render: (r: any) => <span style={{ color: r.failureRate > 2 ? '#ff8a8a' : undefined }}>{pct(r.failureRate)} <span className="text-mute text-[11px]">({r.failed})</span></span> },
                { key: 'l', label: 'Last seen', num: true, sort: (r: any) => r.lastSeen, render: (r: any) => <Ago ts={r.lastSeen} /> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}
