import { useParams, Link } from 'react-router-dom';
import { ChevronLeft, Globe } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, PageHeader, Stat, Empty, ShareBar, StatusBadge, StateTag, RpcCode } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { CallersCard, SlowestCard, ErrorsCard, NPlusOneCallout, batchingHint } from '../components/calls';
import { WhoCalledCard } from '../components/Scope';

const METHOD_COLOR: Record<string, string> = { GET: '#60a5fa', POST: '#4ade80', PUT: '#fbbf24', PATCH: '#fbbf24', DELETE: '#f87171', GRPC: '#2dd4bf' };

/**
 * One outbound host as called from one application: calls, failures and rejections, latency over time, its endpoints
 * (ids in paths replaced with :id), status codes, the requests and jobs that call it, and its slowest calls.
 */
export default function OutboundDetail() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const { data, error } = useApi<any>(`/api/outbound/${enc(id)}${win.q()}`, [win.tick, id]);
  const back = <Link to={link('/queries?tab=http')} className="text-mute hover:text-ink text-[12px] inline-flex items-center gap-1 -mb-2"><ChevronLeft size={13} />Outbound HTTP</Link>;
  if (error && (error as { status?: number }).status !== 404) return <ErrorBox error={error} />;
  if (error) {
    return (
      <div className="flex flex-col gap-4">
        {back}
        <Card><Empty title="No calls to this host in the selected time range">Pick a longer range at the top, or go back to the list.</Empty></Card>
      </div>
    );
  }
  if (!data) return <Spinner />;
  const s = data.stats;
  const st = data.statuses;
  const pts = data.series.points;
  const markers = (win.meta?.versions || []).filter((v) => v.service === data.service && v.first > win.from && v.first < win.to).map((v) => ({ t: v.first, label: v.version }));
  const thr = [{ key: 'count', label: 'Calls', color: SERIES[0], type: 'area' as const }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' as const }];
  const lat = [
    { key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const },
    { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const },
    { key: 'p50', label: 'Median', color: SERIES[2], type: 'line' as const, dashed: true },
  ];
  const maxTotal = Math.max(1, ...data.endpoints.map((e: any) => e.total));
  const codes = Object.entries(st.byStatus as Record<string, number>).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-4">
      {back}
      <PageHeader icon={<Globe size={18} className="text-brand" />} title={<span className="mono">{data.host}</span>} sub={<span>called from {data.service} · {data.rpcCodes ? 'outbound gRPC' : 'outbound HTTP'}</span>} />

      <NPlusOneCallout callers={data.callers} what="host is called" hint={batchingHint('http', '')} />

      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat label="Calls" value={num(s.calls)} sub={`${num(s.rpm)} per min`} spark={pts.map((p: any) => p.count)} />
        <Stat label="Failures" value={num(s.failures)} sub={`${pct(s.failureRate)} · 5xx and no answer`} color={s.failures > 0 ? '#ff8a8a' : undefined} />
        <Stat label={data.rpcCodes ? 'Rejected' : 'Rejected (4xx)'} value={num(st.s4xx)} sub={st.rateLimited ? `${num(st.rateLimited)} rate-limited (429)` : `${pct(s.calls ? (st.s4xx / s.calls) * 100 : 0)} of calls`} color={st.s4xx > 0 ? STATUS.serious : undefined} />
        <Stat label="Average" value={ms(s.avg)} sub={`${ms(s.total)} in total`} />
        <Stat label="p95" value={ms(s.p95)} sub={`p99 ${ms(s.p99)} · max ${ms(s.max)}`} />
        <Stat label="Per execution" value={num(s.perExecution)} sub={`max ${num(s.maxPerExecution)} in one`} />
      </div>

      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
        <ChartCard title="Calls" series={thr}><TimeChart data={pts} series={thr} fmt={(v) => num(v)} markers={markers} /></ChartCard>
        <ChartCard title="Latency" sub="per call; slower since a deploy, or slower on their side?" series={lat}><TimeChart data={pts} series={lat} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
      </div>

      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card pad={false} title="Endpoints" sub="ids in paths shown as :id" className="@5xl:col-span-2">
          <DataTable rows={data.endpoints} initialSort="total" rowKey={(e: any) => `${e.method} ${e.path}`} empty={<Empty title="No endpoints recorded" />}
            cols={[
              { key: 'e', label: 'Endpoint', sort: (e: any) => e.path, render: (e: any) => (
                <span className="mono text-[12px]"><span className="font-medium" style={{ color: METHOD_COLOR[e.method] || '#a8a8b8' }}>{e.method}</span>&nbsp;&nbsp;{e.path}</span>
              ) },
              { key: 'calls', label: 'Calls', num: true, sort: (e: any) => e.calls, render: (e: any) => num(e.calls) },
              { key: 'f', label: 'Failures', num: true, sort: (e: any) => e.failures, render: (e: any) => e.failures ? <span style={{ color: '#ff8a8a' }}>{num(e.failures)}</span> : <span className="text-mute">0</span> },
              { key: '4', label: data.rpcCodes ? 'Rejected' : '4xx', num: true, sort: (e: any) => e.s4xx, render: (e: any) => e.s4xx ? <span style={{ color: STATUS.serious }}>{num(e.s4xx)}</span> : <span className="text-mute">0</span> },
              { key: 'avg', label: 'Avg', num: true, sort: (e: any) => e.avg, render: (e: any) => ms(e.avg) },
              { key: 'p95', label: 'p95', num: true, sort: (e: any) => e.p95, render: (e: any) => ms(e.p95) },
              { key: 'total', label: 'Total time', num: true, sort: (e: any) => e.total, render: (e: any) => (
                <span className="inline-flex items-center gap-2 justify-end"><span className="inline-block min-w-[52px]">{ms(e.total)}</span><ShareBar value={e.total} max={maxTotal} color={SERIES[1]} w={60} /></span>
              ) },
            ]} />
        </Card>
        <Card title={data.rpcCodes ? 'gRPC status codes' : 'Status codes'}>
          {data.rpcCodes ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap gap-x-3 gap-y-2">{Object.entries(data.rpcCodes as Record<string, number>).map(([c, n]) => <span key={c} className="inline-flex items-center gap-1.5"><RpcCode name={c} /><span className="tabular-nums text-ink2">{num(n)}</span></span>)}</div>
              <div className="text-mute text-[11.5px] leading-relaxed">NOT_FOUND, INVALID_ARGUMENT, ALREADY_EXISTS and the like count as rejected; UNAVAILABLE, INTERNAL, DEADLINE_EXCEEDED and the like as failures.</div>
            </div>
          ) : codes.length === 0 && !st.network && !st.unknown ? <div className="text-mute text-[12.5px]">No status codes recorded.</div> : (
            <div className="flex flex-col gap-2.5">
              <div className="flex flex-wrap gap-x-3 gap-y-2">
                {codes.map(([code, n]) => <span key={code} className="inline-flex items-center gap-1.5"><StatusBadge status={Number(code)} /><span className="tabular-nums text-ink2">{num(n)}</span></span>)}
                {st.network > 0 && <span className="inline-flex items-center gap-1.5"><StateTag kind="crit">no answer</StateTag><span className="tabular-nums text-ink2">{num(st.network)}</span></span>}
              </div>
              <div className="text-mute text-[11.5px] leading-relaxed">
                {st.rateLimited > 0 && <div><span style={{ color: STATUS.serious }}>429</span>: they're rate-limiting you.</div>}
                {st.s4xx > 0 && <div>4xx: they rejected the call; usually your request, not their outage.</div>}
                {(st.s5xx > 0 || st.network > 0) && <div>5xx and no answer (timeout, refused, DNS) count as failures.</div>}
                {st.unknown > 0 && <div>{num(st.unknown)} calls from before 0.19.3 have no status recorded.</div>}
              </div>
            </div>
          )}
        </Card>
      </div>

      <ErrorsCard errors={data.errors || []} />
      <CallersCard callers={data.callers} what="call this host" />
      <WhoCalledCard who={data.who} what="host" />
      <SlowestCard rows={data.slowest} endpoint />
      <div className="text-mute text-[11.5px] -mt-2">Counted from the spans kept for sampled, slow and failed executions.</div>
    </div>
  );
}
