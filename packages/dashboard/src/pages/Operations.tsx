import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Activity, Workflow, Search, X } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, ago } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, Spark, PageHeader, Empty, ShareBar, METHOD_COLORS } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS, withBand, usualSeries } from '../components/charts';
import { opLink, HistoryNote } from './Overview';

export default function Operations({ kind }: { kind: 'http' | 'job' }) {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [sp, setSp] = useSearchParams();
  const SORTS = ['calls', 'rpm', 'avg', 'p95', 'fail', 'time', 'last', 'qw', 'name', 'service'];
  const initialSort = SORTS.includes(sp.get('sort') || '') ? sp.get('sort')! : 'calls';
  const { data, error } = useApi<any[]>(`/api/operations${win.q({ kind })}`, [win.tick, kind]);
  const ov = useApi<any>(`/api/overview${win.q()}`, [win.tick]);
  const isJob = kind === 'job';
  // Filters live in the URL, so a filtered list can be shared and survives a reload.
  const methods = (sp.get('method') || '').split(',').filter(Boolean);
  const numParam = (k: string) => { const v = sp.get(k); return v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v); };
  const avgMin = numParam('avgMin'), avgMax = numParam('avgMax'), callsMin = numParam('callsMin'), callsMax = numParam('callsMax');
  // Built from the live URL, not the last render, so quick successive edits never drop each other.
  const setParams = (kv: Record<string, string | null>) => setSp(() => {
    const n = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(kv)) { if (v === null || v === '') n.delete(k); else n.set(k, v); }
    return n;
  }, { replace: true });
  const setParam = (k: string, v: string | null) => setParams({ [k]: v });
  const methodOf = (o: any): string => o.method || (o.name.includes(' ') ? o.name.slice(0, o.name.indexOf(' ')) : '');
  // The common methods are always offered (a method with no routes in this window just matches nothing), plus any others seen.
  const STD = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const allMethods = [...STD, ...[...new Set((data || []).map(methodOf).filter(Boolean))].filter((m) => !STD.includes(m)).sort()];
  const filtering = methods.length > 0 || avgMin != null || avgMax != null || callsMin != null || callsMax != null;
  const rows = (data || []).filter((o) => (!q || o.name.toLowerCase().includes(q.toLowerCase()) || o.service.toLowerCase().includes(q.toLowerCase()))
    && (!methods.length || methods.includes(methodOf(o)))
    && (avgMin == null || (o.avg ?? 0) >= avgMin) && (avgMax == null || (o.avg ?? 0) <= avgMax)
    && (callsMin == null || o.calls >= callsMin) && (callsMax == null || o.calls <= callsMax));
  const maxTime = Math.max(1, ...rows.map((r) => r.totalTime));
  // Normal range for this hour (from long-term history) and release markers, as on the Overview and route pages.
  const band = ov.data ? (isJob ? ov.data.jobBand : ov.data.band) : null;
  const series = ov.data ? withBand((isJob ? ov.data.jobSeries : ov.data.series).points, band) : [];
  const usual = usualSeries(band);
  // Releases of the apps on this page (Jobs: only apps that run jobs).
  const pageServices = new Set((data || []).map((o) => o.service));
  const markers = (win.meta?.versions || []).filter((v) => (win.service ? v.service === win.service : pageServices.has(v.service)) && v.first > win.from && v.first < win.to)
    .map((v) => ({ t: v.first, label: win.service ? v.version : `${v.service}@${v.version}` }));
  const thr: any[] = isJob
    ? [{ key: 'count', label: 'Runs', color: SERIES[2], type: 'bar' as const, stack: 'a' }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'bar' as const, stack: 'a' }]
    : [{ key: 's2xx', label: '2xx/3xx', color: SERIES[0], type: 'bar' as const, stack: 's' }, { key: 's4xx', label: '4xx', color: STATUS.warn, type: 'bar' as const, stack: 's' }, { key: 's5xx', label: '5xx', color: STATUS.crit, type: 'bar' as const, stack: 's' }];
  if (usual) thr.push(usual.calls);
  const lat: any[] = isJob
    ? [{ key: 'p95', label: 'Duration p95', color: SERIES[1], type: 'line' as const }, { key: 'queueWaitP95', label: 'Queue wait p95', color: SERIES[6], type: 'line' as const }]
    : [{ key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const }, { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const }];
  if (usual) lat.unshift({ ...usual.p95, label: isJob ? "Normal duration p95" : "Normal p95" });
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={isJob ? <Workflow size={18} className="text-brand" /> : <Activity size={18} className="text-brand" />} title={isJob ? 'Jobs' : 'Requests'}
        sub={isJob ? 'Queue consumers (BullMQ) and cron runs, with queue wait, attempts and failures.' : 'Every HTTP route, by its route template. Click a route to see its executions.'} />
      {(data?.[0] as any)?.fromHistory && <HistoryNote note="This window reaches past the raw data, so routes come from hourly summaries (latency within ~5%). Executions and traces are only kept for the raw-data period." />}
      {series.length > 0 && (
        <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
          <ChartCard title={isJob ? 'Runs' : 'Throughput'} series={thr}><TimeChart data={series} series={thr} height={150} fmt={(v) => num(v)} markers={markers} /></ChartCard>
          <ChartCard title={isJob ? 'Duration & queue wait' : 'Latency'} series={lat}><TimeChart data={series} series={lat} height={150} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
        </div>
      )}
      <Card pad={false} title={`${rows.length}${filtering && data ? ` of ${data.length}` : ''} ${isJob ? 'job' : 'route'}${(filtering ? data?.length : rows.length) === 1 ? '' : 's'}`} right={
        <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><input className="input pl-8 w-[240px] h-7" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      }>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 pt-3 pb-1 text-[12px]">
          {!isJob && allMethods.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-mute">Method</span>
              <div className="seg">
                <button className={!methods.length ? 'on' : ''} onClick={() => setParam('method', null)}>All</button>
                {allMethods.map((m) => (
                  <button key={m} className={`mono font-semibold ${methods.includes(m) ? 'on' : ''}`} style={{ color: METHOD_COLORS[m] || undefined }} onClick={() => setParam('method', (methods.includes(m) ? methods.filter((x) => x !== m) : [...methods, m]).join(',') || null)}>{m}</button>
                ))}
              </div>
            </div>
          )}
          <RangeFilter label="Mean duration" unit="ms" min={avgMin} max={avgMax} onChange={(a, b) => setParams({ avgMin: a, avgMax: b })} />
          <RangeFilter label={isJob ? 'Runs' : 'Calls'} min={callsMin} max={callsMax} onChange={(a, b) => setParams({ callsMin: a, callsMax: b })} />
          {filtering && <button className="btn btn-ghost h-7 text-[12px]" onClick={() => setParams({ method: null, avgMin: null, avgMax: null, callsMin: null, callsMax: null })}><X size={12} />Clear filters</button>}
        </div>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
             <DataTable key={initialSort} rows={rows} initialSort={initialSort} initialDir={initialSort === 'name' || initialSort === 'service' ? 'asc' : 'desc'} onRow={(o) => nav(link(opLink(kind, o.service, o.name)))} rowKey={(o) => o.service + o.name}
              empty={<Empty title={isJob ? 'No jobs in this window' : 'No requests in this window'}>{isJob ? 'Wrap processors with obzerver.bullmq(), obzerver.job() or obzerver.cron().' : 'Send some traffic to an instrumented app.'}</Empty>}
              cols={[
                { key: 'name', label: isJob ? 'Job' : 'Route', sort: (o) => o.name, render: (o) => <div className="min-w-0"><OpName name={o.name} /></div> },
                { key: 'service', label: 'Application', sort: (o) => o.service, render: (o) => <span className="text-ink2">{o.service}</span> },
                ...(isJob ? [{ key: 'queue', label: 'Queue', sort: (o: any) => o.queue || '', render: (o: any) => <span className="pill">{o.queue || 'default'}</span> }] : []),
                { key: 'spark', label: 'Volume', render: (o) => <Spark data={o.spark} color={SERIES[0]} w={64} h={18} /> },
                { key: 'calls', label: isJob ? 'Runs' : 'Calls', num: true, sort: (o) => o.calls, render: (o) => num(o.calls) },
                { key: 'rpm', label: 'Per min', num: true, sort: (o) => o.rpm, render: (o) => num(o.rpm) },
                { key: 'avg', label: 'Avg', num: true, sort: (o) => o.avg, render: (o) => ms(o.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (o) => o.p95, render: (o) => ms(o.p95) },
                ...(isJob ? [{ key: 'qw', label: 'Wait p95', num: true, sort: (o: any) => o.queueWaitP95 || 0, render: (o: any) => <span style={{ color: o.queueWaitP95 > 1000 ? STATUS.serious : undefined }}>{ms(o.queueWaitP95)}</span> }] : []),
                { key: 'fail', label: 'Failure', num: true, sort: (o) => o.failureRate, render: (o) => <span style={{ color: o.failureRate >= 5 ? '#ff7070' : o.failureRate > 1 ? '#ffb38a' : o.failureRate > 0 ? 'var(--color-ink2)' : 'var(--color-mute)' }}>{pct(o.failureRate)}</span> },
                { key: 'time', label: 'Total time', num: true, sort: (o) => o.totalTime, render: (o) => <span className="inline-flex items-center gap-2">{ms(o.totalTime)}<ShareBar value={o.totalTime} max={maxTime} w={50} /></span> },
                { key: 'last', label: 'Last', num: true, sort: (o) => o.lastSeen, render: (o) => <span className="text-mute">{ago(o.lastSeen)}</span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}

/** "Mean duration ≥ [ ] ≤ [ ] ms": both ends optional, applied as you type. */
function RangeFilter({ label, unit, min, max, onChange }: { label: string; unit?: string; min: number | null; max: number | null; onChange: (min: string | null, max: string | null) => void }) {
  const box = (v: number | null, which: 'min' | 'max') => (
    <input className="input h-7 w-[76px] mono text-[12px] px-2" type="number" min={0} inputMode="numeric" placeholder={which === 'min' ? 'min' : 'max'} aria-label={`${label} ${which}`}
      value={v ?? ''} onChange={(e) => (which === 'min' ? onChange(e.target.value || null, max == null ? null : String(max)) : onChange(min == null ? null : String(min), e.target.value || null))} />
  );
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-mute mr-0.5">{label}</span>
      <span className="text-mute">≥</span>{box(min, 'min')}
      <span className="text-mute">≤</span>{box(max, 'max')}
      {unit && <span className="text-mute">{unit}</span>}
    </div>
  );
}
