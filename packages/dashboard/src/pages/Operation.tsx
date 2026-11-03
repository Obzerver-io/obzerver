import { useState } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, ago, time, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, PageHeader, Stat, Seg, StatusBadge, Empty, ShareBar, StateTag } from '../components/ui';
import { TimeChart, ChartCard, Histogram, SERIES, STATUS } from '../components/charts';
import { KIND_STYLE } from '../components/Waterfall';

export default function Operation() {
  const { kind = 'http', service = '', name = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [sort, setSort] = useState<'recent' | 'slowest'>('recent');
  const [filter, setFilter] = useState<'all' | 'failed' | 'slow'>('all');
  const [page, setPage] = useState(0);
  const { data, error } = useApi<any>(`/api/operation${win.q({ kind, name, service, sort, filter, limit: 50, offset: page * 50 })}`, [win.tick]);
  const isJob = kind === 'job';
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const s = data.stats;
  const pts = data.series.points;
  const markers = (win.meta?.versions || []).filter((v) => v.service === service && v.first > win.from && v.first < win.to).map((v) => ({ t: v.first, label: v.version }));
  const lat = [
    { key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const },
    { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const },
    { key: 'p50', label: 'Median', color: SERIES[2], type: 'line' as const, dashed: true },
  ];
  const thr = [{ key: 'count', label: isJob ? 'Runs' : 'Calls', color: SERIES[0], type: 'area' as const }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' as const }];
  const maxSelf = Math.max(1, ...data.breakdown.map((b: any) => b.avgSelf));
  const statuses = Object.entries(data.statuses as Record<string, number>).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-4">
      <Link to={link(isJob ? '/jobs' : '/requests')} className="text-mute hover:text-ink text-[12px] inline-flex items-center gap-1 -mb-2"><ChevronLeft size={13} />{isJob ? 'Jobs' : 'Requests'}</Link>
      <PageHeader title={<OpName name={name} />} sub={<span>{service} · {isJob ? 'background job' : 'HTTP route'}</span>} />
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
        <Stat label={isJob ? 'Runs' : 'Calls'} value={num(s.calls)} sub={`${num(s.rpm)} per min`} spark={pts.map((p: any) => p.count)} />
        <Stat label="Failure rate" value={pct(s.failureRate)} sub={`${num(s.failed)} failed`} color={s.failureRate > 1 ? '#ff8a8a' : undefined} />
        <Stat label="Average" value={ms(s.avg)} />
        <Stat label="p50" value={ms(s.p50)} />
        <Stat label="p95" value={ms(s.p95)} sub={`p99 ${ms(s.p99)}`} />
        <Stat label="Max" value={ms(s.max)} />
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
        <ChartCard title={isJob ? 'Runs' : 'Throughput'} series={thr}><TimeChart data={pts} series={thr} fmt={(v) => num(v)} markers={markers} /></ChartCard>
        <ChartCard title="Latency" sub="is it constant or spiky? did it start at a deploy?" series={lat}><TimeChart data={pts} series={lat} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
      </div>
      {isJob && (
        <ChartCard title="Queue wait" sub="time from enqueue to start" series={[{ key: 'queueWaitP95', label: 'p95', color: SERIES[6] }, { key: 'queueWaitAvg', label: 'Average', color: SERIES[0] }]}>
          <TimeChart data={pts} height={140} series={[{ key: 'queueWaitP95', label: 'p95', color: SERIES[6], type: 'line' }, { key: 'queueWaitAvg', label: 'Average', color: SERIES[0], type: 'line' }]} fmt={(v) => ms(v)} />
        </ChartCard>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
        <Card title="Where the time goes" sub="own time per span, averaged per execution" pad={false} className="xl:col-span-2">
          <DataTable rows={data.breakdown} empty={<Empty title="No span detail yet">Spans are kept for sampled, failed and slow executions.</Empty>}
            cols={[
              { key: 'n', label: 'Span', render: (b: any) => { const st = KIND_STYLE[b.kind] || KIND_STYLE.function; return <span className="inline-flex items-center gap-2 min-w-0"><st.Icon size={12} style={{ color: st.color }} /><span className={`truncate ${b.kind === 'db' ? 'mono text-[11.5px]' : ''}`}>{b.name}</span></span>; } },
              { key: 'k', label: 'Kind', render: (b: any) => <span className="text-mute">{KIND_STYLE[b.kind]?.label || b.kind}</span> },
              { key: 'per', label: 'Calls / exec', num: true, render: (b: any) => <span style={{ color: b.perExec >= 10 ? STATUS.serious : undefined }}>{num(b.perExec)}</span> },
              { key: 'self', label: 'Self / exec', num: true, render: (b: any) => <span className="inline-flex items-center gap-2">{ms(b.avgSelf)}<ShareBar value={b.avgSelf} max={maxSelf} color={SERIES[1]} w={60} /></span> },
            ]} />
        </Card>
        <div className="flex flex-col gap-3">
          <Card title="Latency distribution"><Histogram data={data.histogram} highlight={(d) => s.p95 != null && d.le >= s.p95} /></Card>
          <Card title={isJob ? 'Outcomes' : 'Status codes'}>
            <div className="flex flex-wrap gap-2">{statuses.map(([code, n]) => <span key={code} className="inline-flex items-center gap-1.5"><StatusBadge status={code === 'none' ? null : Number(code)} /><span className="tabular-nums text-ink2">{num(n)}</span></span>)}</div>
          </Card>
        </div>
      </div>
      {data.errors.length > 0 && (
        <Card title="Errors on this operation" pad={false}>
          <DataTable rows={data.errors} onRow={(e: any) => nav(link(`/errors/${e.fingerprint}`))}
            cols={[
              { key: 'c', label: 'Error', render: (e: any) => <span><span className="font-medium" style={{ color: e.handled ? 'var(--color-ink)' : '#ff9b9b' }}>{e.class}</span> <span className="text-mute">{e.message}</span></span> },
              { key: 'h', label: 'Type', render: (e: any) => e.handled ? <StateTag kind="neutral">handled</StateTag> : <StateTag kind="crit">unhandled</StateTag> },
              { key: 'n', label: 'Count', num: true, render: (e: any) => num(e.n) },
            ]} />
        </Card>
      )}
      <Card pad={false} title="Executions" sub={`${num(data.total)} matching`} right={
        <div className="flex items-center gap-2">
          <Seg value={filter} onChange={(v) => { setFilter(v); setPage(0); }} options={[{ id: 'all', label: 'All' }, { id: 'failed', label: 'Failed' }, { id: 'slow', label: '≥ p95' }]} />
          <Seg value={sort} onChange={(v) => { setSort(v); setPage(0); }} options={[{ id: 'recent', label: 'Recent' }, { id: 'slowest', label: 'Slowest' }]} />
        </div>
      }>
        <div className="pt-2">
          <DataTable rows={data.executions} onRow={(e: any) => nav(link(`/executions/${e.id}`))} empty={<Empty title="No executions match" />}
            cols={[
              { key: 'ts', label: 'Time', render: (e: any) => <span className="tabular-nums">{time(e.ts, win.rangeMs > 86400e3)}<span className="text-mute ml-2 text-[11px]">{ago(e.ts)}</span></span> },
              { key: 'st', label: 'Status', render: (e: any) => <StatusBadge status={e.status} /> },
              { key: 'd', label: 'Duration', num: true, render: (e: any) => <span style={{ color: s.p95 && e.duration >= s.p95 ? '#ffb38a' : undefined }}>{ms(e.duration)}</span> },
              ...(isJob ? [{ key: 'qw', label: 'Queue wait', num: true, render: (e: any) => ms(e.queue_wait) }, { key: 'at', label: 'Attempt', num: true, render: (e: any) => e.attempt ?? '—' }] : []),
              { key: 'u', label: 'User', render: (e: any) => e.user_id ? <Link className="link" onClick={(ev) => ev.stopPropagation()} to={link(`/users/${enc(e.user_id)}`)}>{e.user_id}</Link> : <span className="text-mute">—</span> },
              { key: 'v', label: 'Release', render: (e: any) => <span className="mono text-[11.5px] text-ink2">{e.version || '—'}</span> },
              { key: 'err', label: 'Error', render: (e: any) => e.error_class ? <span className="truncate inline-block max-w-[320px] align-middle"><span className="text-[#ff9b9b]">{e.error_class}</span> <span className="text-mute">{e.error_message}</span></span> : <span className="text-mute">—</span> },
            ]} />
          {data.total > 50 && (
            <div className="flex items-center justify-end gap-2 px-3 py-2 border-t border-line text-mute">
              <span>{page * 50 + 1}–{Math.min(data.total, (page + 1) * 50)} of {num(data.total)}</span>
              <button className="btn h-7" disabled={page === 0} onClick={() => setPage(page - 1)}>Prev</button>
              <button className="btn h-7" disabled={(page + 1) * 50 >= data.total} onClick={() => setPage(page + 1)}>Next</button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
