import { useState } from 'react';
import { Database, Globe } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Seg, CopyButton } from '../components/ui';
import { Sql } from '../components/Waterfall';

export default function Queries() {
  const win = useWin();
  const [tab, setTab] = useState<'db' | 'http'>('db');
  const [open, setOpen] = useState<string | null>(null);
  const q = useApi<any[]>(tab === 'db' ? `/api/queries${win.q()}` : null, [win.tick, tab]);
  const o = useApi<any[]>(tab === 'http' ? `/api/outbound${win.q()}` : null, [win.tick, tab]);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Database size={18} className="text-brand" />} title="Queries & dependencies"
        sub="Statements from pg, mysql2 and ioredis with literal values stripped in-process, plus outbound HTTP calls (http, https, fetch)."
        right={<Seg value={tab} onChange={setTab} options={[{ id: 'db', label: <span className="inline-flex items-center gap-1.5"><Database size={12} />Database</span> }, { id: 'http', label: <span className="inline-flex items-center gap-1.5"><Globe size={12} />Outbound HTTP</span> }]} />} />
      {tab === 'db' ? (
        <Card pad={false}>
          {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Spinner /> : (
            <DataTable rows={q.data} initialSort="total" rowKey={(r: any) => r.service + r.statement}
              onRow={(r: any) => setOpen(open === r.service + r.statement ? null : r.service + r.statement)}
              empty={<Empty title="No queries recorded">pg, mysql2 and ioredis are instrumented automatically when installed.</Empty>}
              cols={[
                { key: 'st', label: 'Statement', render: (r: any) => (
                  <div className="max-w-[640px]">
                    <div className="flex items-center gap-2"><span className="mono text-[12px] truncate">{r.statement}</span>{r.nPlusOne && <StateTag kind="serious">N+1 suspect</StateTag>}</div>
                    {open === r.service + r.statement && <div className="mt-2" onClick={(e) => e.stopPropagation()}><div className="flex justify-end mb-1"><CopyButton text={r.statement} className="btn h-6 text-[11px]" /></div><Sql text={r.statement} /></div>}
                  </div>
                ) },
                { key: 'sys', label: 'System', sort: (r: any) => r.system, render: (r: any) => <span className="pill">{r.system}</span> },
                { key: 'svc', label: 'Application', sort: (r: any) => r.service, render: (r: any) => <span className="text-ink2">{r.service}</span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'per', label: 'Per request', num: true, sort: (r: any) => r.perRequest, render: (r: any) => <span title={`max ${r.maxPerRequest} in one request`} style={{ color: r.nPlusOne ? '#ffb38a' : undefined }}>{num(r.perRequest)} <span className="text-mute text-[11px]">max {r.maxPerRequest}</span></span> },
                { key: 'avg', label: 'Avg', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (r: any) => r.p95, render: (r: any) => ms(r.p95) },
                { key: 'total', label: 'Total time', num: true, sort: (r: any) => r.total, render: (r: any) => ms(r.total) },
              ]} />
          )}
        </Card>
      ) : (
        <Card pad={false}>
          {o.error ? <ErrorBox error={o.error} /> : !o.data ? <Spinner /> : (
            <DataTable rows={o.data} initialSort="calls" empty={<Empty title="No outbound calls recorded" />}
              cols={[
                { key: 'h', label: 'Host', sort: (r: any) => r.host, render: (r: any) => <span className="mono">{r.host}</span> },
                { key: 's', label: 'Called from', sort: (r: any) => r.service, render: (r: any) => <span className="text-ink2">{r.service}</span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'err', label: 'Failures', num: true, sort: (r: any) => r.errors, render: (r: any) => r.errors ? <span style={{ color: '#ff8a8a' }}>{num(r.errors)} ({pct((r.errors / r.calls) * 100)})</span> : <span className="text-mute">0</span> },
                { key: 'avg', label: 'Avg', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (r: any) => r.p95, render: (r: any) => ms(r.p95) },
              ]} />
          )}
        </Card>
      )}
    </div>
  );
}
