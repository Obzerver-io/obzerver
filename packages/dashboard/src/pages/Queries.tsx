import { useNavigate, useSearchParams } from 'react-router-dom';
import { Database, Globe } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Seg, dbLabel } from '../components/ui';

export default function Queries() {
  const win = useWin();
  // The tab lives in the URL, so the host page's back link lands on Outbound HTTP.
  const [sp, setSp] = useSearchParams();
  const tab: 'db' | 'http' = sp.get('tab') === 'http' ? 'http' : 'db';
  const setTab = (t: 'db' | 'http') => { const n = new URLSearchParams(sp); if (t === 'http') n.set('tab', 'http'); else n.delete('tab'); setSp(n, { replace: true }); };
  const nav = useNavigate();
  const link = useLinkQS();
  const q = useApi<any[]>(tab === 'db' ? `/api/queries${win.q()}` : null, [win.tick, tab]);
  const o = useApi<any[]>(tab === 'http' ? `/api/outbound${win.q()}` : null, [win.tick, tab]);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Database size={18} className="text-brand" />} title="Queries & dependencies"
        sub="Prisma calls, and statements from pg, postgres.js, mysql2, SQLite, Turso, Neon, PlanetScale, ioredis and MongoDB (and others over OpenTelemetry) with values taken out, plus outbound HTTP and gRPC calls."
        right={<Seg value={tab} onChange={setTab} options={[{ id: 'db', label: <span className="inline-flex items-center gap-1.5"><Database size={12} />Database</span> }, { id: 'http', label: <span className="inline-flex items-center gap-1.5"><Globe size={12} />Outbound HTTP</span> }]} />} />
      {tab === 'db' ? (
        <Card pad={false}>
          {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Spinner /> : (
            <DataTable rows={q.data} initialSort="total" rowKey={(r: any) => r.id}
              onRow={(r: any) => nav(link(`/queries/${r.id}`))}
              empty={<Empty title="No queries recorded">Prisma, pg, postgres.js, mysql2, SQLite, Turso, Neon, PlanetScale, MongoDB and ioredis are instrumented automatically when installed.</Empty>}
              cols={[
                { key: 'st', label: 'Statement', render: (r: any) => (
                  <div className="max-w-[640px]">
                    <div className="flex items-center gap-2"><span className="mono text-[12px] truncate">{r.statement}</span>{r.nPlusOne && <StateTag kind="serious">N+1 suspect</StateTag>}</div>
                    {r.kind === 'orm' && <div className="text-mute text-[11px] mt-0.5">Prisma call · its SQL is on its page</div>}
                  </div>
                ) },
                { key: 'sys', label: 'System', sort: (r: any) => r.system, render: (r: any) => <span className="pill whitespace-nowrap">{dbLabel(r.system, r.orm)}</span> },
                { key: 'svc', label: 'Application', sort: (r: any) => r.service, render: (r: any) => <span className="text-ink2">{r.service}</span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'per', label: 'Per request', num: true, sort: (r: any) => r.perRequest, render: (r: any) => <span title={`max ${r.maxPerRequest} in one request`} style={{ color: r.nPlusOne ? '#ffb38a' : undefined }}>{num(r.perRequest)} <span className="text-mute text-[11px]">max {r.maxPerRequest}</span></span> },
                { key: 'err', label: 'Failures', num: true, sort: (r: any) => r.errors ?? 0, render: (r: any) => r.errors ? <span style={{ color: '#ff8a8a' }}>{num(r.errors)} <span className="text-[11px]">({pct(r.failureRate)})</span></span> : <span className="text-mute">0</span> },
                { key: 'avg', label: 'Avg', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (r: any) => r.p95, render: (r: any) => ms(r.p95) },
                { key: 'total', label: 'Total time', num: true, sort: (r: any) => r.total, render: (r: any) => ms(r.total) },
              ]} />
          )}
        </Card>
      ) : (
        <Card pad={false}>
          {o.error ? <ErrorBox error={o.error} /> : !o.data ? <Spinner /> : (
            <DataTable rows={o.data} initialSort="calls" rowKey={(r: any) => r.id} onRow={(r: any) => nav(link(`/outbound/${r.id}`))}
              empty={<Empty title="No outbound calls recorded">http, https and fetch calls are recorded automatically.</Empty>}
              cols={[
                { key: 'h', label: 'Host', sort: (r: any) => r.host, render: (r: any) => (
                  <span className="inline-flex items-center gap-2"><span className="mono">{r.host}</span>{r.rateLimited > 0 && <StateTag kind="serious">rate-limited</StateTag>}</span>
                ) },
                { key: 's', label: 'Called from', sort: (r: any) => r.service, render: (r: any) => <span className="text-ink2">{r.service}</span> },
                { key: 'calls', label: 'Calls', num: true, sort: (r: any) => r.calls, render: (r: any) => num(r.calls) },
                { key: 'err', label: 'Failures', num: true, sort: (r: any) => r.errors, render: (r: any) => r.errors ? <span style={{ color: '#ff8a8a' }}>{num(r.errors)} ({pct((r.errors / r.calls) * 100)})</span> : <span className="text-mute">0</span> },
                { key: '4xx', label: '4xx', num: true, sort: (r: any) => r.s4xx ?? 0, render: (r: any) => r.s4xx ? <span style={{ color: '#ffb38a' }}>{num(r.s4xx)}</span> : <span className="text-mute">0</span> },
                { key: 'avg', label: 'Avg', num: true, sort: (r: any) => r.avg, render: (r: any) => ms(r.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (r: any) => r.p95, render: (r: any) => ms(r.p95) },
                { key: 'total', label: 'Total time', num: true, sort: (r: any) => r.total ?? 0, render: (r: any) => ms(r.total) },
              ]} />
          )}
        </Card>
      )}
    </div>
  );
}
