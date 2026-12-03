import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { GitBranch, Search } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, OpName, StatusBadge, Empty, Seg, Ago } from '../components/ui';
import { Input } from '../components/form';

export default function Traces() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') || '');
  type Mode = 'all' | 'failed' | 'slow' | 'distributed';
  const [mode, setMode] = useState<Mode>(() => (['failed', 'slow', 'distributed'].includes(sp.get('show') || '') ? sp.get('show') as Mode : 'all'));
  const { data, error } = useApi<any[]>(`/api/traces${win.q({ q: sp.get('q') || '', failed: mode === 'failed' ? '1' : '', minDuration: mode === 'slow' ? 1000 : '', limit: 200 })}`, [win.tick, mode]);
  const rows = (data || []).filter((r) => mode !== 'distributed' || r.parts > 1);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<GitBranch size={18} className="text-brand" />} title="Traces" sub={`Recent requests and jobs${win.tenant ? ` of ${win.tenant}` : ""}${win.user ? ` by ${win.user}` : ""}. Distributed traces follow the traceparent header across services.`} />
      <Card pad={false} title={
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); const n = new URLSearchParams(sp); if (q) n.set('q', q); else n.delete('q'); setSp(n, { replace: true }); }}>
          <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><Input className="input pl-8 w-[360px] h-7" placeholder="Trace id, route, path, user id or error text" value={q} onChange={(e) => setQ(e.target.value)} onClear={() => { const n = new URLSearchParams(sp); n.delete('q'); setSp(n, { replace: true }); }} /></div>
          <Seg value={mode} onChange={setMode} options={[{ id: 'all', label: 'All' }, { id: 'failed', label: 'Failed' }, { id: 'slow', label: '> 1s' }, { id: 'distributed', label: 'Multi-service' }]} />
        </form>
      }>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={rows} onRow={(r: any) => nav(link(`/executions/${r.id}`))} empty={<Empty title="No traces match" />}
              cols={[
                { key: 't', label: 'Time', render: (r: any) => <span className="tabular-nums">{time(r.ts)} <span className="text-mute text-[11px] ml-1"><Ago ts={r.ts} /></span></span> },
                { key: 'n', label: 'Operation', render: (r: any) => <OpName name={r.name} /> },
                { key: 's', label: 'Application', render: (r: any) => <span className="text-ink2">{r.service}</span> },
                { key: 'p', label: 'Apps', num: true, render: (r: any) => r.parts > 1 ? <span className="pill" style={{ color: '#9cc4ff' }}>{r.parts}</span> : <span className="text-mute">1</span> },
                { key: 'st', label: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
                { key: 'd', label: 'Duration', num: true, render: (r: any) => ms(r.duration) },
                { key: 'u', label: 'User', render: (r: any) => <span className="text-ink2">{r.user_id || '—'}</span> },
                { key: 'id', label: 'Trace id', render: (r: any) => <span className="mono text-mute text-[11px]">{r.trace_id.slice(0, 16)}…</span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}
