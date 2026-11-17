import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Activity, Workflow, Search } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, ago } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, Spark, PageHeader, Empty, ShareBar } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { opLink, HistoryNote } from './Overview';

export default function Operations({ kind }: { kind: 'http' | 'job' }) {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [sp] = useSearchParams();
  const SORTS = ['calls', 'rpm', 'avg', 'p95', 'fail', 'time', 'last', 'qw', 'name', 'service'];
  const initialSort = SORTS.includes(sp.get('sort') || '') ? sp.get('sort')! : 'calls';
  const { data, error } = useApi<any[]>(`/api/operations${win.q({ kind })}`, [win.tick, kind]);
  const ov = useApi<any>(`/api/overview${win.q()}`, [win.tick]);
  const isJob = kind === 'job';
  const rows = (data || []).filter((o) => !q || o.name.toLowerCase().includes(q.toLowerCase()) || o.service.toLowerCase().includes(q.toLowerCase()));
  const maxTime = Math.max(1, ...rows.map((r) => r.totalTime));
  const series = ov.data ? (isJob ? ov.data.jobSeries : ov.data.series).points : [];
  const thr = isJob
    ? [{ key: 'count', label: 'Runs', color: SERIES[2], type: 'bar' as const, stack: 'a' }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'bar' as const, stack: 'a' }]
    : [{ key: 's2xx', label: '2xx/3xx', color: SERIES[0], type: 'bar' as const, stack: 's' }, { key: 's4xx', label: '4xx', color: STATUS.warn, type: 'bar' as const, stack: 's' }, { key: 's5xx', label: '5xx', color: STATUS.crit, type: 'bar' as const, stack: 's' }];
  const lat = isJob
    ? [{ key: 'p95', label: 'Duration p95', color: SERIES[1], type: 'line' as const }, { key: 'queueWaitP95', label: 'Queue wait p95', color: SERIES[6], type: 'line' as const }]
    : [{ key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const }, { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const }];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={isJob ? <Workflow size={18} className="text-brand" /> : <Activity size={18} className="text-brand" />} title={isJob ? 'Jobs' : 'Requests'}
        sub={isJob ? 'Queue consumers (BullMQ) and cron runs, with queue wait, attempts and failures.' : 'Every HTTP route, by its route template. Click a route to see its executions.'} />
      {(data?.[0] as any)?.fromHistory && <HistoryNote note="This window reaches past the raw data, so routes come from hourly summaries (latency within ~5%). Executions and traces are only kept for the raw-data period." />}
      {series.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <ChartCard title={isJob ? 'Runs' : 'Throughput'} series={thr}><TimeChart data={series} series={thr} height={150} fmt={(v) => num(v)} /></ChartCard>
          <ChartCard title={isJob ? 'Duration & queue wait' : 'Latency'} series={lat}><TimeChart data={series} series={lat} height={150} fmt={(v) => ms(v)} /></ChartCard>
        </div>
      )}
      <Card pad={false} title={`${rows.length} ${isJob ? 'job' : 'route'}${rows.length === 1 ? '' : 's'}`} right={
        <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><input className="input pl-8 w-[240px] h-7" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      }>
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
