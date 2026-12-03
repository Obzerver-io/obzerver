import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ClipboardList, Plus } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Seg, Modal, Field, Ago } from '../components/ui';
import { TicketBadge, useTrackers, PROVIDER_LABEL, type Provider } from '../lib/trackers';
import { Input, Select, Textarea } from '../components/form';
import { toast } from '../components/feedback';

export const ISSUE_STATUS: Record<string, { kind: 'crit' | 'warn' | 'good' | 'neutral' | 'serious'; label: string }> = {
  open: { kind: 'crit', label: 'Open' },
  in_progress: { kind: 'warn', label: 'In progress' },
  verifying: { kind: 'serious', label: 'Verifying' },
  unverified: { kind: 'neutral', label: 'Unverified' },
  resolved: { kind: 'good', label: 'Resolved' },
  closed: { kind: 'good', label: 'Closed' },
};
export const SEVERITY: Record<string, string> = { critical: '#d03b3b', high: '#ec835a', medium: '#fab219', low: '#82829a' };

export default function Issues() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [status, setStatus] = useState('active');
  const [creating, setCreating] = useState(false);
  const { data, error } = useApi<any[]>('/api/issues', [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const rows = data.filter((i) => status === 'all' || (status === 'active' ? !['closed', 'resolved'].includes(i.status) : ['closed', 'resolved'].includes(i.status)));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<ClipboardList size={18} className="text-brand" />} title="Issues"
        sub="Track what needs fixing. Issues linked to an error or route verify themselves against the next release and close or reopen automatically."
        right={<button className="btn btn-primary" onClick={() => setCreating(true)}><Plus size={14} />New issue</button>} />
      <Card pad={false} title={<Seg value={status} onChange={setStatus} options={[{ id: 'active', label: 'Active' }, { id: 'done', label: 'Done' }, { id: 'all', label: 'All' }]} />}>
        <div className="pt-2">
          <DataTable rows={rows} onRow={(i: any) => nav(link(`/issues/${i.id}`))} empty={<Empty title="No issues">Create one from an error group, a failed execution, or let an alert open it.</Empty>}
            cols={[
              { key: 'id', label: '#', render: (i: any) => <span className="text-mute">#{i.id}</span>, width: 50 },
              { key: 't', label: 'Title', render: (i: any) => <div><div className="font-medium">{i.title}</div><div className="text-mute text-[11.5px]">{i.service || 'no service'}{i.sourceType ? ` · from ${i.sourceType}` : ''}</div></div> },
              { key: 's', label: 'Status', render: (i: any) => <StateTag kind={ISSUE_STATUS[i.status]?.kind || 'neutral'}>{ISSUE_STATUS[i.status]?.label || i.status}</StateTag> },
              { key: 'sev', label: 'Severity', render: (i: any) => <span className="inline-flex items-center gap-1.5 capitalize"><span className="w-2 h-2 rounded-full" style={{ background: SEVERITY[i.severity] }} />{i.severity}</span> },
              { key: 'tk', label: 'Ticket', render: (i: any) => i.ticket ? <TicketBadge ticket={i.ticket} /> : <span className="text-mute">—</span> },
              { key: 'o', label: 'Owner', render: (i: any) => i.owner || <span className="text-mute">unassigned</span> },
              { key: 'd', label: 'Due', render: (i: any) => i.due ? <span style={{ color: i.due < Date.now() && !['closed', 'resolved'].includes(i.status) ? '#ff8a8a' : undefined }}>{time(i.due, true).split(' ').slice(0, 2).join(' ')}</span> : <span className="text-mute">—</span> },
              { key: 'u', label: 'Updated', num: true, render: (i: any) => <span className="text-mute"><Ago ts={i.updated} /></span> },
            ]} />
        </div>
      </Card>
      {creating && <NewIssue onClose={() => setCreating(false)} onCreated={(id) => nav(link(`/issues/${id}`))} />}
    </div>
  );
}

function NewIssue({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const win = useWin();
  const [f, setF] = useState({ title: '', severity: 'medium', owner: '', description: '', service: '', sourceType: '', sourceRef: '' });
  const { settings, connected } = useTrackers();
  const [tracker, setTracker] = useState<Provider | '' | null>(null);
  const chosen = tracker ?? (settings?.autoCreate || '');
  const [err, setErr] = useState('');
  return (
    <Modal open onClose={onClose} title="New issue">
      <div className="flex flex-col gap-3">
        <Field label="Title"><Input className="input" autoFocus value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Severity"><Select className="select" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>{Object.keys(SEVERITY).map((s) => <option key={s}>{s}</option>)}</Select></Field>
          <Field label="Owner"><Input className="input" value={f.owner} onChange={(e) => setF({ ...f, owner: e.target.value })} /></Field>
          <Field label="Application"><Select className="select" value={f.service} onChange={(e) => setF({ ...f, service: e.target.value })}><option value="">—</option>{win.meta?.services.map((s) => <option key={s.id}>{s.id}</option>)}</Select></Field>
          <Field label="Measurable route (optional)" hint='e.g. "POST /checkout" enables auto-verification'><Input className="input" value={f.sourceRef} onChange={(e) => setF({ ...f, sourceRef: e.target.value, sourceType: e.target.value ? 'operation' : '' })} /></Field>
        </div>
        <Field label="Description"><Textarea className="input" rows={4} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        {connected.length > 0 && (
          <Field label="Also create a ticket in">
            <Select className="select w-56" value={chosen} onChange={(e) => setTracker(e.target.value as Provider | '')}>
              <option value="">Don't create a ticket</option>
              {connected.map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}
            </Select>
          </Field>
        )}
        {err && <div className="text-[12.5px] text-[#ff8a8a]">{err}</div>}
        <div className="flex justify-end gap-2"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!f.title} onClick={async () => {
          const r = await api<{ id: number; ticketError?: string }>('/api/issues', { method: 'POST', json: { ...f, tracker: chosen || undefined } });
          if (r.ticketError) toast.warning(`Issue #${r.id} was created, but the ticket was not`, { description: r.ticketError, duration: 10000 });
          onCreated(r.id);
        }}>Create</button></div>
      </div>
    </Modal>
  );
}
