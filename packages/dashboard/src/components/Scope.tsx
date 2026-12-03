// One tenant's or one user's view of the dashboard: the tenant picker and user chip in the top bar, and the
// "Who called" card on a route's, query's or outbound call's page.
import { Building2, User, X } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card } from './ui';
import { Select } from './form';
import { TenantName } from '../pages/Users';

/** A window's query string without the tenant/user filter: for pages that are about all tenants, or about one by themselves. */
export function qUnscoped(q: string): string {
  const p = new URLSearchParams(q.replace(/^\?/, ''));
  for (const k of ['tenant', 'tenantGuessed', 'user']) p.delete(k);
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** The top bar's tenant picker ("All tenants", then the busiest), and the chosen user as a chip. */
export function ScopePicker() {
  const win = useWin();
  const { data } = useApi<any[]>(`/api/users${qUnscoped(win.q({ groupBy: 'tenant' }))}`, [win.tick, win.service, win.env]);
  const tenants = (data ?? []).filter((t) => t.tenant).slice(0, 200);
  const value = win.tenant ? `${win.tenantGuessed ? 'g' : 't'}:${win.tenant}` : '';
  const known = !win.tenant || tenants.some((t) => `${t.guessed ? 'g' : 't'}:${t.tenant}` === value);
  return (
    <>
      {(tenants.length > 0 || win.tenant) && (
        <Select className={`select max-w-[220px] ${win.tenant ? '!border-[#5b4bd6] !text-white' : ''}`} value={value} aria-label="Tenant"
          title={win.tenant ? 'Every page shows only this tenant\'s requests, and what they did' : 'Show one tenant only'}
          onChange={(e) => { const v = e.target.value; win.setTenant(v ? v.slice(2) : '', v.startsWith('g:')); }}>
          <option value="">All tenants</option>
          {!known && <option value={value}>{win.tenant}{win.tenantGuessed ? ' (email domain)' : ''}</option>}
          {tenants.map((t) => <option key={`${t.guessed ? 'g' : 't'}:${t.tenant}`} value={`${t.guessed ? 'g' : 't'}:${t.tenant}`}>{t.tenant}{t.guessed ? ' (email domain)' : ''}</option>)}
        </Select>
      )}
      {win.user && (
        <span className="inline-flex items-center gap-1.5 h-[30px] pl-2.5 pr-1 rounded-md border text-[12.5px] text-white" style={{ borderColor: '#5b4bd6', background: 'rgba(91,75,214,.12)' }}
          title="Every page shows only this user's requests, and what they did">
          <User size={13} className="text-[#a99bff]" /><span className="mono max-w-[220px] truncate">{win.user}</span>
          <button type="button" className="inline-flex w-5 h-5 items-center justify-center rounded hover:bg-[#2a2a35] text-mute hover:text-ink" aria-label="Show all users" title="Show all users" onClick={() => win.setUser('')}><X size={12} /></button>
        </span>
      )}
    </>
  );
}

interface Caller { id: string; guessed?: boolean; calls: number; failed: number; failureRate: number; p95: number | null; share: number }
export interface Who { tenants: Caller[]; users: Caller[]; tenantCount: number; userCount: number; anonymous: number; total: number }

function CallerRows({ rows, onPick, tenant }: { rows: Caller[]; onPick: (c: Caller) => void; tenant?: boolean }) {
  return (
    <div className="flex flex-col">
      <div className="grid grid-cols-[minmax(0,1fr)_120px_70px_60px] gap-3 px-3.5 py-1.5 text-[10.5px] uppercase tracking-wider text-mute border-b border-line">
        <span>{tenant ? 'Tenant' : 'User'}</span><span>Calls</span><span className="text-right">Failed</span><span className="text-right">p95</span>
      </div>
      {rows.map((c) => (
        <button key={`${c.guessed ? 'g' : 't'}:${c.id}`} type="button" onClick={() => onPick(c)} title={`Show only ${c.id}`}
          className="grid grid-cols-[minmax(0,1fr)_120px_70px_60px] gap-3 items-center px-3.5 py-2 text-left text-[12.5px] border-b border-line last:border-b-0 hover:bg-[#15151c]">
          <span className="min-w-0 truncate">{tenant ? <TenantName name={c.id} guessed={c.guessed} /> : <span className="mono">{c.id}</span>}</span>
          <span className="flex items-center gap-2 tabular-nums">
            <span className="w-11 text-right">{num(c.calls)}</span>
            <span className="flex-1 h-1.5 rounded-full bg-[#22222b] overflow-hidden"><span className="block h-full rounded-full bg-[#7c6cf0]" style={{ width: `${Math.max(3, c.share)}%` }} /></span>
          </span>
          <span className={`text-right tabular-nums ${c.failed ? 'text-[#ff8a8a]' : 'text-mute'}`}>{c.failed ? pct(c.failureRate) : '0'}</span>
          <span className="text-right tabular-nums text-ink2">{ms(c.p95)}</span>
        </button>
      ))}
    </div>
  );
}

/** Which tenants and users called this, with their calls, failures and p95; picking one narrows the dashboard to them. */
export function WhoCalledCard({ who, what = 'route' }: { who?: Who | null; what?: string }) {
  const win = useWin();
  if (!who) return null;
  // Narrowed to a tenant or user already: listing it again says nothing.
  const tenants = win.tenant || win.user ? [] : who.tenants;
  const users = win.user ? [] : who.users;
  if (!tenants.length && !users.length) return null;
  const more = (shown: number, all: number, noun: string) => (all > shown ? ` · top ${shown} of ${num(all)} ${noun}` : '');
  const anon = who.anonymous ? ` · ${num(who.anonymous)} of ${num(who.total)} calls from signed-out visitors` : '';
  return (
    <Card title="Who called" pad={false}
      sub={`the tenants and users behind this ${what}'s calls${win.tenant || win.user ? '' : ', busiest first'}; pick one to see the dashboard as them${anon}`}>
      <div className={`grid ${tenants.length && users.length ? '@4xl:grid-cols-2 @4xl:divide-x' : ''} divide-line`}>
        {tenants.length > 0 && (
          <div>
            <div className="px-3.5 pt-2.5 pb-1 text-[11.5px] text-ink2 inline-flex items-center gap-1.5"><Building2 size={12} />Tenants{more(tenants.length, who.tenantCount, 'tenants')}</div>
            <CallerRows rows={tenants} tenant onPick={(c) => win.setTenant(c.id, !!c.guessed)} />
          </div>
        )}
        {users.length > 0 && (
          <div>
            <div className="px-3.5 pt-2.5 pb-1 text-[11.5px] text-ink2 inline-flex items-center gap-1.5"><User size={12} />{win.tenant ? `${win.tenant}'s users` : 'Users'}{more(users.length, who.userCount, 'users')}</div>
            <CallerRows rows={users} onPick={(c) => win.setUser(c.id)} />
          </div>
        )}
      </div>
    </Card>
  );
}
