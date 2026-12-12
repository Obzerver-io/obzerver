import { useEffect, useState } from 'react';
import { Gauge, Check, Lock, Pause, Play, Bell, ShieldCheck, Info, Sparkles } from 'lucide-react';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';
import { api, useApi } from '../lib/api';
import { useCan, RoleNote } from '../lib/auth';
import { useWin } from '../lib/ctx';
import { Card, PageHeader, Spinner, ErrorBox, StateTag, DataTable, ShareBar, Field, type Col } from '../components/ui';
import { SERIES } from '../components/charts';
import { UsageBar, STATE_TEXT, events, pctText } from '../components/Plan';
import { Input, Select } from '../components/form';
import { FEATURES, usedBy } from '../features';
import { PlusTag } from '../components/PlusTag';

type PlanId = 'self-hosted' | 'free' | 'pro' | 'scale' | 'enterprise';
interface Plan { id: PlanId; name: string; included: number | null; retentionDays: number | null; features: { logs: boolean; alerts: boolean; slos: boolean }; overage: 'none' | 'reduce' | 'billed' }
interface Settings { plan: PlanId; enterprise: { included: number; retentionDays: number }; budget: number | null; spikeProtection: boolean | null; thresholds: number[]; notify: string; overageRate: number | null }
interface App { service: string; env: string | null; billed: number; requests: number; jobs: number; errors: number; logs: number; spans: number }
export interface UsageReport {
  plan: Plan; plans: Plan[]; settings: Settings; month: string; resetsAt: number; used: number; included: number | null; pct: number | null;
  today: number; projected: number; overage: number; unbilled: number; dropped: number;
  kinds: { requests: number; jobs: number; errors: number; logs: number; spans: number };
  state: keyof typeof STATE_TEXT; reason: string | null;
  spikeProtection: { on: boolean; limit: number | null; tripped: number | null; resumed: boolean };
  pausedAt: number | null; notified: { pct: number; ts: number; used: number }[];
  limits: { dailyPace: number | null; refuseAt: number | null; spanTreeDays: number | null };
  daily: { day: string; events: number; unbilled: number; dropped: number }[];
  byProject: { slug: string; name: string; billed: number; unbilled: number; dropped: number; apps: App[] }[];
}

const KINDS: [keyof UsageReport['kinds'], string][] = [['requests', 'Requests'], ['jobs', 'Job runs'], ['errors', 'Errors'], ['logs', 'Log entries'], ['spans', 'Method spans']];
const dateText = (t: number) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const money = (n: number) => `$${n.toLocaleString(undefined, { maximumFractionDigits: n < 10 ? 2 : 0 })}`;
const pastAllowance = (p: Plan) => p.overage === 'none' ? 'Nothing to pass' : p.overage === 'reduce' ? 'Less detail, then refused at 2×' : 'Overage, within spend controls';

export default function UsagePage() {
  const win = useWin();
  const { data, error, reload } = useApi<UsageReport>('/api/usage', [win.tick]);
  const [err, setErr] = useState<string | null>(null);
  const canSet = useCan()('settings.manage', 'account');
  const save = async (patch: Partial<Settings>) => {
    setErr(null);
    try { await api('/api/usage', { method: 'PUT', json: patch }); await reload(); win.refresh(); }
    catch (e) { setErr((e as Error).message); }
  };
  const post = async (what: 'pause' | 'resume') => { setErr(null); try { await api(`/api/usage/${what}`, { method: 'POST' }); await reload(); win.refresh(); } catch (e) { setErr((e as Error).message); } };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const u = data;
  const st = STATE_TEXT[u.state];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Gauge size={18} className="text-brand" />} title="Usage"
        sub={<>Observability Events in {new Date(u.resetsAt - 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })}, across every project. Resets {dateText(u.resetsAt)} 00:00 UTC.</>}
        right={<StateTag kind={st.tone}>{st.label}</StateTag>} />
      {!canSet && <RoleNote account perm="settings.manage" what="changing the plan, limits and notifications" />}
      {err && <div className="card px-3.5 py-2.5 text-[12.5px]" style={{ borderColor: '#5a2a2a', color: '#f2a0a0' }}>{err}</div>}

      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-4 items-start">
        <Card title="This month" className="@5xl:col-span-2">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[30px] font-semibold tracking-tight tabular-nums">{events(u.used)}</span>
            <span className="text-ink2 text-[14px]">{u.included ? <>of {events(u.included)} events{u.pct != null && <> · <b className="text-ink">{pctText(u.pct)}</b></>}</> : 'events (no allowance on Self-hosted)'}</span>
          </div>
          {u.included ? <div className="mt-3 mb-1"><UsageBar used={u.used} included={u.included} thresholds={u.settings.thresholds} /></div> : null}
          <div className="text-[12.5px] text-ink2 mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
            <span>Today <b className="text-ink tabular-nums">{events(u.today)}</b></span>
            <span>Projected by month end <b className="text-ink tabular-nums">{events(u.projected)}</b>{u.included && u.projected > u.included ? <span style={{ color: '#fab219' }}> ({events(u.projected - u.included)} over)</span> : null}</span>
            {u.overage > 0 && <span>Overage <b className="text-ink tabular-nums">{events(u.overage)}</b>{u.settings.overageRate ? <> ≈ {money((u.overage / 1e6) * u.settings.overageRate)}</> : null}</span>}
            {u.unbilled > 0 && <span title="Server errors and failed jobs collected while overage was paused">Unbilled <b className="text-ink tabular-nums">{events(u.unbilled)}</b></span>}
            {u.dropped > 0 && <span title="Events the plan didn't keep">Not kept <b className="text-ink tabular-nums">{events(u.dropped)}</b></span>}
          </div>
          {u.reason && <div className="mt-3 text-[12.5px] rounded-lg px-3 py-2 bg-[rgba(250,178,25,.08)] border border-[rgba(250,178,25,.25)]">{u.reason}</div>}
          {u.plan.id === 'self-hosted' && <div className="mt-3 text-[12.5px] text-mute">Self-hosted keeps everything. Events are still counted, so you can see what a plan would use.</div>}
          <div className="grid grid-cols-2 @lg:grid-cols-5 gap-2 mt-4">
            {KINDS.map(([k, label]) => (
              <div key={k} className="rounded-lg bg-[#14141b] border border-line px-3 py-2">
                <div className="text-[11px] text-mute">{label}</div>
                <div className="text-[15px] font-semibold tabular-nums">{events(u.kinds[k])}</div>
              </div>
            ))}
          </div>
        </Card>

        <Card title="Plan" right={<span className="text-[12px] text-mute">{u.plan.name}</span>}>
          <div className="flex flex-col gap-2 text-[13px]">
            <Row label="Included events" value={u.plan.included == null ? 'No limit' : `${events(u.plan.included)} / month`} />
            <Row label="Retention" value={u.plan.retentionDays == null ? 'Your setting (OBZERVER_RETENTION_DAYS)' : `${u.plan.retentionDays} days`} />
            {u.limits.spanTreeDays && <div className="text-[11.5px] text-mute -mt-1">Fast, successful executions keep their span tree for {u.limits.spanTreeDays} days; slow or failed ones keep it for the whole window.</div>}
            <Row label="Logs & alerts" value={<Have on={u.plan.features.logs && u.plan.features.alerts} />} />
            <Row label="SLOs" value={<Have on={u.plan.features.slos} />} />
            <Row label="Past the allowance" value={pastAllowance(u.plan)} />
          </div>
        </Card>
      </div>

      <Card title="Events per day" sub="UTC days, this month">
        <div style={{ height: 180 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={u.daily} margin={{ top: 6, right: 6, bottom: 0, left: -6 }} barCategoryGap={3}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="day" tickLine={false} axisLine={{ stroke: '#2a2a35' }} tickFormatter={(d: string) => String(Number(d.slice(8)))} interval="preserveStartEnd" />
              <YAxis tickLine={false} axisLine={false} tickFormatter={(v: number) => events(v)} width={44} />
              {u.limits.dailyPace && <ReferenceLine y={u.limits.dailyPace} stroke="#fab219" strokeDasharray="4 3" label={{ value: `Pace ${events(u.limits.dailyPace)}/day`, position: 'insideTopRight', fill: '#fab219', fontSize: 10.5 }} />}
              <Tooltip cursor={{ fill: 'rgba(255,255,255,.04)' }} isAnimationActive={false}
                content={({ active, payload }: any) => active && payload?.length ? (
                  <div className="rounded-lg border border-line2 px-3 py-1.5 text-[12px]" style={{ background: 'rgba(20,20,27,.97)' }}>
                    <div className="text-mute">{dateText(Date.parse(payload[0].payload.day))}</div>
                    <div><b>{payload[0].value.toLocaleString()}</b> events</div>
                    {payload[0].payload.unbilled > 0 && <div className="text-ink2">{payload[0].payload.unbilled.toLocaleString()} unbilled</div>}
                    {payload[0].payload.dropped > 0 && <div className="text-ink2">{payload[0].payload.dropped.toLocaleString()} not kept</div>}
                  </div>
                ) : null} />
              <Bar dataKey="events" fill={SERIES[0]} radius={[4, 4, 0, 0]} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </Card>

      <PlanPicker report={u} onSave={save} />

      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-4 items-start">
        <SpendControls report={u} onSave={save} onPost={post} />
        <Notifications report={u} onSave={save} />
      </div>

      <ByProject report={u} />

      {FEATURES.filter((f) => usedBy(win.meta?.uses, f.id)).flatMap((f) => f.usageCards ?? []).map((C, i) => <C key={i} />)}
      <AskObzeriUsage />

      <Card title="What counts" right={<Info size={14} className="text-mute" />}>
        <div className="text-[12.8px] text-ink2 leading-relaxed flex flex-col gap-2 max-w-[860px]">
          <p>One Observability Event per request, background job run, error, log entry or trace span your apps report. Events add up: a request that ran through three of your own methods, wrote two log lines and raised one error is seven events.</p>
          <p>Database-query and outbound-HTTP spans don't count: they are detail about a method span that is already counted. Runtime samples (CPU, memory, event loop) and custom metrics don't count either.</p>
          <p>To send fewer events, ignore noisy routes in the SDK (<span className="mono">ignore</span> in <span className="mono">init()</span>) and keep log levels at <span className="mono">info</span> or above in production.</p>
        </div>
      </Card>
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="flex items-center justify-between gap-3"><span className="text-ink2">{label}</span><span className="text-right">{value}</span></div>;
}
function Have({ on }: { on: boolean }) {
  return on ? <span className="inline-flex items-center gap-1" style={{ color: '#3ccf7a' }}><Check size={14} />Included</span> : <span className="inline-flex items-center gap-1 text-mute"><Lock size={13} />Not included</span>;
}

function PlanPicker({ report, onSave }: { report: UsageReport; onSave: (p: Partial<Settings>) => Promise<void> }) {
  const [ent, setEnt] = useState({ included: String(report.settings.enterprise.included), retentionDays: String(report.settings.enterprise.retentionDays) });
  const cur = report.plan.id;
  return (
    <Card title="Plans" sub="Choose the plan this server enforces" pad={false}>
      <div className="overflow-x-auto">
        <table className="w-full text-[12.8px]">
          <thead>
            <tr className="text-mute text-[11.5px] text-left">
              {['Plan', 'Included events / month', 'Retention', 'Logs & alerts', 'SLOs', 'Past the allowance', ''].map((h) => <th key={h} className="font-medium px-3.5 py-2 border-b border-line">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {report.plans.map((p) => {
              const active = p.id === cur;
              const isEnt = p.id === 'enterprise';
              return (
                <tr key={p.id} className={active ? 'bg-[rgba(255,61,127,.06)]' : ''}>
                  <td className="px-3.5 py-2.5 border-b border-line font-medium">{p.name}{active && <span className="ml-2 text-[10.5px] font-semibold text-brand">CURRENT</span>}</td>
                  <td className="px-3.5 py-2.5 border-b border-line tabular-nums">
                    {isEnt ? <Input className="input h-7 w-[120px]" aria-label="Enterprise included events" value={ent.included} onChange={(e) => setEnt({ ...ent, included: e.target.value })} /> : p.included == null ? 'No limit' : events(p.included)}
                  </td>
                  <td className="px-3.5 py-2.5 border-b border-line tabular-nums">
                    {isEnt ? <span className="inline-flex items-center gap-1.5"><Input className="input h-7 w-[70px]" aria-label="Enterprise retention days" value={ent.retentionDays} onChange={(e) => setEnt({ ...ent, retentionDays: e.target.value })} />days</span> : p.retentionDays == null ? 'Your setting' : `${p.retentionDays} days`}
                  </td>
                  <td className="px-3.5 py-2.5 border-b border-line"><Have on={p.features.logs} /></td>
                  <td className="px-3.5 py-2.5 border-b border-line"><Have on={p.features.slos} /></td>
                  <td className="px-3.5 py-2.5 border-b border-line text-ink2">{pastAllowance(p)}</td>
                  <td className="px-3.5 py-2.5 border-b border-line text-right">
                    {isEnt ? (
                      <button className="btn h-7" onClick={() => onSave({ plan: 'enterprise', enterprise: { included: Number(ent.included), retentionDays: Number(ent.retentionDays) } })}>{active ? 'Save' : 'Choose'}</button>
                    ) : !active && <button className="btn h-7" onClick={() => onSave({ plan: p.id })}>Choose</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="px-3.5 py-2.5 text-[11.5px] text-mute">Choosing a plan applies its allowance, retention and features to every project on this server. Retention takes effect at the next hourly clean-up.</div>
    </Card>
  );
}

function SpendControls({ report, onSave, onPost }: { report: UsageReport; onSave: (p: Partial<Settings>) => Promise<void>; onPost: (w: 'pause' | 'resume') => Promise<void> }) {
  const s = report.settings;
  const [budget, setBudget] = useState(s.budget == null ? '' : String(s.budget));
  const [rate, setRate] = useState(s.overageRate == null ? '' : String(s.overageRate));
  useEffect(() => { setBudget(s.budget == null ? '' : String(s.budget)); setRate(s.overageRate == null ? '' : String(s.overageRate)); }, [s.budget, s.overageRate]);
  if (report.plan.overage === 'none') {
    return <Card title="Spend controls"><div className="text-[12.8px] text-ink2">Self-hosted has no allowance, so there is nothing to control. Choose a plan above to meter against one.</div></Card>;
  }
  if (report.plan.overage === 'reduce') {
    const inc = report.plan.included ?? 0;
    return (
      <Card title="Past the Free allowance">
        <ol className="flex flex-col gap-2.5 text-[12.8px]">
          <Stage n={1} on={report.state === 'paced'} title={`Paced day: past ${events(report.limits.dailyPace)} events in one UTC day`}>Most trace waterfalls pause until 00:00 UTC.</Stage>
          <Stage n={2} on={report.state === 'reduced'} title={`Past ${events(inc)} this month`}>Charts stay live, but most traces arrive without spans.</Stage>
          <Stage n={3} on={report.state === 'refused'} title={`At ${events(report.limits.refuseAt)}`}>New telemetry is refused with a 429 until the 1st, and dropped, not queued.</Stage>
        </ol>
        <div className="text-[11.5px] text-mute mt-3">While paced or reduced, server errors, failed jobs and anything slower than 1 second keep full traces.</div>
      </Card>
    );
  }
  const paused = report.state === 'paused';
  const limitText = report.spikeProtection.limit == null ? '' : s.overageRate ? `${money(50)} of overage (${events(report.spikeProtection.limit)} events)` : `${events(report.spikeProtection.limit)} overage events (half the allowance; set a price to use $50)`;
  return (
    <Card title="Spend controls" right={paused
      ? <button className="btn h-7" onClick={() => onPost('resume')}><Play size={13} />Resume overage</button>
      : <button className="btn h-7" onClick={() => onPost('pause')}><Pause size={13} />Pause overage</button>}>
      <div className="flex flex-col gap-4 text-[12.8px]">
        <label className="flex items-start gap-3 cursor-pointer">
          <input type="checkbox" className="mt-0.5" checked={report.spikeProtection.on} onChange={(e) => onSave({ spikeProtection: e.target.checked })} />
          <div>
            <div className="font-medium flex items-center gap-1.5"><ShieldCheck size={14} className="text-mute" />Spike protection</div>
            <div className="text-ink2 mt-0.5">Pauses overage when a surge would push this month's overage to {limitText} at the current pace.{report.spikeProtection.resumed ? ' Off until the 1st: you resumed overage this month.' : ''}</div>
          </div>
        </label>
        <Field label="Monthly overage budget (events beyond the allowance)" hint="Empty: no budget. 0: collect nothing beyond the included events.">
          <div className="flex gap-2">
            <Input className="input h-8 w-[180px]" inputMode="numeric" placeholder="No budget" value={budget} onChange={(e) => setBudget(e.target.value)} />
            <button className="btn h-8" onClick={() => onSave({ budget: budget.trim() === '' ? null : Number(budget) })}>Save</button>
          </div>
        </Field>
        <Field label="Price per million overage events (optional, USD)" hint="Shows overage as money and sizes spike protection at $50.">
          <div className="flex gap-2">
            <Input className="input h-8 w-[120px]" inputMode="decimal" placeholder="—" value={rate} onChange={(e) => setRate(e.target.value)} />
            <button className="btn h-8" onClick={() => onSave({ overageRate: rate.trim() === '' ? null : Number(rate) })}>Save</button>
          </div>
        </Field>
        <div className="text-[11.5px] text-mute">While overage is paused, server errors, failed jobs, runtime and custom metrics continue unbilled. Other events beyond the allowance are dropped until the 1st, or until you resume, change the budget or upgrade.</div>
      </div>
    </Card>
  );
}

function Stage({ n, on, title, children }: { n: number; on: boolean; title: string; children: React.ReactNode }) {
  return (
    <li className={`flex gap-3 rounded-lg px-3 py-2 border ${on ? 'border-[rgba(250,178,25,.45)] bg-[rgba(250,178,25,.07)]' : 'border-line'}`}>
      <span className="w-5 h-5 rounded-full grid place-items-center text-[11px] font-semibold bg-[#1d1d27] shrink-0">{n}</span>
      <div><div className="font-medium">{title}{on && <span className="ml-2 text-[10.5px] font-semibold" style={{ color: '#fab219' }}>NOW</span>}</div><div className="text-ink2 mt-0.5">{children}</div></div>
    </li>
  );
}

function Notifications({ report, onSave }: { report: UsageReport; onSave: (p: Partial<Settings>) => Promise<void> }) {
  const s = report.settings;
  const [list, setList] = useState(s.thresholds.join(', '));
  const [to, setTo] = useState(s.notify);
  const email = useApi<any>('/api/settings');
  useEffect(() => { setList(s.thresholds.join(', ')); setTo(s.notify); }, [s.thresholds.join(','), s.notify]);
  const mailReady = !!email.data?.email?.configured;
  return (
    <Card title="Quota notifications" right={<Bell size={14} className="text-mute" />}>
      <div className="flex flex-col gap-4 text-[12.8px]">
        <Field label="Thresholds, % of the allowance (up to five)" hint="For example 50, 80, 100. Each one emails once a month.">
          <Input className="input h-8 w-full" value={list} onChange={(e) => setList(e.target.value)} placeholder="50, 80, 100" disabled={report.plan.included == null} />
        </Field>
        <Field label="Email to" hint={mailReady ? 'Comma-separated.' : 'Email isn’t set up on this server yet (Settings → Email), so notifications only show here.'}>
          <Input className="input h-8 w-full" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" disabled={report.plan.included == null} />
        </Field>
        <button className="btn btn-primary h-8 self-start" disabled={report.plan.included == null}
          onClick={() => onSave({ thresholds: list.split(/[\s,%]+/).filter(Boolean).map(Number), notify: to })}>Save notifications</button>
        {report.plan.included == null ? <div className="text-mute text-[11.5px]">Self-hosted has no allowance to notify about.</div> : report.notified.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="text-[11.5px] text-mute">This month</div>
            {report.notified.map((n) => <div key={n.pct} className="flex justify-between"><span>Passed {n.pct}%</span><span className="text-ink2">{dateText(n.ts)} · {events(n.used)} events</span></div>)}
          </div>
        )}
      </div>
    </Card>
  );
}

function ByProject({ report }: { report: UsageReport }) {
  const rows = report.byProject.flatMap((p) => p.apps.map((a) => ({ ...a, project: p.name, key: `${p.slug}/${a.service}/${a.env ?? ''}` })));
  const max = Math.max(1, ...rows.map((r) => r.billed));
  type R = (typeof rows)[number];
  const n = (key: keyof App, label: string): Col<R> => ({ key, label, num: true, sort: (r) => r[key] as number, render: (r) => events(r[key] as number) });
  const cols: Col<R>[] = [
    ...(report.byProject.length > 1 ? [{ key: 'project', label: 'Project', sort: (r: R) => r.project, render: (r: R) => r.project }] : []),
    { key: 'app', label: 'App', sort: (r) => r.service, render: (r) => <span className="font-medium">{r.service}</span> },
    { key: 'env', label: 'Environment', sort: (r) => r.env ?? '', render: (r) => r.env ?? <span className="text-mute">—</span> },
    { key: 'billed', label: 'Events', num: true, sort: (r) => r.billed, render: (r) => <span className="inline-flex items-center gap-2"><ShareBar value={r.billed} max={max} />{events(r.billed)}</span> },
    n('requests', 'Requests'), n('jobs', 'Jobs'), n('errors', 'Errors'), n('logs', 'Logs'), n('spans', 'Spans'),
  ];
  return (
    <Card title="By project and app" sub="This month" pad={false}>
      <DataTable rows={rows} cols={cols} initialSort="billed" rowKey={(r) => r.key} empty={<div className="px-3.5 py-4 text-mute text-[12.5px]">No events yet this month.</div>} />
    </Card>
  );
}

// ---------------------------------------------------------------- Ask Obzeri: tokens on your own model key

interface AiLimits {
  perQuestion: number; perHour: number; daily: number | null; monthly: number | null; budgetUnit: 'tokens' | 'usd';
  prices: { input: number | null; output: number | null }; thresholds: number[]; notify: string; historyTurns: number; perPersonDaily: number | null;
}
interface AiSum { input: number; output: number; questions: number; tokens: number; cost: number | null }
interface AiReport {
  limits: AiLimits; month: AiSum; today: AiSum; perQuestion: number | null;
  spent: { month: number; today: number }; pct: { month: number | null; today: number | null };
  blocked: { kind: string; error: string } | null; notified: number[];
  byModel: (AiSum & { name: string })[]; byProject: (AiSum & { name: string })[]; resetsAt: number;
  /** 0.27.4: this month per person; `today` against the per-person daily share. */
  byPerson?: (AiSum & { userId: number; name: string; today: number })[] | null;
  /** 0.28.1: per-person governance is on (Obzerver Plus). */
  governance?: boolean;
}
const dollars = (n: number | null | undefined) => (n == null ? null : `$${n < 1 ? n.toFixed(n < 0.01 ? 4 : 2) : n.toFixed(2)}`);
const str = (n: number | null | undefined) => (n == null ? '' : String(n));

function AskObzeriUsage() {
  const win = useWin();
  const { data, error, reload } = useApi<AiReport>('/api/ai/usage', [win.tick]);
  const [f, setF] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!data) return;
    const l = data.limits;
    setF({
      perQuestion: str(l.perQuestion), perHour: str(l.perHour), historyTurns: str(l.historyTurns), budgetUnit: l.budgetUnit,
      daily: str(l.daily), monthly: str(l.monthly), priceIn: str(l.prices.input), priceOut: str(l.prices.output),
      thresholds: l.thresholds.join(', '), notify: l.notify, perPersonDaily: str(l.perPersonDaily),
    });
  }, [data]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;
  const d = data;
  const l = d.limits;
  const set = (k: string) => (e: { target: { value: string } }) => { setSaved(false); setF({ ...f, [k]: e.target.value }); };
  const save = async () => {
    setErr(null);
    try {
      await api('/api/ai/usage', { method: 'PUT', json: {
        perQuestion: f.perQuestion, perHour: f.perHour || 0, historyTurns: f.historyTurns, budgetUnit: f.budgetUnit,
        daily: f.daily.trim() || null, monthly: f.monthly.trim() || null, perPersonDaily: (f.perPersonDaily ?? '').trim() || null,
        prices: { input: f.priceIn.trim() || null, output: f.priceOut.trim() || null },
        thresholds: f.thresholds.split(/[\s,%]+/).filter(Boolean).map(Number), notify: f.notify,
      } });
      await reload(); win.reloadMeta(); setSaved(true);
    } catch (e) { setErr((e as Error).message); }
  };
  const usd = l.budgetUnit === 'usd';
  const amount = (n: number) => (usd ? dollars(n) : `${events(n)} tokens`);
  const stat = (label: string, s: AiSum) => (
    <div className="rounded-lg bg-[#14141b] border border-line px-3 py-2">
      <div className="text-[11px] text-mute">{label}</div>
      <div className="text-[15px] font-semibold tabular-nums">{events(s.tokens)} <span className="text-[11.5px] font-normal text-ink2">tokens</span></div>
      <div className="text-[11.5px] text-ink2 tabular-nums">{s.questions} question{s.questions === 1 ? '' : 's'}{s.cost != null ? ` · ${dollars(s.cost)}` : ''}</div>
    </div>
  );
  return (
    <Card title={<span className="inline-flex items-center gap-1.5"><Sparkles size={14} className="text-brand" />Ask Obzeri</span>}
      sub="Tokens on your own model key. Questions over MCP use the client's model and cost nothing here."
      right={d.blocked ? <StateTag kind="serious">Paused</StateTag> : null}>
      <div className="flex flex-col gap-4">
        {d.blocked && <div className="text-[12.5px] rounded-lg px-3 py-2 bg-[rgba(250,178,25,.08)] border border-[rgba(250,178,25,.25)]">{d.blocked.error}</div>}
        <div className="grid grid-cols-1 @lg:grid-cols-3 gap-2">
          {stat('This month', d.month)}
          {stat('Today', d.today)}
          <div className="rounded-lg bg-[#14141b] border border-line px-3 py-2">
            <div className="text-[11px] text-mute">Per question, on average</div>
            <div className="text-[15px] font-semibold tabular-nums">{d.perQuestion == null ? '—' : <>{events(d.perQuestion)} <span className="text-[11.5px] font-normal text-ink2">tokens</span></>}</div>
            <div className="text-[11.5px] text-ink2">Capped at {events(l.perQuestion)}</div>
          </div>
        </div>
        {(l.monthly != null || l.daily != null) && (
          <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-4">
            {l.monthly != null && (
              <div className="flex flex-col gap-1.5">
                <div className="flex justify-between text-[12.5px]"><span>Monthly budget</span><span className="text-ink2 tabular-nums">{amount(d.spent.month)} of {amount(l.monthly)}</span></div>
                <UsageBar used={d.spent.month} included={l.monthly} thresholds={l.thresholds} height={8} />
              </div>
            )}
            {l.daily != null && (
              <div className="flex flex-col gap-1.5">
                <div className="flex justify-between text-[12.5px]"><span>Daily budget</span><span className="text-ink2 tabular-nums">{amount(d.spent.today)} of {amount(l.daily)}</span></div>
                <UsageBar used={d.spent.today} included={l.daily} height={8} />
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-x-4 gap-y-3 text-[12.8px]">
          <Field label="Tokens per question" hint="Past this, Obzeri answers with what it has.">
            <Input className="input h-8 w-full" inputMode="numeric" value={f.perQuestion ?? ''} onChange={set('perQuestion')} />
          </Field>
          <Field label="Questions per hour, per browser" hint="0 turns the limit off.">
            <Input className="input h-8 w-full" inputMode="numeric" value={f.perHour ?? ''} onChange={set('perHour')} />
          </Field>
          <Field label="Earlier messages sent with a question" hint="Each one is sent again on every step.">
            <Input className="input h-8 w-full" inputMode="numeric" value={f.historyTurns ?? ''} onChange={set('historyTurns')} />
          </Field>
          <Field label="Budgets in">
            <Select className="input h-8 w-full" value={f.budgetUnit ?? 'tokens'} onChange={set('budgetUnit')}>
              <option value="tokens">Tokens</option>
              <option value="usd">Dollars (needs prices)</option>
            </Select>
          </Field>
          <Field label={`Daily budget${f.budgetUnit === 'usd' ? ' ($)' : ''}`} hint="Empty: none. Resets 00:00 UTC.">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.daily ?? ''} onChange={set('daily')} />
          </Field>
          <Field label={`Monthly budget${f.budgetUnit === 'usd' ? ' ($)' : ''}`} hint="Empty: none. Resets on the 1st.">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.monthly ?? ''} onChange={set('monthly')} />
          </Field>
          {d.governance !== false && (
            <Field label={<span className="inline-flex items-center gap-1.5">{`Daily share per person${f.budgetUnit === 'usd' ? ' ($)' : ''}`}<PlusTag /></span>} hint="What one person may use a day. Empty: no limit.">
              <Input className="input h-8 w-full" inputMode="decimal" placeholder="No limit" value={f.perPersonDaily ?? ''} onChange={set('perPersonDaily')} />
            </Field>
          )}
          <Field label="Price per million input tokens ($)" hint="From your provider's price list for this model.">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="—" value={f.priceIn ?? ''} onChange={set('priceIn')} />
          </Field>
          <Field label="Price per million output tokens ($)">
            <Input className="input h-8 w-full" inputMode="decimal" placeholder="—" value={f.priceOut ?? ''} onChange={set('priceOut')} />
          </Field>
          <Field label="Notify at, % of the monthly budget (up to five)">
            <Input className="input h-8 w-full" placeholder="50, 80, 100" value={f.thresholds ?? ''} onChange={set('thresholds')} />
          </Field>
          <Field label="Email to" hint="Needs email set up in Integrations → Email.">
            <Input className="input h-8 w-full" placeholder="you@example.com" value={f.notify ?? ''} onChange={set('notify')} />
          </Field>
          <div className="flex items-end gap-2">
            <button className="btn btn-primary h-8" onClick={save}>Save limits</button>
            {saved && <span className="text-[12px]" style={{ color: '#3ccf7a' }}>Saved</span>}
          </div>
        </div>
        {err && <div className="text-[12.5px]" style={{ color: '#f2a0a0' }}>{err}</div>}

        {/* 0.27.4: who asks how much. */}
        {d.byPerson && d.byPerson.length > 0 && (
          <div className="text-[12.5px]">
            <div className="text-[11.5px] text-mute mb-1 inline-flex items-center gap-1.5">By person, this month<PlusTag /></div>
            <table className="w-full">
              <thead><tr className="text-mute text-left text-[11.5px]"><th className="font-normal py-1">Person</th><th className="font-normal text-right">Questions</th><th className="font-normal text-right">Tokens</th>{d.byPerson.some((r) => r.cost != null) && <th className="font-normal text-right">Cost</th>}<th className="font-normal text-right w-[220px]">Today{l.perPersonDaily != null ? ', of the daily share' : ''}</th></tr></thead>
              <tbody>{d.byPerson.map((r) => (
                <tr key={r.userId} className="border-t border-line">
                  <td className="py-1.5">{r.name}</td>
                  <td className="text-right tabular-nums text-ink2">{r.questions}</td>
                  <td className="text-right tabular-nums text-ink2">{events(r.tokens)}</td>
                  {d.byPerson!.some((x) => x.cost != null) && <td className="text-right tabular-nums text-ink2">{dollars(r.cost) ?? '—'}</td>}
                  <td className="text-right">
                    {l.perPersonDaily != null
                      ? <div className="inline-flex items-center gap-2 w-[200px]"><div className="flex-1"><UsageBar used={r.today} included={l.perPersonDaily} height={6} /></div><span className="tabular-nums text-ink2 text-[11.5px] w-[38px] text-right">{Math.min(999, Math.round((r.today / l.perPersonDaily) * 100))}%</span></div>
                      : <span className="tabular-nums text-ink2">{usd ? dollars(r.today) : events(r.today)}</span>}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {(d.byModel.length > 0 || d.byProject.length > 1) && (
          <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-4 text-[12.5px]">
            {[['By model', d.byModel], ['By project', d.byProject]].filter(([, rows]) => (rows as unknown[]).length > 0).map(([title, rows]) => (
              <div key={title as string}>
                <div className="text-[11.5px] text-mute mb-1">{title as string}</div>
                {(rows as (AiSum & { name: string })[]).map((r) => (
                  <div key={r.name} className="flex justify-between py-1 border-b border-line last:border-0">
                    <span className="mono text-[12px]">{r.name}</span>
                    <span className="text-ink2 tabular-nums">{events(r.tokens)} tokens · {r.questions} q{r.cost != null ? ` · ${dollars(r.cost)}` : ''}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
