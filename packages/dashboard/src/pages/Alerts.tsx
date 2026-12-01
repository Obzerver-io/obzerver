import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Bell, Plus, Pencil, Trash2, Send, Play } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { time, num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Modal, Field, Ago } from '../components/ui';

type Channel = { type: string; url?: string; to?: string };
type Rule = { id?: number; name: string; type: string; params: any; channels: Channel[]; enabled: boolean; create_issue: boolean; state?: string; last_value?: number; last_eval?: number; last_change?: number; builtin?: number };

const PARAMS: Record<string, { key: string; label: string; type?: 'number' | 'text' | 'select' | 'levels'; options?: string[]; hint?: string }[]> = {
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
  event_loop_delay: [{ key: 'threshold', label: 'p99 delay (ms)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  memory: [{ key: 'threshold', label: 'RSS (MB)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  cpu: [{ key: 'threshold', label: 'CPU (%)', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
  custom_metric: [{ key: 'metric', label: 'Metric name', type: 'text' }, { key: 'agg', label: 'Aggregation', type: 'select', options: ['sum', 'avg', 'max', 'min'] }, { key: 'op', label: 'Fire when', type: 'select', options: ['>', '<'] }, { key: 'threshold', label: 'Threshold', type: 'number' }, { key: 'windowMin', label: 'Window (minutes)', type: 'number' }],
};
const SCOPED = new Set(['error_rate', 'p95_latency', 'avg_latency', 'throughput', 'job_failure_rate', 'job_queue_wait', 'silence', 'job_silence']);

export default function Alerts() {
  const win = useWin();
  const link = useLinkQS();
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
          <button className="btn btn-primary" onClick={() => setEdit({ name: '', type: 'error_rate', params: { mode: 'threshold', threshold: 5, windowMin: 10, minRequests: 20 }, channels: [{ type: 'inapp' }], enabled: true, create_issue: false })}><Plus size={14} />New rule</button>
        </>} />
      <Card pad={false} title="Rules">
        <DataTable rows={rules.data.rules} rowKey={(r) => r.id!}
          cols={[
            { key: 's', label: 'State', render: (r) => !r.enabled ? <StateTag kind="neutral">disabled</StateTag> : r.state === 'firing' ? <StateTag kind="crit">firing</StateTag> : <StateTag kind="good">ok</StateTag> },
            { key: 'n', label: 'Rule', render: (r) => <div><div className="font-medium">{r.name}</div><div className="text-mute text-[11.5px]">{types[r.type]?.family} · {types[r.type]?.label}{r.params.mode === 'anomaly' ? ' · anomaly' : r.params.threshold != null && r.type !== 'silence' ? ` ${r.params.op || '>'} ${r.params.threshold}${unit(r.type)}` : ''}{r.params.windowMin ? ` over ${r.params.windowMin}m` : ''}{r.params.service ? ` · ${r.params.service}` : ''}{r.params.route ? ` ${r.params.route}` : ''}</div></div> },
            { key: 'v', label: 'Current', num: true, render: (r) => r.type === 'new_error_group' || r.type === 'secret_leak' ? <span className="text-mute">event</span> : r.last_value != null ? `${num(Math.round(r.last_value * 100) / 100)}${unit(r.type) ? ` ${unit(r.type)}` : ''}` : '—' },
            { key: 'c', label: 'Channels', render: (r) => <div className="flex gap-1">{r.channels.map((c: any, i: number) => <span key={i} className="pill">{c.type}</span>)}{r.create_issue && <span className="pill">issue</span>}</div> },
            { key: 'ch', label: 'Last change', num: true, render: (r) => <span className="text-mute"><Ago ts={r.last_change} /></span> },
            { key: 'a', label: '', render: (r) => (
              <div className="flex justify-end gap-1">
                <button className="btn btn-ghost h-7 px-2" title="Send test notification" onClick={async () => { const res = await api<any>(`/api/alerts/${r.id}/test`, { method: 'POST' }); alertResult(res.deliveries); }}><Send size={13} /></button>
                {r.type === 'slo_burn' ? (
                  <Link className="btn btn-ghost h-7 px-2 text-[11.5px]" to={link(`/slos?id=${r.params.sloId}`)} title="Managed by its SLO">Edit SLO</Link>
                ) : (<>
                  <button className="btn btn-ghost h-7 px-2" title="Edit" onClick={() => setEdit(r)}><Pencil size={13} /></button>
                  <button className="btn btn-ghost h-7 px-2" title="Delete" onClick={async () => { if (confirmDelete(r.name)) { await api(`/api/alerts/${r.id}`, { method: 'DELETE' }); reload(); } }}><Trash2 size={13} /></button>
                </>)}
              </div>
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

/** Recipients field that warns when SMTP is not configured yet. */
export function EmailField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { data } = useApi<{ email: { configured: boolean } }>('/api/settings');
  const link = useLinkQS();
  return (
    <Field label="Email to" hint={data && !data.email.configured
      ? <span>Email is not configured yet. <Link className="link" to={link('/integrations/email')}>Set up SMTP in Integrations</Link> first.</span>
      : 'Comma-separated addresses'}>
      <input className="input" placeholder="oncall@company.com, ops@company.com" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function alertResult(d: any[]) {
  const msg = d.length ? d.map((x) => `${x.type}: ${x.ok ? 'delivered' : `failed ${x.error || x.status || ''}`}`).join('\n') : 'No external channels configured (in-app only).';
  window.alert(msg);
}
function confirmDelete(name: string) { return window.confirm(`Delete rule "${name}"?`); }

function RuleEditor({ rule, types, onClose, onSaved }: { rule: Rule; types: Record<string, any>; onClose: () => void; onSaved: () => void }) {
  const win = useWin();
  const [r, setR] = useState<Rule>(JSON.parse(JSON.stringify(rule)));
  const [err, setErr] = useState('');
  const setP = (k: string, v: any) => setR({ ...r, params: { ...r.params, [k]: v } });
  const webhook = r.channels.find((c) => c.type === 'webhook')?.url || '';
  const slack = r.channels.find((c) => c.type === 'slack')?.url || '';
  const emailTo = r.channels.find((c) => c.type === 'email')?.to || '';
  const setEmail = (to: string) => {
    const rest = r.channels.filter((c) => c.type !== 'email');
    setR({ ...r, channels: to.trim() ? [...rest, { type: 'email', to }] : rest });
  };
  const setChannel = (type: string, url: string) => {
    const rest = r.channels.filter((c) => c.type !== type);
    setR({ ...r, channels: url ? [...rest, { type, url }] : rest });
  };
  const mute = r.params.mute || {};
  const save = async () => {
    try {
      const body = { ...r, channels: r.channels.some((c) => c.type === 'inapp') ? r.channels : [{ type: 'inapp' }, ...r.channels] };
      if (r.id) await api(`/api/alerts/${r.id}`, { method: 'PUT', json: body }); else await api('/api/alerts', { method: 'POST', json: body });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal open onClose={onClose} title={r.id ? 'Edit alert rule' : 'New alert rule'} wide>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><input className="input" value={r.name} placeholder={types[r.type]?.label} onChange={(e) => setR({ ...r, name: e.target.value })} /></Field>
        <Field label="Type">
          <select className="select" value={r.type} onChange={(e) => setR({ ...r, type: e.target.value, params: { windowMin: 10 } })}>
            {Object.entries(types).filter(([k]) => k !== 'slo_burn').map(([k, t]: any) => <option key={k} value={k}>{t.family} — {t.label}</option>)}
          </select>
        </Field>
        {SCOPED.has(r.type) && (<>
          <Field label="Application (optional)">
            <select className="select" value={r.params.service || ''} onChange={(e) => setP('service', e.target.value || undefined)}>
              <option value="">All applications</option>{win.meta?.services.map((s) => <option key={s.id}>{s.id}</option>)}
            </select>
          </Field>
          <Field label="Route / job (optional)" hint='e.g. "POST /checkout"'><input className="input" value={r.params.route || ''} onChange={(e) => setP('route', e.target.value || undefined)} /></Field>
        </>)}
        {(PARAMS[r.type] || []).map((p) => (
          <Field key={p.key} label={p.label} hint={p.hint}>
            {p.type === 'select' ? (
              <select className="select" value={r.params[p.key] ?? p.options![0]} onChange={(e) => setP(p.key, e.target.value)}>{p.options!.map((o) => <option key={o}>{o}</option>)}</select>
            ) : p.type === 'levels' ? (
              <div className="flex gap-2 h-[30px] items-center">{['error', 'warn', 'info', 'debug'].map((lv) => (
                <label key={lv} className="flex items-center gap-1"><input type="checkbox" checked={(r.params.levels || []).includes(lv)} onChange={(e) => setP('levels', e.target.checked ? [...(r.params.levels || []), lv] : (r.params.levels || []).filter((x: string) => x !== lv))} />{lv}</label>
              ))}</div>
            ) : (
              <input className="input" type={p.type === 'number' ? 'number' : 'text'} value={r.params[p.key] ?? ''} onChange={(e) => setP(p.key, p.type === 'number' ? (e.target.value === '' ? undefined : Number(e.target.value)) : e.target.value)} />
            )}
          </Field>
        ))}
      </div>
      <div className="mt-4 pt-4 border-t border-line grid grid-cols-2 gap-3">
        <div className="col-span-2 text-[12px] font-semibold">Notify</div>
        <Field label="Slack incoming webhook URL"><input className="input" placeholder="https://hooks.slack.com/services/…" value={slack} onChange={(e) => setChannel('slack', e.target.value)} /></Field>
        <Field label="Generic webhook URL" hint="POSTs JSON { rule, state, value, message, link }"><input className="input" placeholder="https://…" value={webhook} onChange={(e) => setChannel('webhook', e.target.value)} /></Field>
        <div className="col-span-2"><EmailField value={emailTo} onChange={(v) => setEmail(v)} /></div>
        <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={r.create_issue} onChange={(e) => setR({ ...r, create_issue: e.target.checked })} />Open an issue when it fires</label>
        <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={r.enabled} onChange={(e) => setR({ ...r, enabled: e.target.checked })} />Enabled</label>
        <div className="col-span-2 flex items-center gap-2 text-[12.5px] flex-wrap">
          <span className="text-ink2">Mute daily (UTC) from</span>
          <input className="input w-16" type="number" min={0} max={23} value={mute.from ?? ''} onChange={(e) => setP('mute', { ...mute, from: e.target.value === '' ? undefined : Number(e.target.value) })} />
          <span className="text-ink2">to</span>
          <input className="input w-16" type="number" min={0} max={24} value={mute.to ?? ''} onChange={(e) => setP('mute', { ...mute, to: e.target.value === '' ? undefined : Number(e.target.value) })} />
          <span className="text-mute">hours (leave empty for no mute)</span>
        </div>
      </div>
      {err && <div className="text-[#ff8a8a] mt-3">{err}</div>}
      <div className="flex justify-end gap-2 mt-4"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save rule</button></div>
    </Modal>
  );
}
