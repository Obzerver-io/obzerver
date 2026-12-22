import { Trail } from '../lib/trail';
import { useState } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, History, Repeat } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, time, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, PageHeader, Stat, Seg, StatusBadge, Empty, ShareBar, StateTag, Ago, RpcCode } from '../components/ui';
import { RateLimitCard } from '../components/RateLimit';
import { AnomalyBanner } from '../components/Anomaly';
import { TimeChart, ChartCard, Histogram, SERIES, STATUS, withBand, usualSeries } from '../components/charts';
import { KIND_STYLE } from '../components/Waterfall';
import { HistoryNote } from './Overview';
import { WhoCalledCard } from '../components/Scope';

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
  const pts = withBand(data.series.points, data.band);
  const usual = usualSeries(data.band);
  const markers = (win.meta?.versions || []).filter((v) => v.service === service && v.first > win.from && v.first < win.to).map((v) => ({ t: v.first, label: v.version }));
  const lat = [
    ...(usual ? [usual.p95] : []),
    { key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const },
    { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const },
    { key: 'p50', label: 'Median', color: SERIES[2], type: 'line' as const, dashed: true },
  ];
  const thr = [{ key: 'count', label: isJob ? 'Runs' : 'Calls', color: SERIES[0], type: 'area' as const }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' as const }, ...(usual ? [usual.calls] : [])];
  const maxSelf = Math.max(1, ...data.breakdown.map((b: any) => b.avgSelf));
  const statuses = Object.entries(data.statuses as Record<string, number>).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-4">
      <Trail label={name} fallback={[{ path: link(isJob ? '/jobs' : '/requests'), label: isJob ? 'Jobs' : 'Requests' }]} />
      <PageHeader title={<OpName name={name} />} sub={<span>{service} · {isJob ? 'background job' : data.rpcCodes ? 'gRPC method' : 'HTTP route'}</span>} />
      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat label={isJob ? 'Runs' : 'Calls'} value={num(s.calls)} sub={`${num(s.rpm)} per min`} spark={pts.map((p: any) => p.count)} />
        <Stat label="Failure rate" value={pct(s.failureRate)} sub={`${num(s.failed)} failed`} color={s.failureRate > 1 ? '#ff8a8a' : undefined} />
        <Stat label="Average" value={ms(s.avg)} />
        <Stat label="p50" value={ms(s.p50)} />
        <Stat label="p95" value={ms(s.p95)} sub={`p99 ${ms(s.p99)}`} />
        <Stat label="Max" value={ms(s.max)} />
      </div>
      <AnomalyBanner target={isJob ? 'job' : 'http'} service={service} name={name} />
      {data.fromHistory && <HistoryNote note={data.fromHistory.note} />}
      <UsualStrip usual={data.usual} current={s} windowMin={(win.to - win.from) / 60000} />
      {!isJob && !data.rpcCodes && <RateLimitCard name={name} service={service} />}
      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
        <ChartCard title={isJob ? 'Runs' : 'Throughput'} series={thr}><TimeChart data={pts} series={thr} fmt={(v) => num(v)} markers={markers} /></ChartCard>
        <ChartCard title="Latency" sub="is it constant or spiky? did it start at a deploy?" series={lat}><TimeChart data={pts} series={lat} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
      </div>
      {isJob && (
        <ChartCard title="Queue wait" sub="time from enqueue to start" series={[{ key: 'queueWaitP95', label: 'p95', color: SERIES[6] }, { key: 'queueWaitAvg', label: 'Average', color: SERIES[0] }]}>
          <TimeChart data={pts} height={140} series={[{ key: 'queueWaitP95', label: 'p95', color: SERIES[6], type: 'line' }, { key: 'queueWaitAvg', label: 'Average', color: SERIES[0], type: 'line' }]} fmt={(v) => ms(v)} />
        </ChartCard>
      )}
      {data.nextjs && <NextjsCard nx={data.nextjs} service={service} />}
      <LoopCallout breakdown={data.breakdown} isJob={isJob} />
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Where the time goes" sub="own time per span, averaged per execution" pad={false} className="@5xl:col-span-2">
          <DataTable rows={data.breakdown} empty={<Empty title="No span detail yet">Spans are kept for sampled, failed and slow executions.</Empty>}
            onRow={(b: any) => b.link && nav(link(b.link.to === 'query' ? `/queries/${b.link.id}` : `/outbound/${b.link.id}`))}
            cols={[
              { key: 'n', label: 'Span', render: (b: any) => { const st = KIND_STYLE[b.kind] || KIND_STYLE.function; return <span className="inline-flex items-center gap-2 min-w-0"><st.Icon size={12} style={{ color: st.color }} /><span className={`truncate ${b.kind === 'db' ? 'mono text-[11.5px]' : ''} ${b.link ? 'underline decoration-dotted decoration-[#5a5a6e] underline-offset-[3px]' : ''}`} title={b.link ? (b.link.to === 'query' ? 'Open this query' : 'Open this host') : undefined}>{b.name}</span>{b.link && <ChevronRight size={12} className="text-mute shrink-0" />}</span>; } },
              { key: 'k', label: 'Kind', render: (b: any) => <span className="text-mute">{KIND_STYLE[b.kind]?.label || b.kind}</span> },
              { key: 'per', label: 'Calls / exec', num: true, render: (b: any) => <span style={{ color: b.perExec >= 10 ? STATUS.serious : undefined }}>{num(b.perExec)}</span> },
              { key: 'self', label: 'Self / exec', num: true, render: (b: any) => <span className="inline-flex items-center gap-2"><span className="inline-block min-w-[52px]">{ms(b.avgSelf)}</span><ShareBar value={b.avgSelf} max={maxSelf} color={SERIES[1]} w={60} /></span> },
            ]} />
        </Card>
        <div className="flex flex-col gap-3">
          <Card title="Latency distribution"><Histogram data={data.histogram} highlight={(d) => s.p95 != null && d.le >= s.p95} /></Card>
          <Card title={isJob ? 'Outcomes' : data.rpcCodes ? 'gRPC status codes' : 'Status codes'}>
            {data.rpcCodes
              ? <div className="flex flex-wrap gap-2">{Object.entries(data.rpcCodes as Record<string, number>).map(([c, n]) => <span key={c} className="inline-flex items-center gap-1.5"><RpcCode name={c} /><span className="tabular-nums text-ink2">{num(n)}</span></span>)}</div>
              : <div className="flex flex-wrap gap-2">{statuses.map(([code, n]) => <span key={code} className="inline-flex items-center gap-1.5"><StatusBadge status={code === 'none' ? null : Number(code)} /><span className="tabular-nums text-ink2">{num(n)}</span></span>)}</div>}
          </Card>
        </div>
      </div>
      <WhoCalledCard who={data.who} what={kind === 'job' ? 'job' : 'route'} />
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
              { key: 'ts', label: 'Time', render: (e: any) => <span className="tabular-nums">{time(e.ts, win.rangeMs > 86400e3)}<span className="text-mute ml-2 text-[11px]"><Ago ts={e.ts} /></span></span> },
              { key: 'st', label: 'Status', render: (e: any) => e.rpc_code != null ? <RpcCode code={e.rpc_code} /> : <StatusBadge status={e.status} /> },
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

/** "What is normal": this hour on earlier weeks/days, and the last 4 weeks, from long-term history. */
function UsualStrip({ usual, current, windowMin }: { usual: any; current: any; windowMin: number }) {
  const h = usual?.thisHour;
  const w = usual?.last4Weeks;
  if (!h?.basis && !w) return null;
  const off = (v: number | null, r: any) => (v == null || !r ? null : v > r.high ? 'above' : v < r.low ? 'below' : null);
  // Only a window of about an hour is comparable with "this hour".
  const comparable = windowMin <= 120 && current.calls >= 20;
  const p95Off = comparable ? off(current.p95, h?.p95) : null;
  const failOff = comparable ? off(current.failureRate, h?.failureRate) : null;
  return (
    <div className="card px-4 py-2.5 flex flex-wrap items-center gap-x-6 gap-y-1.5 text-[12.5px]">
      <span className="inline-flex items-center gap-1.5"><History size={14} className="text-brand" /><b className="font-medium">Usual</b></span>
      {h?.basis ? (
        <>
          <span className="text-ink2">this hour: p95 <b className="text-ink tabular-nums">{ms(h.p95?.expected)}</b> <span className="text-mute">(normal {ms(h.p95?.low)}–{ms(h.p95?.high)})</span></span>
          <span className="text-ink2">failures <b className="text-ink tabular-nums">{pct(h.failureRate?.expected ?? 0)}</b></span>
          <span className="text-ink2"><b className="text-ink tabular-nums">{num(Math.round(h.callsPerHour?.expected ?? 0))}</b> calls/hour</span>
          {(p95Off || failOff) && <StateTag kind="serious">{[p95Off && `p95 ${p95Off} normal`, failOff && `failures ${failOff} normal`].filter(Boolean).join(' · ')}</StateTag>}
        </>
      ) : <span className="text-mute">{h?.description}</span>}
      {w && <span className="text-ink2">last {Math.round(w.days)} days: p50 <b className="text-ink tabular-nums">{ms(w.p50)}</b> · p95 <b className="text-ink tabular-nums">{ms(w.p95)}</b>{w.lastWeekVsBeforeP95Pct != null && Math.abs(w.lastWeekVsBeforeP95Pct) >= 10 && <span className="text-mute"> · last week p95 {w.lastWeekVsBeforeP95Pct > 0 ? '+' : ''}{w.lastWeekVsBeforeP95Pct}%</span>}</span>}
      {h?.basis && <span className="text-mute ml-auto text-[11.5px]">{h.description}</span>}
    </div>
  );
}

/** On a route or job: database or outbound calls it makes in a loop (10+ per execution), each linking to its page. */
/** 0.32.2. A Next.js route, inside: where its own time goes, and how often Next.js's caches answered. */
function NextjsCard({ nx, service }: { nx: any; service: string }) {
  const link = useLinkQS();
  const parts = [
    { k: 'Middleware', v: nx.middleware, c: KIND_STYLE.middleware?.color || SERIES[3] },
    { k: 'Render', v: nx.render, c: SERIES[0] },
    { k: 'Data', v: nx.data, c: SERIES[2] },
  ];
  const total = parts.reduce((t, p) => t + p.v, 0) || 1;
  const cache = (label: string, c: any, what: string, sub: string) => (
    <div className="flex flex-col gap-1 min-w-0">
      <span className="text-[11px] uppercase tracking-wide text-mute">{label}</span>
      {c ? <span className="text-[20px] font-semibold tabular-nums">{pct(c.hitRatio)}</span> : <span className="text-[20px] font-semibold text-mute">—</span>}
      <span className="text-[11.5px] text-mute">{c ? `${what} · ${num(c.lookups)} ${c.lookups === 1 ? 'lookup' : 'lookups'}` : sub}</span>
    </div>
  );
  return (
    <Card title="Inside this Next.js route" sub={nx.rendered < 99.5 ? `own time when the page renders (${pct(nx.rendered)} of requests; the rest came from the page cache), and Next.js's caches` : "own time per request, and Next.js's caches"}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex h-3 rounded overflow-hidden bg-[#232330]">
            {parts.map((p) => p.v > 0 && <div key={p.k} style={{ width: `${(p.v / total) * 100}%`, background: p.c }} title={`${p.k}: ${ms(p.v)}`} />)}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
            {parts.map((p) => (
              <span key={p.k} className="inline-flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: p.c }} />{p.k} <span className="tabular-nums">{ms(p.v)}</span></span>
            ))}
            <span className="text-mute">Data: queries, fetches and cache reads the page waited on</span>
          </div>
        </div>
        <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-4">
          {cache('Data cache', nx.dataCache, 'cached fetches and functions answered from it', 'nothing cached')}
          {cache('Page cache (ISR)', nx.pageCache, 'served from the cache', 'rendered on every request')}
          <div className="flex flex-col gap-1 min-w-0">
            <span className="text-[11px] uppercase tracking-wide text-mute">Regenerated in the background</span>
            {nx.revalidations
              ? <><Link to={link(`/operations/job/${enc(service)}/${enc(nx.revalidations.job)}`)} className="text-[20px] font-semibold tabular-nums hover:underline">{num(nx.revalidations.count)}×</Link>
                  <span className="text-[11.5px] text-mute">{ms(nx.revalidations.avg)} each{nx.revalidations.failed ? <span style={{ color: STATUS.crit }}> · {num(nx.revalidations.failed)} failed (stale page kept)</span> : ''}</span></>
              : <><span className="text-[20px] font-semibold text-mute">—</span><span className="text-[11.5px] text-mute">not in this window</span></>}
          </div>
        </div>
      </div>
    </Card>
  );
}

function LoopCallout({ breakdown, isJob }: { breakdown: any[]; isJob: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const loops = breakdown.filter((b) => (b.kind === 'db' || b.kind === 'orm' || b.kind === 'http') && b.perExec >= 10).slice(0, 3);
  if (!loops.length) return null;
  return (
    <div className="rounded-[10px] border px-4 py-3 flex gap-3" style={{ borderColor: '#5a3a22', background: '#1d1510' }}>
      <Repeat size={16} className="shrink-0 mt-0.5" style={{ color: STATUS.serious }} />
      <div className="flex flex-col gap-1.5 min-w-0 text-[13px]">
        <div className="font-medium" style={{ color: '#ffc49a' }}>N+1: this {isJob ? 'job' : 'route'} makes calls in a loop</div>
        {loops.map((b) => (
          <div key={`${b.name} ${b.kind}`} className="text-ink2 leading-relaxed">
            {b.link
              ? <button type="button" className="link mono text-[12px]" onClick={() => nav(link(b.link.to === 'query' ? `/queries/${b.link.id}` : `/outbound/${b.link.id}`))}>{b.name}</button>
              : <span className="mono text-[12px]">{b.name}</span>}
            {' '}runs <b className="text-ink">{num(Math.round(b.perExec * 10) / 10)}×</b> per {isJob ? 'run' : 'request'}, {ms(b.avgSelf)} of each {isJob ? 'run' : 'request'}.
            {b.link?.to === 'query' && <span className="text-mute"> Open it for the statement and how to batch it.</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
