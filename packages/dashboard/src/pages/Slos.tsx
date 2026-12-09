import { useEffect, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { Target, Plus, Pencil, Trash2, AlertTriangle } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, pct, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, StateTag, Modal, Field, KV, Seg, OpName, DataTable, Ago } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { EmailField } from './Alerts';
import { Input, Select } from '../components/form';
import { confirm } from '../components/feedback';

type State = 'healthy' | 'at_risk' | 'burning' | 'exhausted' | 'no_data';
interface Channel { type: string; url?: string; to?: string }
interface Slo { id: number; name: string; description: string | null; kind: 'http' | 'job' | 'llm'; service: string | null; operation: string | null; model?: string | null; target: number; latencyMs: number | null; windowDays: number; channels: Channel[] }
interface Burn { m5: number | null; m30: number | null; h1: number | null; h6: number | null; d1: number | null }
interface SloStatus { slo: Slo; state: State; total: number; bad: number; sli: number | null; budgetRemaining: number | null; budgetEventsLeft: number | null; burn: Burn; partialWindow: boolean; dataSince: number | null }
interface SloDetail extends SloStatus {
  history: { bucketMs: number; points: { t: number; total: number; bad: number; sli: number | null; budget: number | null }[] };
  rules: { id: number; name: string; state: string; last_value: number | null; params: { speed: 'fast' | 'slow' } }[];
  events: { id: number; ts: number; state: string; message: string; rule: string }[];
  retentionDays: number;
}

const STATE: Record<State, { kind: 'good' | 'warn' | 'serious' | 'crit' | 'neutral'; label: string }> = {
  healthy: { kind: 'good', label: 'Healthy' },
  at_risk: { kind: 'warn', label: 'At risk' },
  burning: { kind: 'serious', label: 'Burning' },
  exhausted: { kind: 'crit', label: 'Budget exhausted' },
  no_data: { kind: 'neutral', label: 'No data' },
};

const budgetColor = (b: number | null) => (b == null ? '#55556a' : b <= 0 ? STATUS.crit : b < 0.25 ? STATUS.serious : b < 0.5 ? STATUS.warn : STATUS.good);
const burnColor = (v: number | null, factor: number) => (v == null ? undefined : v > factor ? '#ff8a8a' : v > 1 ? '#ffc85a' : undefined);
const scopeLabel = (s: Slo) => `${s.service || 'all applications'}${s.operation ? ` · ${s.operation}` : ''}${s.kind === 'job' ? ' (jobs)' : s.kind === 'llm' ? ` (LLM calls${s.model ? ` to ${s.model}` : ''})` : ''}`;
const goodLabel = (s: Slo) => s.kind === 'llm'
  ? `succeed (no error, no 429)${s.latencyMs ? ` and start answering within ${s.latencyMs}ms (the first token when streamed, the whole answer otherwise)` : ''}`
  : `${s.kind === 'job' ? 'runs succeed' : 'requests succeed (non-5xx)'}${s.latencyMs ? ` and finish within ${s.latencyMs}ms` : ''}`;

function BudgetBar({ value }: { value: number | null }) {
  const w = value == null ? 0 : Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="h-1.5 rounded-full bg-[#24242e] overflow-hidden" title={value == null ? 'no data' : `${(value * 100).toFixed(1)}% budget left`}>
      <div className="h-full rounded-full" style={{ width: `${w}%`, background: budgetColor(value) }} />
    </div>
  );
}

export default function Slos() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const { data, error, reload } = useApi<SloStatus[]>('/api/slos', [win.tick]);
  const [edit, setEdit] = useState<Partial<Slo> | null>(null);
  const selected = Number(sp.get('id')) || data?.[0]?.slo.id || null;
  const select = (id: number) => { const n = new URLSearchParams(sp); n.set('id', String(id)); setSp(n, { replace: true }); };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Target size={18} className="text-brand" />} title="SLOs"
        sub="Service level objectives on real traffic: the share of good requests or job runs over a rolling window, the error budget left, and burn-rate alerts that fire before the budget runs out."
        right={<Can perm="alerts.manage"><button className="btn btn-primary" onClick={() => setEdit({ target: 99.5, windowDays: 7, kind: 'http', channels: [{ type: 'inapp' }] })}><Plus size={14} />New SLO</button></Can>} />
      {data.length === 0 ? (
        <Card><Empty title="No SLOs yet" icon={<Target size={22} />}>An SLO says how reliable something must be, e.g. 99.5% of checkout requests succeed over 7 days. Obzerver tracks the error budget and alerts on fast and slow burn.</Empty></Card>
      ) : (
        <div className="grid grid-cols-1 @5xl:grid-cols-[360px_1fr] gap-3 items-start">
          <div className="flex flex-col gap-2">
            {data.map((s) => (
              <button key={s.slo.id} onClick={() => select(s.slo.id)} className={`card text-left px-3.5 py-3 flex flex-col gap-2 ${selected === s.slo.id ? '!border-[#5a2340]' : 'hover:border-line2'}`}>
                <div className="flex items-center justify-between gap-2"><span className="font-medium truncate">{s.slo.name}</span><StateTag kind={STATE[s.state].kind}>{STATE[s.state].label}</StateTag></div>
                <div className="text-mute text-[11.5px] truncate">{scopeLabel(s.slo)} · {s.slo.target}% over {s.slo.windowDays}d</div>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[18px] font-semibold tabular-nums">{s.sli == null ? '—' : `${s.sli}%`}</span>
                  <span className="text-[11.5px] tabular-nums" style={{ color: budgetColor(s.budgetRemaining) }}>{s.budgetRemaining == null ? 'no data' : `${(s.budgetRemaining * 100).toFixed(1)}% budget left`}</span>
                </div>
                <BudgetBar value={s.budgetRemaining} />
              </button>
            ))}
          </div>
          {selected && <SloView id={selected} onEdit={(s) => setEdit(s)} onDeleted={() => { const n = new URLSearchParams(sp); n.delete('id'); setSp(n); reload(); }} />}
        </div>
      )}
      {edit && <SloEditor slo={edit} onClose={() => setEdit(null)} onSaved={(id) => { setEdit(null); reload(); select(id); }} />}
    </div>
  );
}

function SloView({ id, onEdit, onDeleted }: { id: number; onEdit: (s: Slo) => void; onDeleted: () => void }) {
  const win = useWin();
  const link = useLinkQS();
  const { data, error } = useApi<SloDetail>(`/api/slos/${id}`, [id, win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const s = data.slo;
  const pts = data.history.points;
  const burnRows: [string, number | null, number][] = [['5 minutes', data.burn.m5, 14.4], ['30 minutes', data.burn.m30, 6], ['1 hour', data.burn.h1, 14.4], ['6 hours', data.burn.h6, 6], ['1 day', data.burn.d1, 1]];
  return (
    <div className="flex flex-col gap-3 min-w-0">
      <Card title={<span className="flex items-center gap-2">{s.name}<StateTag kind={STATE[data.state].kind}>{STATE[data.state].label}</StateTag></span>}
        right={<div className="flex gap-1">
          <Can perm="alerts.manage"><button className="btn h-7" onClick={() => onEdit(s)}><Pencil size={13} />Edit</button>
          <button className="btn btn-ghost h-7 px-2" title="Delete" onClick={async () => { if (await confirm(`Delete SLO "${s.name}" and its burn alerts?`)) { await api(`/api/slos/${s.id}`, { method: 'DELETE' }); onDeleted(); } }}><Trash2 size={13} /></button></Can>
        </div>}>
        <div className="flex flex-col gap-3">
          {s.description && <div className="text-ink2">{s.description}</div>}
          <div className="text-[13px]"><b>{s.target}%</b> of {s.operation ? <OpName name={s.operation} /> : <span>{s.kind === 'job' ? 'job runs' : s.kind === 'llm' ? `LLM calls${s.model ? ` to ${s.model}` : ''}` : 'requests'}</span>} in <b>{s.service || 'all applications'}</b> {goodLabel(s)}, over a rolling <b>{s.windowDays}-day</b> window.</div>
          <div className="grid grid-cols-2 @3xl:grid-cols-4 gap-3">
            <Metric label="Achieved" value={data.sli == null ? '—' : `${data.sli}%`} sub={`target ${s.target}%`} color={data.sli != null && data.sli < s.target ? '#ff8a8a' : undefined} />
            <Metric label="Error budget left" value={data.budgetRemaining == null ? '—' : `${(data.budgetRemaining * 100).toFixed(1)}%`} color={budgetColor(data.budgetRemaining)} sub={<BudgetBar value={data.budgetRemaining} />} />
            <Metric label="Bad events left" value={data.budgetEventsLeft == null ? '—' : num(Math.max(0, data.budgetEventsLeft))} sub={`${num(data.bad)} bad of ${num(data.total)}`} />
            <Metric label="Burn rate (1h)" value={data.burn.h1 == null ? '—' : `${data.burn.h1}×`} sub="1× spends the budget exactly by window end" color={burnColor(data.burn.h1, 14.4)} />
          </div>
          {data.partialWindow && (
            <div className="flex items-center gap-2 text-[12px] text-[#ffc85a]"><AlertTriangle size={13} />
              {data.dataSince ? `Data only goes back to ${time(data.dataSince, true)}` : 'No data yet'}, so this window is partial.
              {s.windowDays > data.retentionDays && ` Retention is ${data.retentionDays} days; raise OBZERVER_RETENTION_DAYS to cover the full ${s.windowDays}-day window.`}
            </div>
          )}
        </div>
      </Card>
      <ChartCard title="Error budget burn-down" sub="share of the window's budget still unspent">
        <TimeChart data={pts} series={[{ key: 'budget', label: 'Budget left', color: SERIES[0], type: 'area' }]} height={190} fmt={(v) => `${v.toFixed(1)}%`} refLines={[{ y: 0, label: 'exhausted', color: STATUS.crit }]} zoom={false} />
      </ChartCard>
      <div className="grid grid-cols-1 @7xl:grid-cols-2 gap-3">
        <ChartCard title="SLI per bucket" sub={`good share per ${data.history.bucketMs >= 86400e3 ? 'day' : data.history.bucketMs >= 3600e3 ? `${data.history.bucketMs / 3600e3}h` : '30m'}`}>
          <TimeChart data={pts} series={[{ key: 'sli', label: 'SLI', color: SERIES[2], type: 'line' }]} height={170} fmt={(v) => `${v.toFixed(2)}%`} refLines={[{ y: s.target, label: `target ${s.target}%`, color: '#ff6b9d' }]} yDomain={['auto', 100]} zoom={false} />
        </ChartCard>
        <Card title="Burn rates" sub="multiples of the sustainable rate">
          <table className="tbl">
            <thead><tr><th>Lookback</th><th className="num">Burn rate</th><th className="num">Error rate</th></tr></thead>
            <tbody>{burnRows.map(([label, v, factor]) => (
              <tr key={label}><td>{label}</td><td className="num" style={{ color: burnColor(v, factor) }}>{v == null ? '—' : `${v}×`}</td><td className="num text-ink2">{v == null ? '—' : pct(v * (100 - s.target))}</td></tr>
            ))}</tbody>
          </table>
        </Card>
      </div>
      <Card title="Burn-rate alerts" sub="created and kept in step with this SLO" pad={false}>
        <DataTable rows={data.rules} cols={[
          { key: 's', label: 'State', render: (r) => r.state === 'firing' ? <StateTag kind="crit">firing</StateTag> : <StateTag kind="good">ok</StateTag> },
          { key: 'n', label: 'Rule', render: (r) => <div><div>{r.params.speed === 'fast' ? 'Fast burn' : 'Slow burn'}</div><div className="text-mute text-[11.5px]">{r.params.speed === 'fast' ? 'over 14.4× on both the last 1h and 5m (about 2% of a 30-day budget in an hour)' : 'over 6× on both the last 6h and 30m (about 5% of a 30-day budget in 6 hours)'}</div></div> },
          { key: 'v', label: 'Current', num: true, render: (r) => r.last_value == null ? '—' : `${r.last_value.toFixed(1)}×` },
          { key: 'c', label: 'Notifies', render: () => <div className="flex gap-1">{s.channels.map((c, i) => <span key={i} className="pill">{c.type}</span>)}</div> },
        ]} />
        {data.events.length > 0 && (
          <div className="border-t border-line">
            {data.events.slice(0, 8).map((e) => (
              <div key={e.id} className="flex gap-3 px-3.5 py-2 border-b border-[#1d1d26] last:border-0 text-[12px]">
                <span className="text-mute w-32 shrink-0"><Ago ts={e.ts} /></span>
                {e.state === 'firing' ? <StateTag kind="crit">firing</StateTag> : <StateTag kind="good">{e.state}</StateTag>}
                <span className="text-ink2 truncate">{e.message}</span>
              </div>
            ))}
          </div>
        )}
        <div className="px-3.5 py-2 border-t border-line text-[11.5px] text-mute">Delivery history is on <Link className="link" to={link('/alerts')}>Alerts</Link>.</div>
      </Card>
    </div>
  );
}

function Metric({ label, value, sub, color }: { label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) {
  return (
    <div className="rounded-lg border border-line px-3 py-2.5 flex flex-col gap-1">
      <div className="text-mute text-[11.5px]">{label}</div>
      <div className="text-[20px] font-semibold tabular-nums leading-none" style={color ? { color } : undefined}>{value}</div>
      {sub && <div className="text-mute text-[11px]">{sub}</div>}
    </div>
  );
}

function SloEditor({ slo, onClose, onSaved }: { slo: Partial<Slo>; onClose: () => void; onSaved: (id: number) => void }) {
  const win = useWin();
  const [s, setS] = useState<Partial<Slo>>({ ...slo, channels: slo.channels ?? [{ type: 'inapp' }] });
  const [err, setErr] = useState('');
  const ops = useApi<{ name: string; service: string }[]>(s.kind === 'llm' ? null : `/api/operations?range=${7 * 86400e3}&kind=${s.kind || 'http'}${s.service ? `&service=${encodeURIComponent(s.service)}` : ''}`, [s.kind, s.service]);
  // LLM SLOs: the routes and jobs that made LLM calls, and the models, from the last 7 days.
  const llmOps = useApi<{ rows: Array<{ key: string }> }>(s.kind === 'llm' ? `/api/llm/usage?range=${7 * 86400e3}&by=operation${s.service ? `&service=${encodeURIComponent(s.service)}` : ''}` : null, [s.kind, s.service]);
  const llmModels = useApi<{ rows: Array<{ key: string }> }>(s.kind === 'llm' ? `/api/llm/usage?range=${7 * 86400e3}&by=model` : null, [s.kind]);
  const showLlm = !!win.meta?.uses?.llm || s.kind === 'llm';
  const channel = (type: string) => s.channels?.find((c) => c.type === type);
  const setChannel = (type: string, patch: Partial<Channel> | null) => {
    const rest = (s.channels || []).filter((c) => c.type !== type);
    setS({ ...s, channels: patch ? [...rest, { type, ...patch }] : rest });
  };
  useEffect(() => setErr(''), [s]);
  const save = async () => {
    try {
      const body = { ...s, channels: [{ type: 'inapp' }, ...(s.channels || []).filter((c) => c.type !== 'inapp')] };
      const r = s.id ? await api<{ id: number }>(`/api/slos/${s.id}`, { method: 'PUT', json: body }) : await api<{ id: number }>('/api/slos', { method: 'POST', json: body });
      onSaved(r.id);
    } catch (e) { setErr((e as Error).message); }
  };
  const allowedBadPct = s.target ? 100 - s.target : null;
  return (
    <Modal open onClose={onClose} title={s.id ? 'Edit SLO' : 'New SLO'} wide>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><Input className="input" autoFocus placeholder="Checkout availability" value={s.name || ''} onChange={(e) => setS({ ...s, name: e.target.value })} /></Field>
        <Field label="Measures">
          <Seg value={s.kind || 'http'} onChange={(v) => setS({ ...s, kind: v as Slo['kind'], operation: null, model: null })} options={[{ id: 'http', label: 'HTTP requests' }, { id: 'job', label: 'Job runs' }, ...(showLlm ? [{ id: 'llm', label: 'LLM calls' }] : [])]} />
        </Field>
        <Field label="Application">
          <Select className="select" value={s.service || ''} onChange={(e) => setS({ ...s, service: e.target.value || null, operation: null })}>
            <option value="">All applications</option>{win.meta?.services.map((x) => <option key={x.id}>{x.id}</option>)}
          </Select>
        </Field>
        <Field label={s.kind === 'job' ? 'Job (optional)' : s.kind === 'llm' ? 'Route or job that makes the calls (optional)' : 'Route (optional)'} hint="leave empty to cover everything in the application">
          <Input className="input mono" list="slo-ops" placeholder={s.kind === 'job' ? 'send-email' : s.kind === 'llm' ? 'POST /assistant/chat' : 'POST /checkout'} value={s.operation || ''} onChange={(e) => setS({ ...s, operation: e.target.value || null })} />
          <datalist id="slo-ops">{(s.kind === 'llm' ? (llmOps.data?.rows ?? []).map((r) => r.key).filter((k) => !k.startsWith('(')) : [...new Set((ops.data || []).map((o) => o.name))]).map((n) => <option key={n} value={n} />)}</datalist>
        </Field>
        {s.kind === 'llm' && (
          <Field label="Model (optional)" hint="leave empty for every model">
            <Input className="input mono" list="slo-models" placeholder="claude-sonnet-5-5" value={s.model || ''} onChange={(e) => setS({ ...s, model: e.target.value || null })} />
            <datalist id="slo-models">{(llmModels.data?.rows ?? []).map((r) => <option key={r.key} value={r.key} />)}</datalist>
          </Field>
        )}
        <Field label="Target (% good)" hint={allowedBadPct != null ? `allows ${allowedBadPct.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}% bad events` : undefined}>
          <div className="flex gap-2 items-center">
            <Input className="input w-28" type="number" step="0.01" min="1" max="99.999" value={s.target ?? ''} onChange={(e) => setS({ ...s, target: e.target.value === '' ? undefined : Number(e.target.value) })} />
            {[99, 99.5, 99.9, 99.95].map((t) => <button key={t} type="button" className={`btn h-7 px-2 ${s.target === t ? 'btn-primary' : ''}`} onClick={() => setS({ ...s, target: t })}>{t}</button>)}
          </div>
        </Field>
        <Field label="Window">
          <Seg value={String(s.windowDays ?? 7)} onChange={(v) => setS({ ...s, windowDays: Number(v) })} options={['1', '7', '14', '28', '30'].map((d) => ({ id: d, label: `${d}d` }))} />
        </Field>
        <Field label={s.kind === 'llm' ? 'Wait threshold (optional)' : 'Latency threshold (optional)'} hint={s.kind === 'llm' ? 'if set, a call is also bad when the first token (streamed) or the whole answer takes longer' : 'if set, a successful event slower than this also counts as bad'}>
          <div className="flex items-center gap-2"><Input className="input w-32" type="number" min="1" placeholder="e.g. 800" value={s.latencyMs ?? ''} onChange={(e) => setS({ ...s, latencyMs: e.target.value === '' ? null : Number(e.target.value) })} /><span className="text-mute">ms</span></div>
        </Field>
        <Field label="Description (optional)"><Input className="input" value={s.description || ''} onChange={(e) => setS({ ...s, description: e.target.value || null })} /></Field>
      </div>
      <div className="mt-4 pt-4 border-t border-line grid grid-cols-2 gap-3">
        <div className="col-span-2 text-[12px] font-semibold">Burn-rate alerts notify</div>
        <Field label="Slack incoming webhook URL"><Input className="input" placeholder="https://hooks.slack.com/services/…" value={channel('slack')?.url || ''} onChange={(e) => setChannel('slack', e.target.value ? { url: e.target.value } : null)} /></Field>
        <Field label="Generic webhook URL"><Input className="input" placeholder="https://…" value={channel('webhook')?.url || ''} onChange={(e) => setChannel('webhook', e.target.value ? { url: e.target.value } : null)} /></Field>
        <div className="col-span-2"><EmailField value={channel('email')?.to || ''} onChange={(v) => setChannel('email', v.trim() ? { to: v } : null)} /></div>
      </div>
      {err && <div className="text-[#ff8a8a] mt-3">{err}</div>}
      <div className="flex justify-end gap-2 mt-4"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save SLO</button></div>
    </Modal>
  );
}
