import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Radio, Plus, Pencil, Trash2, ExternalLink, Megaphone, X, Sparkles } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { Can } from '../lib/auth';
import { useWin } from '../lib/ctx';
import { time, ms, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, StateTag, Modal, Field, CopyButton, Seg, Ago } from '../components/ui';
import { Input, Select, Textarea } from '../components/form';
import { confirm } from '../components/feedback';

type CStatus = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'no_data';
type IStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
type Impact = 'minor' | 'major' | 'critical';
interface Component { id: string; name: string; service: string; operation: string | null; latencyMs: number | null }
interface Page { id: number; slug: string; title: string; description: string | null; components: Component[]; autoIncidents: boolean; published: boolean }
interface Health { status: CStatus; requests: number; errorRate: number | null; p95: number | null }
interface Day { day: number; status: CStatus; requests: number; errorRate: number | null }
interface Incident { id: number; title: string; status: IStatus; impact: Impact; components: string[]; auto: boolean; created: number; resolvedAt: number | null; updates: { ts: number; status: IStatus; text: string }[] }
interface PageSummary extends Omit<Page, 'components'> { overall: CStatus; activeIncidents: number; components: (Component & { status: CStatus })[] }
interface PageDetail { page: Page; overall: CStatus; components: (Component & { status: CStatus; live: Health; uptime: number | null; days: Day[] })[]; incidents: Incident[]; publicUrl: string }

export const C_STATUS: Record<CStatus, { label: string; color: string; kind: 'good' | 'warn' | 'serious' | 'crit' | 'neutral' }> = {
  operational: { label: 'Operational', color: '#0ca30c', kind: 'good' },
  degraded: { label: 'Degraded', color: '#e6a100', kind: 'warn' },
  partial_outage: { label: 'Partial outage', color: '#ec835a', kind: 'serious' },
  major_outage: { label: 'Major outage', color: '#d03b3b', kind: 'crit' },
  no_data: { label: 'No data', color: '#3a3a48', kind: 'neutral' },
};
const I_STATUS: IStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1).replace('_', ' ');

// 0.32.15: components suggested from the applications and routes Obzerver sees, so a new page doesn't start empty.
interface OpRow { service: string; name: string; route: string | null; calls: number; p95: number | null }
export interface Suggestion { key: string; name: string; service: string; operation: string | null; latencyMs: number | null; calls: number; whole: boolean }

const ACRONYMS: Record<string, string> = { api: 'API', ui: 'UI', db: 'DB', rpc: 'RPC', graphql: 'GraphQL', grpc: 'gRPC', ai: 'AI', id: 'ID', sso: 'SSO', cms: 'CMS', bff: 'BFF', ws: 'WebSocket', svc: 'Service', srv: 'Server' };
const word = (w: string) => ACRONYMS[w.toLowerCase()] ?? (w[0]?.toUpperCase() ?? '') + w.slice(1);
/** places-api → Places API, shop_worker → Shop Worker. */
export const serviceTitle = (id: string) => id.replace(/^@[^/]+\//, '').split(/[-_.\s/]+/).filter(Boolean).map(word).join(' ') || id;
/** GET /api/checkout/[id] → Checkout; /search → Search; the route itself when nothing reads as a name. */
export function routeTitle(name: string): string {
  const path = name.replace(/^[A-Z]+\s+/, '');
  const parts = path.split('/').filter((x) => x && !/^[[:]|^\*|^v\d+$|^api$/i.test(x) && !/[[\]{}:]/.test(x));
  const last = parts[parts.length - 1];
  return last ? last.split(/[-_.]+/).filter(Boolean).map(word).join(' ') : name;
}
/** Twice the usual p95, rounded up: to 50 ms below 1 s, to 250 ms above. */
export const latencyLimit = (p95: number | null) => (p95 == null || !(p95 > 0) ? null : p95 * 2 < 1000 ? Math.ceil((p95 * 2) / 50) * 50 : Math.ceil((p95 * 2) / 250) * 250);
const keyOf = (service: string, operation: string | null) => `${service}\u0000${operation ?? ''}`;

/**
 * One component per application that served requests (the whole application, its limit from the routes carrying at
 * least 5% of its calls), then each application's three busiest routes as their own components.
 */
export function suggestComponents(ops: OpRow[], services: string[]): Suggestion[] {
  const by = new Map<string, OpRow[]>();
  for (const o of ops) if (o.calls > 0) by.set(o.service, [...(by.get(o.service) ?? []), o]);
  const out: Suggestion[] = [];
  const ids = [...new Set([...by.keys(), ...services])];
  ids.sort((a, b) => (by.get(b) ?? []).reduce((n, o) => n + o.calls, 0) - (by.get(a) ?? []).reduce((n, o) => n + o.calls, 0));
  for (const service of ids) {
    const rows = (by.get(service) ?? []).sort((a, b) => b.calls - a.calls);
    const total = rows.reduce((n, o) => n + o.calls, 0);
    const usual = rows.filter((o) => o.calls >= total * 0.05 && o.p95 != null).reduce<number | null>((m, o) => Math.max(m ?? 0, o.p95!), null);
    out.push({ key: keyOf(service, null), name: serviceTitle(service), service, operation: null, latencyMs: latencyLimit(usual), calls: total, whole: true });
    for (const o of rows.slice(0, 3)) {
      if (rows.length < 2) break;
      out.push({ key: keyOf(service, o.name), name: routeTitle(o.name), service, operation: o.name, latencyMs: latencyLimit(o.p95), calls: o.calls, whole: false });
    }
  }
  return out;
}

function useSuggestions(): Suggestion[] | null {
  const win = useWin();
  const { data } = useApi<OpRow[]>(`/api/operations?range=${86400e3}&kind=http`, []);
  return useMemo(() => (data ? suggestComponents(data, (win.meta?.services ?? []).map((s) => s.id)) : null), [data, win.meta]);
}
const fmtCalls = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

export default function StatusPages() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const { data, error, reload } = useApi<PageSummary[]>('/api/status-pages', [win.tick]);
  const [edit, setEdit] = useState<Partial<Page> | null>(null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const selected = Number(sp.get('id')) || data[0]?.id || null;
  const select = (id: number) => { const n = new URLSearchParams(sp); n.set('id', String(id)); setSp(n, { replace: true }); };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Radio size={18} className="text-brand" />} title="Status pages"
        sub="Public pages for your customers. Each component's status comes from its live traffic, and incidents can be posted by hand or opened automatically during an outage."
        right={<Can perm="status.manage"><button className="btn btn-primary" onClick={() => setEdit({ autoIncidents: true, published: true, components: [] })}><Plus size={14} />New status page</button></Can>} />
      {data.length === 0 ? (
        <Card><Empty title="No status pages yet" icon={<Radio size={22} />}>Create a page, map components like "Checkout" or "API" to your applications and routes, and share the public link.</Empty></Card>
      ) : (
        <div className="grid grid-cols-1 @5xl:grid-cols-[300px_1fr] gap-3 items-start">
          <div className="flex flex-col gap-2">
            {data.map((p) => (
              <button key={p.id} onClick={() => select(p.id)} className={`card text-left px-3.5 py-3 flex flex-col gap-1.5 ${selected === p.id ? '!border-[#5a2340]' : 'hover:border-line2'}`}>
                <div className="flex items-center justify-between gap-2"><span className="font-medium truncate">{p.title}</span><StateTag kind={C_STATUS[p.overall].kind}>{C_STATUS[p.overall].label}</StateTag></div>
                <div className="text-mute text-[11.5px] mono">/status/{p.slug}{!p.published && ' · unpublished'}</div>
                <div className="text-mute text-[11.5px]">{p.components.length} component{p.components.length === 1 ? '' : 's'}{p.activeIncidents ? ` · ${p.activeIncidents} active incident${p.activeIncidents > 1 ? 's' : ''}` : ''}</div>
              </button>
            ))}
          </div>
          {selected && <PageAdmin id={selected} onEdit={setEdit} onDeleted={() => { const n = new URLSearchParams(sp); n.delete('id'); setSp(n); reload(); }} onChanged={reload} />}
        </div>
      )}
      {edit && <PageEditor page={edit} onClose={() => setEdit(null)} onSaved={(id) => { setEdit(null); reload(); select(id); }} />}
    </div>
  );
}

function PageAdmin({ id, onEdit, onDeleted, onChanged }: { id: number; onEdit: (p: Page) => void; onDeleted: () => void; onChanged: () => void }) {
  const win = useWin();
  const { data, error, reload } = useApi<PageDetail>(`/api/status-pages/${id}`, [id, win.tick]);
  const [posting, setPosting] = useState<Partial<Incident> | null>(null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const p = data.page;
  const url = `${window.location.origin}${import.meta.env.BASE_URL}status/${p.slug}`;
  const refresh = () => { reload(); onChanged(); };
  const active = data.incidents.filter((i) => i.status !== 'resolved');
  const past = data.incidents.filter((i) => i.status === 'resolved');
  const name = (cid: string) => p.components.find((c) => c.id === cid)?.name || 'removed component';
  return (
    <div className="flex flex-col gap-3 min-w-0">
      <Card title={<span className="flex items-center gap-2">{p.title}<StateTag kind={C_STATUS[data.overall].kind}>{C_STATUS[data.overall].label}</StateTag></span>}
        right={<div className="flex gap-1">
          <a className="btn h-7" href={`${import.meta.env.BASE_URL}status/${p.slug}`} target="_blank" rel="noreferrer"><ExternalLink size={13} />Open public page</a>
          <CopyButton text={url} label="Copy link" className="btn h-7" />
          <Can perm="status.manage"><button className="btn h-7" onClick={() => onEdit(p)}><Pencil size={13} />Edit</button>
          <button className="btn btn-ghost h-7 px-2" title="Delete" onClick={async () => { if (await confirm(`Delete status page "${p.title}" and its incidents?`)) { await api(`/api/status-pages/${p.id}`, { method: 'DELETE' }); onDeleted(); } }}><Trash2 size={13} /></button></Can>
        </div>}>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-ink2">
          <span>{p.published ? 'Public at ' : 'Unpublished · '}<span className="mono">{url}</span></span>
          <span>Automatic incidents: <b>{p.autoIncidents ? 'on' : 'off'}</b></span>
        </div>
        {p.description && <div className="text-ink2 mt-2">{p.description}</div>}
      </Card>

      <Card title="Components" sub="status from the last 10 minutes of traffic; bars show the last 90 days" pad={false}>
        {data.components.length === 0 ? <Empty title="No components">
          <div className="flex flex-col items-center gap-2">Map components to applications and routes.
            <Can perm="status.manage"><button className="btn h-7" onClick={() => onEdit(p)}><Sparkles size={13} />Add from my applications</button></Can></div>
        </Empty> : data.components.map((c) => (
          <div key={c.id} className="px-3.5 py-3 border-b border-[#1d1d26] last:border-0">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0"><div className="font-medium">{c.name}</div><div className="text-mute text-[11.5px] mono truncate">{c.service}{c.operation ? ` · ${c.operation}` : ''}{c.latencyMs ? ` · degraded above p95 ${c.latencyMs}ms` : ''}</div></div>
              <div className="flex items-center gap-4 shrink-0 text-[12px]">
                <span className="text-mute tabular-nums">{c.live.requests ? `${c.live.requests} req · ${pct(c.live.errorRate)} 5xx · p95 ${ms(c.live.p95)}` : 'no recent traffic'}</span>
                <StateTag kind={C_STATUS[c.status].kind}>{C_STATUS[c.status].label}</StateTag>
              </div>
            </div>
            <div className="flex gap-[2px] h-6 mt-2">{c.days.map((d) => (
              <span key={d.day} className="flex-1 rounded-[2px]" style={{ background: C_STATUS[d.status].color }} title={`${new Date(d.day).toISOString().slice(0, 10)}: ${C_STATUS[d.status].label}${d.requests ? ` · ${d.requests} req, ${pct(d.errorRate)} errors` : ''}`} />
            ))}</div>
            <div className="flex justify-between text-mute text-[11px] mt-1"><span>90 days ago</span><span>{c.uptime == null ? '' : `${c.uptime}% uptime`}</span><span>today</span></div>
          </div>
        ))}
      </Card>

      <Card title="Incidents" right={<Can perm="data.triage"><button className="btn btn-primary h-7" disabled={!p.components.length} onClick={() => setPosting({ impact: 'minor', status: 'investigating', components: [] })}><Megaphone size={13} />Post incident</button></Can>} pad={false}>
        {data.incidents.length === 0 ? <Empty title="No incidents">Post one when something is wrong, or let automatic incidents handle outages.</Empty> : (
          <div>
            {[...active, ...past.slice(0, 10)].map((i) => <IncidentRow key={i.id} inc={i} name={name} onChanged={refresh} />)}
          </div>
        )}
      </Card>
      {posting && <IncidentEditor page={p} inc={posting} onClose={() => setPosting(null)} onSaved={() => { setPosting(null); refresh(); }} />}
    </div>
  );
}

function IncidentRow({ inc, name, onChanged }: { inc: Incident; name: (id: string) => string; onChanged: () => void }) {
  const [msg, setMsg] = useState('');
  const [status, setStatus] = useState<IStatus>(inc.status === 'resolved' ? 'resolved' : inc.status);
  const open = inc.status !== 'resolved';
  const post = async () => { await api(`/api/incidents/${inc.id}`, { method: 'PATCH', json: { status, message: msg } }); setMsg(''); onChanged(); };
  const impactKind = inc.impact === 'critical' ? 'crit' : inc.impact === 'major' ? 'serious' : 'warn';
  return (
    <div className="px-3.5 py-3 border-b border-[#1d1d26] last:border-0 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-medium truncate">{inc.title}</span>
          <StateTag kind={open ? impactKind : 'good'}>{open ? `${inc.impact} · ${inc.status}` : 'resolved'}</StateTag>
          {inc.auto && <span className="pill">automatic</span>}
        </div>
        <div className="flex items-center gap-2 shrink-0 text-mute text-[11.5px]">
          {time(inc.created, true)}{inc.resolvedAt && ` → ${time(inc.resolvedAt, true)}`}
          <button className="btn btn-ghost h-6 px-1.5" title="Delete" onClick={async () => { if (await confirm('Delete this incident? It disappears from the public page.')) { await api(`/api/incidents/${inc.id}`, { method: 'DELETE' }); onChanged(); } }}><X size={12} /></button>
        </div>
      </div>
      <div className="text-mute text-[11.5px]">Affects: {inc.components.map(name).join(', ') || '—'}</div>
      <div className="flex flex-col gap-1 border-l border-line2 pl-3">
        {[...inc.updates].reverse().map((u, k) => (
          <div key={k} className="text-[12.5px]"><b className="capitalize">{u.status}</b> <span className="text-ink2">— {u.text}</span> <span className="text-mute text-[11px]"><Ago ts={u.ts} /></span></div>
        ))}
      </div>
      {open && (
        <div className="flex gap-2 items-center">
          <Select className="select" value={status} onChange={(e) => setStatus(e.target.value as IStatus)}>{I_STATUS.map((s) => <option key={s} value={s}>{cap(s)}</option>)}</Select>
          <Input className="input flex-1" placeholder={status === 'resolved' ? 'What fixed it (optional)' : 'Post an update for customers'} value={msg} onChange={(e) => setMsg(e.target.value)} />
          <button className="btn" disabled={!msg && status === inc.status} onClick={post}>{status === 'resolved' ? 'Resolve' : 'Post update'}</button>
        </div>
      )}
    </div>
  );
}

function IncidentEditor({ page, inc, onClose, onSaved }: { page: Page; inc: Partial<Incident>; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ title: inc.title || '', impact: inc.impact || 'minor', status: inc.status || 'investigating', components: inc.components || [], message: '' });
  const [err, setErr] = useState('');
  const toggle = (id: string) => setF({ ...f, components: f.components.includes(id) ? f.components.filter((x) => x !== id) : [...f.components, id] });
  return (
    <Modal open onClose={onClose} title="Post incident">
      <div className="flex flex-col gap-3">
        <Field label="Title"><Input className="input" autoFocus placeholder="Checkout errors for some customers" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Impact" hint="minor = degraded, major = partial outage, critical = major outage">
            <Seg value={f.impact} onChange={(v) => setF({ ...f, impact: v as Impact })} options={[{ id: 'minor', label: 'Minor' }, { id: 'major', label: 'Major' }, { id: 'critical', label: 'Critical' }]} />
          </Field>
          <Field label="Status"><Select className="select" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as IStatus })}>{I_STATUS.filter((s) => s !== 'resolved').map((s) => <option key={s} value={s}>{cap(s)}</option>)}</Select></Field>
        </div>
        <Field label="Affected components">
          <div className="flex flex-wrap gap-2">{page.components.map((c) => (
            <label key={c.id} className={`pill cursor-pointer !py-1 ${f.components.includes(c.id) ? '!border-[#ff3d7f] !text-white' : ''}`}><input type="checkbox" className="hidden" checked={f.components.includes(c.id)} onChange={() => toggle(c.id)} />{c.name}</label>
          ))}</div>
        </Field>
        <Field label="First update (shown publicly)"><Textarea className="input" rows={3} placeholder="We are investigating elevated error rates on checkout." value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></Field>
        {err && <div className="text-[#ff8a8a]">{err}</div>}
        <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!f.title || !f.components.length} onClick={async () => {
            try { await api(`/api/status-pages/${page.id}/incidents`, { method: 'POST', json: f }); onSaved(); } catch (e) { setErr((e as Error).message); }
          }}>Post incident</button></div>
      </div>
    </Modal>
  );
}

function PageEditor({ page, onClose, onSaved }: { page: Partial<Page>; onClose: () => void; onSaved: (id: number) => void }) {
  const win = useWin();
  const [p, setP] = useState<Partial<Page>>({ ...page, components: page.components ?? [] });
  const [err, setErr] = useState('');
  const comps = p.components || [];
  const suggestions = useSuggestions();
  // A new page starts with one component per application that served requests in the last day.
  const [prefilled, setPrefilled] = useState(!!page.id || (page.components?.length ?? 0) > 0);
  useEffect(() => {
    if (prefilled || !suggestions) return;
    setPrefilled(true);
    const whole = suggestions.filter((x) => x.whole && x.calls > 0);
    if (whole.length) setP((cur) => ({ ...cur, components: whole.map(({ name, service, operation, latencyMs }) => ({ id: '', name, service, operation, latencyMs })) }));
  }, [suggestions, prefilled]);
  const has = (x: Suggestion) => comps.some((c) => c.service === x.service && (c.operation || null) === x.operation);
  const extra = (suggestions ?? []).filter((x) => !has(x));
  const add = (x: Suggestion) => setP({ ...p, components: [...comps, { id: '', name: x.name, service: x.service, operation: x.operation, latencyMs: x.latencyMs }] });
  const setComp = (i: number, patch: Partial<Component>) => setP({ ...p, components: comps.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  const save = async () => {
    try {
      const r = p.id ? await api<{ id: number }>(`/api/status-pages/${p.id}`, { method: 'PUT', json: p }) : await api<{ id: number }>('/api/status-pages', { method: 'POST', json: p });
      onSaved(r.id);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal open onClose={onClose} title={p.id ? 'Edit status page' : 'New status page'} wide>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Title"><Input className="input" autoFocus placeholder="Acme Status" value={p.title || ''} onChange={(e) => setP({ ...p, title: e.target.value })} /></Field>
        <Field label="URL slug" hint={`public at /status/${p.slug || (p.title || '').toLowerCase().replace(/[^\w]+/g, '-') || '…'}`}><Input className="input mono" placeholder="from the title" value={p.slug || ''} onChange={(e) => setP({ ...p, slug: e.target.value })} /></Field>
        <div className="col-span-2"><Field label="Description (optional)"><Input className="input" placeholder="Live status of Acme's APIs and checkout" value={p.description || ''} onChange={(e) => setP({ ...p, description: e.target.value || null })} /></Field></div>
        <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={p.published !== false} onChange={(e) => setP({ ...p, published: e.target.checked })} />Published (anyone with the link can view it)</label>
        <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={p.autoIncidents !== false} onChange={(e) => setP({ ...p, autoIncidents: e.target.checked })} />Open and resolve incidents automatically on outages</label>
      </div>
      <div className="mt-4 pt-4 border-t border-line flex flex-col gap-2">
        <div className="flex items-center justify-between"><span className="text-[12px] font-semibold">Components</span>
          <button className="btn h-7" onClick={() => setP({ ...p, components: [...comps, { id: '', name: '', service: win.meta?.services[0]?.id || '', operation: null, latencyMs: null }] })}><Plus size={13} />Add component</button></div>
        <div className="text-mute text-[11.5px]">Customers only see the component name and its status. The application and route stay private.</div>
        {comps.length === 0 && <div className="text-mute text-[12.5px] py-2">No components yet.</div>}
        {comps.map((c, i) => (
          <div key={i} className="grid grid-cols-[1.2fr_1fr_1.2fr_110px_auto] gap-2 items-center">
            <Input className="input" placeholder="Name, e.g. Checkout" value={c.name} onChange={(e) => setComp(i, { name: e.target.value })} />
            <Select className="select" value={c.service} onChange={(e) => setComp(i, { service: e.target.value })}>
              <option value="">Application…</option>{win.meta?.services.map((s) => <option key={s.id}>{s.id}</option>)}
            </Select>
            <Input className="input mono" placeholder="Route (optional)" value={c.operation || ''} onChange={(e) => setComp(i, { operation: e.target.value || null })} />
            <Input className="input" type="number" placeholder="p95 ms" title="Degraded when p95 is above this (optional)" value={c.latencyMs ?? ''} onChange={(e) => setComp(i, { latencyMs: e.target.value === '' ? null : Number(e.target.value) })} />
            <button className="btn btn-ghost h-7 px-2" onClick={() => setP({ ...p, components: comps.filter((_, k) => k !== i) })}><Trash2 size={13} /></button>
          </div>
        ))}
        {extra.length > 0 && (
          <div className="mt-2 flex flex-col gap-1.5">
            <div className="text-[12px] font-semibold flex items-center gap-1.5"><Sparkles size={13} className="text-brand" />Suggested from your applications</div>
            <div className="text-mute text-[11.5px]">From the last 24 hours of traffic. Nothing is added to a page until you add it here.</div>
            <div className="flex flex-col">
              {extra.map((x) => (
                <div key={x.key} className="flex items-center justify-between gap-3 py-1.5 border-b border-[#1d1d26] last:border-0">
                  <div className="min-w-0 flex items-baseline gap-2">
                    <span className="font-medium">{x.name}</span>
                    <span className="text-mute text-[11.5px] mono truncate">{x.service}{x.operation ? ` · ${x.operation}` : ' · whole application'}</span>
                  </div>
                  <div className="flex items-center gap-3 shrink-0 text-mute text-[11.5px] tabular-nums">
                    <span>{x.calls ? `${fmtCalls(x.calls)} req` : 'no requests'}{x.latencyMs ? ` · p95 limit ${x.latencyMs}ms` : ''}</span>
                    <button className="btn h-6 px-2" onClick={() => add(x)}><Plus size={12} />Add</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {err && <div className="text-[#ff8a8a] mt-3">{err}</div>}
      <div className="flex justify-end gap-2 mt-4"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save page</button></div>
    </Modal>
  );
}
