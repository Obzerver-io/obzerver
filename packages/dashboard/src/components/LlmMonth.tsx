// 0.30.5: this month's AI spend: the card (spent, the budget, where the month ends, setting the budget right there)
// and the chart (spent so far, day by day, the pace to the month's end, and the budget). Simple mode's AI page and
// LLM calls → Spend share them.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Gem, Pencil } from 'lucide-react';
import { ResponsiveContainer, ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';
import { api } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { hasPlus } from '../lib/plus';
import { Question, type Tone } from '../pages/simple/shared';

export interface AiMonth { spent: number | null; budget: number | null; projected: number | null; billed: boolean; runsOut: string | null; monthName: string; perTenant?: number | null; perUser?: number | null; overTenants?: Array<{ key: string; cost: number }>; overUsers?: Array<{ key: string; cost: number }> }
export interface AiMonthDays extends AiMonth { days: Array<{ day: string; cost: number }>; daysInMonth: number }

export const usd = (v: number) => (v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : v >= 0.01 ? `$${v.toFixed(2)}` : v > 0 ? '< $0.01' : '$0');
const toneOf = (m: AiMonth): Tone => {
  if (m.budget == null || m.spent == null) return 'neutral';
  const over = m.projected != null && m.projected > m.budget;
  return over ? (m.spent >= m.budget ? 'bad' : 'warn') : 'good';
};

/** Spent this month against the budget, and setting it right here (Obzerver Plus). `more`: per tenant and per user too. */
export function MonthCard({ m, onSaved, more, className }: { m: AiMonth; onSaved: () => void; more?: boolean; className?: string }) {
  const win = useWin();
  const link = useLinkQS();
  const plus = hasPlus(win.meta, 'llm-costs');
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState({ monthly: '', perTenant: '', perUser: '' });
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (m.spent == null) return null;
  const top = Math.max(m.budget ?? 0, m.projected ?? 0, m.spent) || 1;
  const tone = toneOf(m);
  const over = m.budget != null && m.projected != null && m.projected > m.budget;
  const str = (x: number | null | undefined) => (x == null ? '' : String(x));
  const open = () => { setV({ monthly: m.budget != null ? String(m.budget) : m.projected ? String(Math.ceil(m.projected / 10) * 10) : '', perTenant: str(m.perTenant), perUser: str(m.perUser) }); setErr(null); setEdit(true); };
  const save = async (body: Record<string, string | null>) => {
    setSaving(true); setErr(null);
    try { await api('/api/llm/budget', { method: 'PUT', json: body }); setEdit(false); onSaved(); } catch (e) { setErr((e as Error).message); }
    setSaving(false);
  };
  const money = (k: keyof typeof v, label: string, ph: string) => (
    <label className="flex flex-col gap-1 text-[12px] text-ink2">{label}
      <span className="relative">
        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute text-[13px]">$</span>
        <input autoFocus={k === 'monthly'} inputMode="decimal" className="input h-9 w-[130px] pl-6 tabular-nums" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} placeholder={ph} />
      </span>
    </label>
  );
  const anyBudget = m.budget != null || m.perTenant != null || m.perUser != null;
  return (
    <Question className={className} title={`${m.monthName} so far`} right={<span className="text-[11.5px] text-mute">{m.billed ? 'as billed' : 'estimated'}</span>}>
      <div className={`tone-${tone} flex flex-col gap-3`}>
        <div className="flex items-baseline gap-2">
          <span className="text-[28px] font-semibold tracking-tight tabular-nums">{usd(m.spent)}</span>
          {m.budget != null && <span className="text-ink2 text-[14px]">of {usd(m.budget)}</span>}
          <span className="flex-1" />
          {plus && !edit && anyBudget && <button className="btn btn-ghost h-7 px-2 text-[12px]" onClick={open}><Pencil size={12} />Change</button>}
        </div>
        <div className="relative h-[10px] rounded-full bg-[#1d1d27]">
          {m.projected != null && <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, (m.projected / top) * 100)}%`, background: 'repeating-linear-gradient(135deg, rgba(139,123,255,.28) 0 4px, transparent 4px 8px)' }} />}
          <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, (m.spent / top) * 100)}%`, background: tone === 'bad' || tone === 'warn' ? 'var(--tone)' : '#8b7bff' }} />
          {m.budget != null && <div className="absolute -top-1 -bottom-1 w-[2px] bg-ink rounded" style={{ left: `calc(${Math.min(100, (m.budget / top) * 100)}% - 1px)` }} title={`Budget ${usd(m.budget)}`} />}
        </div>
        <div className="text-[12.5px] text-ink2 leading-relaxed">
          {m.projected != null && <>At this pace, about <b className="text-ink">{usd(m.projected)}</b> by the end of {m.monthName}. </>}
          {m.budget != null ? (m.runsOut ? <span style={{ color: 'var(--tone)' }}>The budget runs out {m.runsOut === 'now' ? 'any minute' : `in ${m.runsOut}`}.</span> : over ? <span style={{ color: 'var(--tone)' }}>That's over the budget.</span> : 'That stays within the budget.')
            : <span className="text-mute">No monthly budget yet.</span>}
          {more && (m.perTenant != null || m.perUser != null) && (
            <div className="text-mute mt-1">{[m.perTenant != null && `${usd(m.perTenant)} per tenant`, m.perUser != null && `${usd(m.perUser)} per user`].filter(Boolean).join(' · ')}
              {!m.overTenants?.length && !m.overUsers?.length && <> · nobody over</>}</div>
          )}
          {more && ([['tenant', m.overTenants, m.perTenant], ['user', m.overUsers, m.perUser]] as const).map(([k, rows, cap]) => rows && rows.length > 0 && cap != null && (
            <div key={k} className="mt-2 flex flex-col gap-1">
              <div className="text-[11.5px]" style={{ color: '#ff8a8a' }}>{rows.length} {k}{rows.length > 1 ? 's' : ''} over {usd(cap)}</div>
              {rows.slice(0, 3).map((r) => (
                <Link key={r.key} to={link(`/llm/calls?${k}=${encodeURIComponent(r.key)}`)} className="flex items-center gap-2 text-[12px] hover:text-ink">
                  <span className="mono truncate flex-1">{r.key}</span><span className="tabular-nums" style={{ color: '#ff8a8a' }}>{usd(r.cost)}</span>
                </Link>
              ))}
              {rows.length > 3 && <div className="text-[11.5px] text-mute">and {rows.length - 3} more</div>}
            </div>
          ))}
        </div>
        {edit ? (
          <form className="flex flex-col gap-2.5" onSubmit={(e) => { e.preventDefault(); save(more ? { monthly: v.monthly.trim() || null, perTenant: v.perTenant.trim() || null, perUser: v.perUser.trim() || null } : { monthly: v.monthly.trim() || null }); }}>
            <div className="flex flex-wrap items-end gap-3">
              {money('monthly', more ? 'Each month' : 'A budget for each month, in US dollars', '100')}
              {more && money('perTenant', 'Per tenant', 'No limit')}
              {more && money('perUser', 'Per user', 'No limit')}
            </div>
            <div className="flex items-center gap-2">
              <button className="btn btn-primary h-9" disabled={saving}>Save</button>
              <button type="button" className="btn btn-ghost h-9" onClick={() => setEdit(false)}>Cancel</button>
              {anyBudget && <button type="button" className="btn btn-ghost h-9 text-mute" onClick={() => save(more ? { monthly: null, perTenant: null, perUser: null } : { monthly: null })}>Remove</button>}
            </div>
            {err ? <div className="text-[12px] text-[#ff8a8a]">{err}</div> : <div className="text-[11.5px] text-mute">We'll warn you when the month is heading past it, and email you as it fills up.</div>}
          </form>
        ) : !anyBudget && (plus
          ? <button className="btn btn-primary h-8 self-start" onClick={open}>Set a budget</button>
          : <div className="flex items-center gap-2 text-[12px] text-mute"><Gem size={13} className="text-brand" />Monthly budgets come with Obzerver Plus.<Link className="link" to={link('/settings?tab=plus')}>See Plus</Link></div>)}
      </div>
    </Question>
  );
}

/** Spent so far this month, day by day; the pace to the month's end (dashed); the budget (a line). */
export function MonthChart({ m, className }: { m: AiMonthDays; className?: string }) {
  if (m.spent == null) return null;
  const today = m.days.length;
  let run = 0;
  const pts: Array<{ d: number; spent?: number; pace?: number; day: number }> = m.days.map((x, i) => { run += x.cost; return { d: i + 1, spent: run, day: x.cost }; });
  const perDay = m.projected != null && today < m.daysInMonth ? (m.projected - run) / (m.daysInMonth - today + 0.0001) : 0;
  if (pts.length) pts[pts.length - 1].pace = run;
  for (let d = today + 1; d <= m.daysInMonth; d++) pts.push({ d, pace: run + perDay * (d - today), day: 0 });
  const tone = toneOf(m);
  const paceColor = tone === 'bad' ? '#e05252' : tone === 'warn' ? '#e8a92a' : '#8b7bff';
  return (
    <Question className={className} title="Spend this month" right={<span className="flex items-center gap-3 text-[11.5px] text-mute">
      <span className="flex items-center gap-1.5"><i className="w-3 h-[3px] rounded inline-block bg-[#8b7bff]" />spent</span>
      <span className="flex items-center gap-1.5"><i className="w-3 h-0 inline-block border-t-2 border-dashed" style={{ borderColor: paceColor }} />at this pace</span>
      {m.budget != null && <span className="flex items-center gap-1.5"><i className="w-3 h-0 inline-block border-t-2 border-ink" />budget</span>}
    </span>}>
      <div className="h-[210px] -ml-2">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={pts} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id="spentFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#8b7bff" stopOpacity={0.45} /><stop offset="100%" stopColor="#8b7bff" stopOpacity={0.02} /></linearGradient>
            </defs>
            <CartesianGrid vertical={false} stroke="#22222c" />
            <XAxis dataKey="d" type="number" domain={[1, m.daysInMonth]} ticks={[1, 8, 15, 22, m.daysInMonth]} tickFormatter={(v: number) => `${m.monthName.slice(0, 3)} ${v}`} tick={{ fill: '#8f96a8', fontSize: 11 }} axisLine={false} tickLine={false} />
            <YAxis domain={[0, 'auto']} tickFormatter={(v: number) => usd(v)} tick={{ fill: '#8f96a8', fontSize: 11 }} axisLine={false} tickLine={false} width={56} />
            <Tooltip cursor={{ stroke: '#3a3a48' }} contentStyle={{ background: '#15151c', border: '1px solid #2a2a36', borderRadius: 8, fontSize: 12 }}
              labelFormatter={(v: number) => `${m.monthName} ${v}`}
              formatter={(val: number, name: string, p: any) => name === 'spent' ? [`${usd(val)} so far (${usd(p.payload.day)} that day)`, 'Spent'] : [usd(val), 'At this pace']} />
            {m.budget != null && <ReferenceLine y={m.budget} ifOverflow="extendDomain" stroke="#e8e8f0" strokeWidth={1.5} label={{ value: `Budget ${usd(m.budget)}`, position: 'insideTopLeft', fill: '#c8c8d4', fontSize: 11 }} />}
            <Area dataKey="spent" type="monotone" stroke="#8b7bff" strokeWidth={2} fill="url(#spentFill)" isAnimationActive={false} connectNulls={false} />
            <Line dataKey="pace" type="linear" stroke={paceColor} strokeWidth={2} strokeDasharray="5 4" dot={false} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </Question>
  );
}
