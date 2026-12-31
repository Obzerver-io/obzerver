import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Bell, Plus, Trash2, Send, Play, ChevronDown, X } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { time, num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Modal, Field, Ago } from '../components/ui';
import { Input, Select } from '../components/form';
import { confirm, toast } from '../components/feedback';

type Channel = { type: string; url?: string; to?: string };
type Rule = { id?: number; name: string; type: string; params: any; channels: Channel[]; enabled: boolean; create_issue: boolean; state?: string; last_value?: number; last_eval?: number; last_change?: number; builtin?: number };

const PARAMS: Record<string, { key: string; label: string; type?: 'number' | 'text' | 'select' | 'levels' | 'signals' | 'grouped' | 'kinds'; options?: string[]; hint?: string }[]> = {
  error_rate: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'Threshold (%) / anomaly floor', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum requests', type: 'number' }],
  p95_latency: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'Threshold (ms)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum requests', type: 'number' }],
  avg_latency: [{ key: 'threshold', label: 'Threshold (ms)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum requests', type: 'number' }],
  throughput: [{ key: 'op', label: 'Fire when', type: 'select', options: ['<', '>'] }, { key: 'threshold', label: 'Requests per minute', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  job_failure_rate: [{ key: 'threshold', label: 'Threshold (%)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum runs', type: 'number' }],
  job_queue_wait: [{ key: 'threshold', label: 'p95 queue wait (ms)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  silence: [{ key: 'windowMin', label: 'Silence tolerance (minutes)', type: 'number', hint: 'Never fires for a scope that has never reported.' }],
  job_silence: [{ key: 'windowMin', label: 'Silence tolerance (minutes)', type: 'number' }],
  log_pattern: [{ key: 'pattern', label: 'Message contains', type: 'text' }, { key: 'levels', label: 'Levels', type: 'levels' }, { key: 'logger', label: 'Logger / context', type: 'text' }, { key: 'threshold', label: 'Fire above N lines', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  new_error_group: [],
  secret_leak: [],
  vulnerability: [],
  attack: [{ key: 'attacks', label: 'Tell me about', type: 'select', options: ['serious', 'every'], hint: 'Serious: sign-in attacks, and anything that got somewhere. Every: scanners and stray input too; a public server sees them all day.' }],
  anomaly: [{ key: 'signals', label: 'Signals', type: 'signals', hint: 'None ticked: every kind of anomaly' }, { key: 'grouped', label: 'Anomalies that happen together', type: 'grouped' }],
  forecast: [{ key: 'kinds', label: 'Forecasts', type: 'kinds', hint: 'None ticked: every kind' }, { key: 'horizonHours', label: 'Tell me when it is due within (hours)', type: 'number', hint: 'Only likely forecasts are sent (70% sure or more); less certain or further off, they are only shown. Default 24.' }],
  rate_limited: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'Threshold (% of requests) / anomaly floor', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum requests', type: 'number' }],
  rate_limited_users: [{ key: 'threshold', label: 'Fire above N users limited', type: 'number', hint: 'Many users limited at once: the limit may be too tight for normal use.' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  event_loop_delay: [{ key: 'threshold', label: 'p99 delay (ms)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  memory: [{ key: 'threshold', label: 'RSS (MB)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  cpu: [{ key: 'threshold', label: 'CPU (%)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  // 0.23.3: LLM calls.
  llm_cost: [{ key: 'mode', label: 'Mode', type: 'select', options: ['anomaly', 'threshold'], hint: 'Anomaly: a spike against the 12 windows before. Threshold: a fixed amount.' }, { key: 'threshold', label: 'Amount in USD (threshold) / smallest spike worth a page (anomaly)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number', hint: 'The cost is summed over this window.' }],
  llm_error_rate: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'Threshold (% of calls) / anomaly floor', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum calls', type: 'number' }],
  llm_rate_limited: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'Threshold (% of calls) / anomaly floor', type: 'number', hint: 'The provider turning calls away: your rate or token limit is too low for your traffic.' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum calls', type: 'number' }],
  llm_ttft: [{ key: 'mode', label: 'Mode', type: 'select', options: ['threshold', 'anomaly'] }, { key: 'threshold', label: 'p95 time to first token (ms)', type: 'number', hint: 'Streamed calls only: how long a user stares at an empty answer.' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }, { key: 'minRequests', label: 'Minimum calls', type: 'number' }],
  custom_metric: [{ key: 'metric', label: 'Metric name', type: 'text' }, { key: 'agg', label: 'Aggregation', type: 'select', options: ['sum', 'avg', 'max', 'min'] }, { key: 'op', label: 'Fire when', type: 'select', options: ['>', '<'] }, { key: 'threshold', label: 'Threshold', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
};
const FORECAST_KINDS: [string, string][] = [['memory', 'Out of memory'], ['pool', 'Connection pool saturation'], ['slo', 'SLO budget runs out'], ['capacity', 'CPU capacity'], ['backlog', 'Job backlog'], ['llm_budget', 'LLM budget'], ['threadpool', '.NET thread pool'], ['errors', 'Growing error'], ['disk', "Obzerver's disk"]];
const ANOMALY_SIGNALS: [string, string][] = [['latency', 'Slower'], ['errors', 'More failures'], ['traffic', 'Traffic'], ['rate_limited', '429s'], ['query_latency', 'Query regressions'], ['pool_wait', 'Connection waits'], ['cpu', 'CPU'], ['event_loop', 'Event loop'], ['memory', 'Memory']];
const LLM_TYPES = new Set(['llm_cost', 'llm_error_rate', 'llm_rate_limited', 'llm_ttft']);
const SCOPED = new Set(['attack', 'vulnerability', 'forecast', 'llm_cost', 'llm_error_rate', 'llm_rate_limited', 'llm_ttft', 'rate_limited', 'rate_limited_users', 'anomaly', 'error_rate', 'p95_latency', 'avg_latency', 'throughput', 'job_failure_rate', 'job_queue_wait', 'silence', 'job_silence']);

export default function Alerts() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const rules = useApi<{ types: Record<string, any>; rules: Rule[] }>('/api/alerts', [win.tick]);
  const events = useApi<any[]>(`/api/alerts/events${sp.get('rule') ? `?rule=${sp.get('rule')}` : ''}`, [win.tick]);
  const [edit, setEdit] = useState<Rule | null>(null);
  useEffect(() => { api('/api/alerts/events/read', { method: 'POST' }).then(() => win.refresh()).catch(() => {}); }, []); // eslint-disable-line
  if (rules.error) return <ErrorBox error={rules.error} />;
  if (!rules.data) return <Spinner />;
  const types = rules.data.types;
  const unit = (t: string) => types[t]?.unit || '';
  const reload = () => { rules.reload(); events.reload(); };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Bell size={18} className="text-brand" />} title="Alerts" sub="Thresholds or anomaly detection against the metric's recent baseline. Evaluated every 30 seconds."
        right={<>
          <button className="btn" onClick={async () => { await api('/api/alerts/evaluate', { method: 'POST' }); reload(); }}><Play size={13} />Evaluate now</button>
          <Can perm="alerts.manage"><button className="btn btn-primary" onClick={() => setEdit({ name: '', type: 'error_rate', params: { mode: 'threshold', threshold: 5, windowMin: 10, minRequests: 20 }, channels: [{ type: 'inapp' }], enabled: true, create_issue: false })}><Plus size={14} />New rule</button></Can>
        </>} />
      <Card pad={false} title="Rules">
        <DataTable rows={rules.data.rules} rowKey={(r) => r.id!}
          cols={[
            { key: 's', label: 'State', render: (r) => !r.enabled ? <StateTag kind="neutral">disabled</StateTag> : r.state === 'firing' ? <StateTag kind="crit">firing</StateTag> : <StateTag kind="good">ok</StateTag> },
            { key: 'n', label: 'Rule', render: (r) => <div className="group cursor-pointer" role="button" tabIndex={0} title={r.type === 'slo_burn' ? 'Managed by its SLO' : 'Edit rule'}
                onClick={() => (r.type === 'slo_burn' ? nav(link(`/slos?id=${r.params.sloId}`)) : setEdit(r))}
                onKeyDown={(e) => { if (e.key === 'Enter') (r.type === 'slo_burn' ? nav(link(`/slos?id=${r.params.sloId}`)) : setEdit(r)); }}>
                <div className="font-medium group-hover:underline underline-offset-4 decoration-[#6a6a80]">{r.name}</div><div className="text-mute text-[11.5px] group-hover:underline underline-offset-4 decoration-[#4a4a5c]">{types[r.type]?.family} · {types[r.type]?.label}{r.params.mode === 'anomaly' ? ' · anomaly' : r.params.threshold != null && r.type !== 'silence' ? ` ${r.params.op || '>'} ${r.params.threshold}${unit(r.type)}` : ''}{r.params.windowMin ? ` over ${r.params.windowMin}m` : ''}{r.params.service ? ` · ${r.params.service}` : ''}{r.params.route ? ` ${r.params.route}` : ''}</div></div> },
            { key: 'v', label: 'Current', num: true, render: (r) => r.type === 'new_error_group' || r.type === 'secret_leak' || r.type === 'attack' || r.type === 'vulnerability' ? <span className="text-mute">event</span> : r.last_value != null ? `${num(Math.round(r.last_value * 100) / 100)}${unit(r.type) ? ` ${unit(r.type)}` : ''}` : '—' },
            { key: 'c', label: 'Channels', render: (r) => <div className="flex gap-1">{r.channels.map((c: any, i: number) => <span key={i} className="pill">{c.type}</span>)}{r.create_issue && <span className="pill">issue</span>}</div> },
            { key: 'ch', label: 'Last change', num: true, render: (r) => <span className="text-mute"><Ago ts={r.last_change} /></span> },
            { key: 'a', label: '', render: (r) => (
              <Can perm="alerts.manage"><div className="flex justify-end gap-1">
                <button className="btn btn-ghost h-7 px-2" title="Send test notification" onClick={async () => { const res = await api<any>(`/api/alerts/${r.id}/test`, { method: 'POST' }); alertResult(res.deliveries); }}><Send size={13} /></button>
                {r.type !== 'slo_burn' && (
                  <button className="btn btn-ghost h-7 px-2" title="Delete" onClick={async () => { if (await confirmDelete(r.name)) { await api(`/api/alerts/${r.id}`, { method: 'DELETE' }); reload(); } }}><Trash2 size={13} /></button>
                )}
              </div></Can>
            ) },
          ]} />
      </Card>
      <Card pad={false} title="History" sub="state transitions with per-channel delivery">
        {!events.data ? <Spinner /> : (
          <DataTable rows={events.data} empty={<Empty title="No alert events yet" />} maxHeight={480}
            cols={[
              { key: 't', label: 'Time', render: (e: any) => <span className="tabular-nums">{time(e.ts, true)}</span> },
              { key: 's', label: 'State', render: (e: any) => e.state === 'firing' ? <StateTag kind="crit">firing</StateTag> : e.state === 'resolved' ? <StateTag kind="good">resolved</StateTag> : <StateTag kind="neutral">{e.state}</StateTag> },
              { key: 'r', label: 'Rule', render: (e: any) => <span className="font-medium">{e.rule}</span> },
              { key: 'm', label: 'Message', render: (e: any) => <span className="text-ink2">{e.message}</span> },
              { key: 'd', label: 'Delivery', render: (e: any) => <div className="flex gap-1">{e.deliveries.map((d: any, i: number) => <span key={i} className="pill" style={{ color: d.ok ? '#5fd38a' : '#ff8a8a' }} title={d.error || String(d.status || '')}>{d.type} {d.ok ? '✓' : '✕'}</span>)}</div> },
            ]} />
        )}
      </Card>
      {edit && <RuleEditor rule={edit} types={types} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }} />}
    </div>
  );
}

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** Addresses as chips: typed text becomes a chip on Enter, comma, space or blur; Backspace on an empty input removes the last one. */
export function EmailChips({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const list = value.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
  const [text, setText] = useState('');
  const commit = (raw: string) => {
    const add = raw.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean).filter((x) => !list.includes(x));
    if (add.length) onChange([...list, ...add].join(', '));
    setText('');
  };
  const remove = (x: string) => onChange(list.filter((y) => y !== x).join(', '));
  return (
    <div className="input !h-auto min-h-[34px] flex flex-wrap items-center gap-1.5 py-1 cursor-text" onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement)?.focus()}>
      {list.map((x) => {
        const ok = EMAIL.test(x);
        return (
          <span key={x} className={`inline-flex items-center gap-1 rounded-md border pl-2 pr-1 py-[1px] text-[12px] ${ok ? 'border-line2 bg-[#1f1f2a] text-ink' : 'border-[#ff8a8a66] bg-[#ff8a8a14] text-[#ff9b9b]'}`} title={ok ? x : 'Not an email address'}>
            {x}
            <button type="button" className="rounded hover:bg-[#ffffff14] p-0.5 text-mute hover:text-ink" aria-label={`Remove ${x}`} onClick={(e) => { e.stopPropagation(); remove(x); }}><X size={11} /></button>
          </span>
        );
      })}
      <Input className="flex-1 min-w-[140px] bg-transparent outline-none text-[13px] py-0.5" value={text} placeholder={list.length ? '' : placeholder}
        onChange={(e) => { const v = e.target.value; if (/[,;\s]$/.test(v)) commit(v); else setText(v); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(text); }
          else if (e.key === 'Backspace' && !text && list.length) remove(list[list.length - 1]);
        }}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\s]/.test(t)) { e.preventDefault(); commit(text + t); } }}
        onBlur={() => commit(text)} />
    </div>
  );
}

/** Recipients field that warns when SMTP is not configured yet. */
export function EmailField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data } = useApi<{ email: { configured: boolean } }>('/api/settings');
  const link = useLinkQS();
  return (
    <Field label="Email to" hint={data && !data.email.configured
      ? <span>Email is not configured yet. <Link className="link" to={link('/integrations/email')}>Set up SMTP in Integrations</Link> first.</span>
      : 'Press Enter or comma after each address'}>
      <EmailChips value={value} onChange={onChange} placeholder="oncall@company.com" />
    </Field>
  );
}

function alertResult(d: any[]) {
  const msg = d.length ? d.map((x) => `${x.type}: ${x.ok ? 'delivered' : `failed ${x.error || x.status || ''}`}`).join('\n') : 'No external channels configured (in-app only).';
  if (!d.length) return toast.info(msg);
  const failed = d.filter((x) => !x.ok).length;
  (failed ? toast.error : toast.success)(failed ? 'Test notification failed' : 'Test notification sent', { description: <span className="whitespace-pre-line">{msg}</span> });
}
function confirmDelete(name: string) { return confirm(`Delete rule "${name}"?`); }

type Step = 'definition' | 'condition' | 'notify' | 'silence';

/** One step of the rule editor: a numbered dot on the timeline, its title, a summary on the right, and its fields when open. */
function StepItem({ n, title, summary, open, last, onOpen, children }: { n: number; title: string; summary: React.ReactNode; open: boolean; last?: boolean; onOpen: () => void; children: React.ReactNode }) {
  return (
    <div className="relative pl-10">
      {!last && <span className="absolute left-[13px] top-8 bottom-0 w-px bg-line" aria-hidden />}
      <span className={`absolute left-0 top-2.5 w-[27px] h-[27px] rounded-full grid place-items-center text-[12px] font-semibold border transition-colors ${open ? 'bg-brand border-brand text-white' : 'bg-[#16161e] border-line2 text-ink2'}`}>{n}</span>
      <div className={`rounded-lg transition-colors ${open ? 'bg-[#1a1a24] border border-[#2a2a37]' : 'border border-transparent'}`}>
      <button type="button" aria-expanded={open} onClick={onOpen}
        className={`w-full flex items-center gap-3 text-left rounded-lg px-3 py-2.5 transition-colors ${open ? '' : 'hover:bg-[#17171f] cursor-pointer'}`}>
        <span className="text-[13.5px] font-semibold text-ink shrink-0">{title}</span>
        <span className="flex-1 min-w-0 text-right text-[12px] text-mute truncate">{summary}</span>
        <ChevronDown size={15} className={`shrink-0 text-mute transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="px-3 pt-1 pb-4 grid grid-cols-2 gap-3">{children}</div>}
      </div>
      <div className="h-2" />
    </div>
  );
}

const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

function RuleEditor({ rule, types, onClose, onSaved }: { rule: Rule; types: Record<string, any>; onClose: () => void; onSaved: () => void }) {
  const win = useWin();
  const [r, setR] = useState<Rule>(JSON.parse(JSON.stringify(rule)));
  const [err, setErr] = useState('');
  const [step, setStep] = useState<Step>('definition');
  const setP = (k: string, v: any) => setR({ ...r, params: { ...r.params, [k]: v } });
  const webhook = r.channels.find((c) => c.type === 'webhook')?.url || '';
  const slack = r.channels.find((c) => c.type === 'slack')?.url || '';
  const emailTo = r.channels.find((c) => c.type === 'email')?.to || '';
  const emails = emailTo.split(/[,;\s]+/).filter(Boolean).filter((x) => EMAIL.test(x));
  const badEmails = emailTo.split(/[,;\s]+/).filter(Boolean).filter((x) => !EMAIL.test(x));
  const setEmail = (to: string) => {
    const rest = r.channels.filter((c) => c.type !== 'email');
    setR({ ...r, channels: to.trim() ? [...rest, { type: 'email', to }] : rest });
  };
  const setChannel = (type: string, url: string) => {
    const rest = r.channels.filter((c) => c.type !== type);
    setR({ ...r, channels: url ? [...rest, { type, url }] : rest });
  };
  const mute = r.params.mute || {};
  const t = types[r.type] || {};
  const unit = t.unit || '';
  const params = PARAMS[r.type] || [];
  // Summaries for the step headers.
  const defSummary = [t.label, r.params.service, r.params.route, r.params.model].filter(Boolean).join(' · ');
  const condSummary = r.type === 'forecast' ? `When a likely forecast is due within ${r.params.horizonHours || 24} h${r.params.kinds?.length ? `: ${r.params.kinds.map((x: string) => FORECAST_KINDS.find((a) => a[0] === x)?.[1] ?? x).join(', ')}` : ''}, and again when it ends`
    : r.type === 'anomaly' ? (r.params.signals?.length ? `When an anomaly opens: ${r.params.signals.map((x: string) => ANOMALY_SIGNALS.find((a) => a[0] === x)?.[1] ?? x).join(', ')}` : 'When any anomaly opens, and again when it is over')
    : !params.length ? 'Fires on every occurrence'
    : r.params.mode === 'anomaly' ? `Unusual vs. its baseline${r.params.windowMin ? ` over ${r.params.windowMin}m` : ''}`
    : [r.params.threshold != null && r.type !== 'silence' && r.type !== 'job_silence' ? `${r.params.op || '>'} ${r.params.threshold}${unit}` : null,
       r.type === 'silence' || r.type === 'job_silence' ? `No data for ${r.params.windowMin ?? '—'}m` : r.params.windowMin ? `over ${r.params.windowMin}m` : null,
       r.params.minRequests ? `at least ${r.params.minRequests} ${r.type.startsWith('job') ? 'runs' : r.type.startsWith('llm') ? 'calls' : 'requests'}` : null,
       r.params.pattern ? `"${r.params.pattern}"` : null, r.params.metric || null].filter(Boolean).join(' · ');
  const notifySummary = ['In-app', slack && 'Slack', webhook && 'Webhook', emails.length && `${emails.length} email${emails.length === 1 ? '' : 's'}`, r.create_issue && 'opens an issue'].filter(Boolean).join(' · ');
  const silenceSummary = mute.from != null && mute.to != null ? `Muted daily ${hourLabel(mute.from)}–${hourLabel(mute.to)} UTC` : 'Always notifies';
  // LLM rules are offered once the project makes LLM calls (or already has such a rule).
  const families = Object.entries(types).filter(([k]) => k !== 'slo_burn' && (!LLM_TYPES.has(k) || win.meta?.uses?.llm || LLM_TYPES.has(r.type))).reduce((m, [k, v]: any) => { (m[v.family] ||= []).push([k, v]); return m; }, {} as Record<string, [string, any][]>);
  const save = async () => {
    if (badEmails.length) { setStep('notify'); setErr(`Fix or remove ${badEmails.length === 1 ? 'this address' : 'these addresses'}: ${badEmails.join(', ')}`); return; }
    try {
      const body = { ...r, channels: r.channels.some((c) => c.type === 'inapp') ? r.channels : [{ type: 'inapp' }, ...r.channels] };
      if (r.id) await api(`/api/alerts/${r.id}`, { method: 'PUT', json: body }); else await api('/api/alerts', { method: 'POST', json: body });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal open onClose={onClose} title={r.id ? 'Edit alert rule' : 'New alert rule'} wide>
      <div className="flex flex-col">
        <StepItem n={1} title="Definition" summary={defSummary} open={step === 'definition'} onOpen={() => setStep('definition')}>
          <Field label="Name"><Input className="input" value={r.name} placeholder={t.label} onChange={(e) => setR({ ...r, name: e.target.value })} /></Field>
          <Field label="What to watch">
            <Select className="select" value={r.type} onChange={(e) => setR({ ...r, type: e.target.value, params: e.target.value === 'llm_cost' ? { mode: 'anomaly', threshold: 1, windowMin: 60 } : LLM_TYPES.has(e.target.value) ? { mode: 'threshold', windowMin: 10, minRequests: 20 } : { windowMin: 10 } })}>
              {Object.entries(families).map(([fam, list]) => <optgroup key={fam} label={fam}>{list.map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</optgroup>)}
            </Select>
          </Field>
          {SCOPED.has(r.type) && (<>
            <Field label="Application" hint="Leave on All to watch every application">
              <Select className="select" value={r.params.service || ''} onChange={(e) => setP('service', e.target.value || undefined)}>
                <option value="">All applications</option>{win.meta?.services.map((s) => <option key={s.id}>{s.id}</option>)}
              </Select>
            </Field>
            {r.type !== 'anomaly' && r.type !== 'forecast' && <Field label={LLM_TYPES.has(r.type) ? 'Route or job that makes the calls' : 'Route or job'} hint='Optional, e.g. "POST /checkout"'><Input className="input" value={r.params.route || ''} placeholder="All routes" onChange={(e) => setP('route', e.target.value || undefined)} /></Field>}
            {LLM_TYPES.has(r.type) && <Field label="Model" hint='Optional, e.g. "claude-sonnet-5-5"'><Input className="input mono" value={r.params.model || ''} placeholder="All models" onChange={(e) => setP('model', e.target.value || undefined)} /></Field>}
          </>)}
        </StepItem>
        <StepItem n={2} title="Condition" summary={condSummary} open={step === 'condition'} onOpen={() => setStep('condition')}>
          {!params.length && <div className="col-span-2 text-[12.5px] text-ink2">This rule has nothing to set: it fires each time it happens.</div>}
          {params.map((p) => (
            <Field key={p.key} label={p.label} hint={p.hint}>
              {p.type === 'select' ? (
                <Select className="select" value={r.params[p.key] ?? p.options![0]} onChange={(e) => setP(p.key, e.target.value)}>{p.options!.map((o) => <option key={o}>{o}</option>)}</Select>
              ) : p.type === 'grouped' ? (
                <label className="flex items-center gap-2 min-h-[34px] text-[12.5px]"><input type="checkbox" checked={r.params.grouped !== false} onChange={(e) => setP('grouped', e.target.checked ? undefined : false)} />One notification per group, and one when all of it is over</label>
              ) : p.type === 'kinds' ? (
                <div className="flex flex-wrap gap-x-3 gap-y-1 min-h-[34px] items-center">{FORECAST_KINDS.map(([id, label]) => (
                  <label key={id} className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" checked={(r.params.kinds || []).includes(id)} onChange={(e) => setP('kinds', e.target.checked ? [...(r.params.kinds || []), id] : (r.params.kinds || []).filter((x: string) => x !== id))} />{label}</label>
                ))}</div>
              ) : p.type === 'signals' ? (
                <div className="flex flex-wrap gap-x-3 gap-y-1 min-h-[34px] items-center">{ANOMALY_SIGNALS.map(([id, label]) => (
                  <label key={id} className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" checked={(r.params.signals || []).includes(id)} onChange={(e) => setP('signals', e.target.checked ? [...(r.params.signals || []), id] : (r.params.signals || []).filter((x: string) => x !== id))} />{label}</label>
                ))}</div>
              ) : p.type === 'levels' ? (
                <div className="flex gap-3 h-[34px] items-center">{['error', 'warn', 'info', 'debug'].map((lv) => (
                  <label key={lv} className="flex items-center gap-1.5 text-[12.5px]"><input type="checkbox" checked={(r.params.levels || []).includes(lv)} onChange={(e) => setP('levels', e.target.checked ? [...(r.params.levels || []), lv] : (r.params.levels || []).filter((x: string) => x !== lv))} />{lv}</label>
                ))}</div>
              ) : (
                <Input className="input" type={p.type === 'number' ? 'number' : 'text'} value={r.params[p.key] ?? ''} onChange={(e) => setP(p.key, p.type === 'number' ? (e.target.value === '' ? undefined : Number(e.target.value)) : e.target.value)} />
              )}
            </Field>
          ))}
        </StepItem>
        <StepItem n={3} title="Notify" summary={notifySummary} open={step === 'notify'} onOpen={() => setStep('notify')}>
          <div className="col-span-2 text-[12px] text-mute -mb-1">Always shown in-app. Add any of these:</div>
          <Field label="Slack incoming webhook URL"><Input className="input" placeholder="https://hooks.slack.com/services/…" value={slack} onChange={(e) => setChannel('slack', e.target.value)} /></Field>
          <Field label="Webhook URL" hint="POSTs JSON { rule, state, value, message, link }"><Input className="input" placeholder="https://…" value={webhook} onChange={(e) => setChannel('webhook', e.target.value)} /></Field>
          <div className="col-span-2"><EmailField value={emailTo} onChange={(v) => setEmail(v)} /></div>
          <label className="col-span-2 flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={r.create_issue} onChange={(e) => setR({ ...r, create_issue: e.target.checked })} />Open an issue when it fires</label>
        </StepItem>
        <StepItem n={4} title="Silence window" summary={silenceSummary} open={step === 'silence'} last onOpen={() => setStep('silence')}>
          <div className="col-span-2 flex items-center gap-2 text-[12.5px] flex-wrap">
            <span className="text-ink2">Don't notify daily from</span>
            <Input className="input w-20" type="number" min={0} max={23} placeholder="22" value={mute.from ?? ''} onChange={(e) => setP('mute', { ...mute, from: e.target.value === '' ? undefined : Number(e.target.value) })} />
            <span className="text-ink2">to</span>
            <Input className="input w-20" type="number" min={0} max={24} placeholder="7" value={mute.to ?? ''} onChange={(e) => setP('mute', { ...mute, to: e.target.value === '' ? undefined : Number(e.target.value) })} />
            <span className="text-mute">o'clock, UTC</span>
          </div>
          <div className="col-span-2 text-mute text-[11.5px]">The rule still evaluates and shows in-app; only the notifications wait. Leave empty to always notify.</div>
        </StepItem>
      </div>
      {err && <div className="text-[#ff8a8a] mt-3">{err}</div>}
      <div className="flex items-center justify-between gap-2 mt-4 pt-4 border-t border-line">
        <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={r.enabled} onChange={(e) => setR({ ...r, enabled: e.target.checked })} />Enabled</label>
        <div className="flex gap-2"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save rule</button></div>
      </div>
    </Modal>
  );
}
