// 0.23.2: your apps' LLM spend this month against this project's budgets, on the Usage page: the month so far, the
// forecast, the days, the tenants and users spending most, and the budgets (monthly, per tenant, per user), whose
// crossings are emailed.
import { useEffect, useState } from 'react';
import { Wallet } from 'lucide-react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { useNavigate } from 'react-router-dom';
import { Card, ErrorBox, Field, Spinner } from './ui';
import { Input } from './form';
import { UsageBar } from './Plan';
import { usd } from './LlmDetail';
import { PlusTag } from './PlusTag';

interface Budget { monthly: number | null; perTenant: number | null; perUser: number | null; thresholds: number[]; notify: string }
interface Who { key: string; cost: number; pct: number | null }
interface Report {
  month: string; budget: Budget; cost: number; billed?: boolean; lastMonth: number; forecast: number | null; pct: number | null; unpriced: number;
  days: Array<{ day: string; cost: number }>; tenants: Who[]; users: Who[]; overTenants: number; overUsers: number; notified: Array<{ pct: number; ts: number }>;
}
const str = (v: number | null | undefined) => (v == null ? '' : String(v));

export function LlmBudgetCard() {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const { data, error, reload } = useApi<Report>('/api/llm/budget', [win.tick]);
  const [f, setF] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!data) return;
    const b = data.budget;
    setF({ monthly: str(b.monthly), perTenant: str(b.perTenant), perUser: str(b.perUser), thresholds: b.thresholds.join(', '), notify: b.notify });
  }, [data]);
  useEffect(() => { if (data && window.location.hash === '#llm-budget') setTimeout(() => document.getElementById('llm-budget')?.scrollIntoView({ block: 'start' }), 50); }, [!!data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Card title="LLM spend"><Spinner /></Card>;
  const d = data;
  const set = (k: string) => (e: { target: { value: string } }) => { setSaved(false); setF({ ...f, [k]: e.target.value }); };
  const save = async () => {
    setErr(null);
    try {
      await api('/api/llm/budget', { method: 'PUT', json: {
        monthly: f.monthly.trim() || null, perTenant: f.perTenant.trim() || null, perUser: f.perUser.trim() || null,
        thresholds: f.thresholds.split(/[\s,%]+/).filter(Boolean).map(Number), notify: f.notify,
      } });
      await reload(); setSaved(true);
    } catch (e) { setErr((e as Error).message); }
  };
  const monthName = new Date(`${d.month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', timeZone: 'UTC' });
  const today = new Date().toISOString().slice(0, 10);
  const who = (title: string, rows: Who[], cap: number | null, k: 'tenant' | 'user') => (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="text-mute text-[11px] uppercase tracking-wider">{title}{cap != null && <span className="normal-case tracking-normal"> · budget {usd(cap)} each</span>}</div>
      {rows.length === 0 ? <div className="text-mute text-[12px]">No calls tied to a {k} this month (<span className="mono">obzerver.{k === 'tenant' ? 'setTenant' : 'setUser'}()</span>).</div> : rows.slice(0, 5).map((r) => (
        <button key={r.key} className="flex items-center gap-2 text-left hover:bg-[#1b1b25] rounded px-1 -mx-1" onClick={() => nav(link(`/llm/calls?${k}=${encodeURIComponent(r.key)}`))}>
          <span className="mono text-[12px] truncate flex-1">{r.key}</span>
          {r.pct != null && <span className="w-[80px]"><UsageBar used={r.cost} included={cap!} height={5} /></span>}
          <span className="tabular-nums text-[12px] w-[70px] text-right" style={{ color: r.pct != null && r.pct >= 100 ? '#ff8a8a' : undefined }}>{usd(r.cost)}</span>
        </button>
      ))}
    </div>
  );
  return (
    <Card title={<span id="llm-budget" className="inline-flex items-center gap-1.5 scroll-mt-20"><Wallet size={14} className="text-[#2bb3c0]" />LLM spend<PlusTag /></span>}
      sub={`What your apps' LLM calls cost in ${monthName} (UTC), in this project, priced as in Settings → LLM calls → LLM prices. Not part of the events above.`}>
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 @3xl:grid-cols-4 gap-2">
          {[
            ['This month', usd(d.cost), d.billed ? 'as billed, then estimated' : d.unpriced ? `${d.unpriced.toLocaleString()} calls with no price` : `${usd(d.lastMonth)} last month`],
            ['On pace for', d.forecast == null ? '—' : usd(d.forecast), d.forecast == null ? 'after the first day' : 'by the end of the month'],
            ['Tenants over budget', d.budget.perTenant == null ? '—' : String(d.overTenants), d.budget.perTenant == null ? 'no budget per tenant' : `of ${usd(d.budget.perTenant)} each`],
            ['Users over budget', d.budget.perUser == null ? '—' : String(d.overUsers), d.budget.perUser == null ? 'no budget per user' : `of ${usd(d.budget.perUser)} each`],
          ].map(([l, v, s]) => (
            <div key={l} className="rounded-lg bg-[#14141b] border border-line px-3 py-2">
              <div className="text-[11px] text-mute">{l}</div>
              <div className="text-[15px] font-semibold tabular-nums">{v}</div>
              <div className="text-[11.5px] text-ink2">{s}</div>
            </div>
          ))}
        </div>
        {d.budget.monthly != null && (
          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between text-[12.5px]"><span>Monthly budget</span><span className="text-ink2 tabular-nums">{usd(d.cost)} of {usd(d.budget.monthly)}{d.forecast != null && d.forecast > d.budget.monthly ? <span style={{ color: '#ffb38a' }}> · on pace to go over</span> : ''}</span></div>
            <UsageBar used={d.cost} included={d.budget.monthly} thresholds={d.budget.thresholds} height={8} />
          </div>
        )}
        <div className="h-[150px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={d.days} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid vertical={false} stroke="#22222c" />
              <XAxis dataKey="day" tickFormatter={(v: string) => String(Number(v.slice(8)))} tick={{ fill: '#8f96a8', fontSize: 11 }} axisLine={false} tickLine={false} interval={2} />
              <YAxis tickFormatter={(v: number) => usd(v)} tick={{ fill: '#8f96a8', fontSize: 11 }} axisLine={false} tickLine={false} width={56} />
              <Tooltip cursor={{ fill: 'rgba(255,255,255,.04)' }} contentStyle={{ background: '#15151c', border: '1px solid #2a2a36', borderRadius: 8, fontSize: 12 }} formatter={(v: number) => [usd(v), 'Cost']} />
              {d.budget.monthly != null && <ReferenceLine y={d.budget.monthly / d.days.length} stroke="#ffb38a" strokeDasharray="4 4" />}
              <Bar dataKey="cost" fill="#2bb3c0" radius={[2, 2, 0, 0]} isAnimationActive={false} shape={(p: any) => <rect x={p.x} y={p.y} width={p.width} height={p.height} rx={2} fill={p.payload.day > today ? 'transparent' : p.payload.day === today ? '#2bb3c080' : '#2bb3c0'} />} />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-4">
          {who('Tenants spending most', d.tenants, d.budget.perTenant, 'tenant')}
          {who('Users spending most', d.users, d.budget.perUser, 'user')}
        </div>
        <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-x-4 gap-y-3 text-[12.8px]">
          <Field label="Monthly budget ($)" hint="Empty: none. Resets on the 1st (UTC).">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.monthly ?? ''} onChange={set('monthly')} />
          </Field>
          <Field label="Per tenant, monthly ($)" hint="Emailed once a month per tenant that goes over.">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.perTenant ?? ''} onChange={set('perTenant')} />
          </Field>
          <Field label="Per user, monthly ($)" hint="Emailed once a month per user that goes over.">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.perUser ?? ''} onChange={set('perUser')} />
          </Field>
          <Field label="Notify at, % of the monthly budget (up to five)">
            <Input className="input h-8 w-full" placeholder="80, 100" value={f.thresholds ?? ''} onChange={set('thresholds')} />
          </Field>
          <Field label="Email to" hint="Needs email set up in Integrations → Email.">
            <Input className="input h-8 w-full" placeholder="you@example.com" value={f.notify ?? ''} onChange={set('notify')} />
          </Field>
          <div className="flex items-end gap-2">
            <button className="btn btn-primary h-8" onClick={save}>Save budgets</button>
            {saved && <span className="text-[12px]" style={{ color: '#3ccf7a' }}>Saved</span>}
          </div>
        </div>
        <div className="text-[11.5px] text-mute">Budgets warn; they never block your app's calls.{d.notified.length ? ` Emailed this month at ${d.notified.map((n) => `${n.pct}%`).join(', ')}.` : ''}</div>
        {err && <div className="text-[12.5px]" style={{ color: '#f2a0a0' }}>{err}</div>}
      </div>
    </Card>
  );
}
