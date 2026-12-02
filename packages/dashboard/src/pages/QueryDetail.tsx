import { useNavigate, useParams, Link } from 'react-router-dom';
import { ChevronLeft, Database, Workflow, Globe } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, PageHeader, Stat, Empty, ShareBar, StateTag, CopyButton } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { Sql } from '../components/Waterfall';

const SYSTEMS: Record<string, string> = { postgres: 'PostgreSQL', postgresql: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', mongodb: 'MongoDB' };

/** One query: its numbers, latency and calls over time, and the requests and jobs that run it. */
export default function QueryDetail() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/queries/${enc(id)}${win.q()}`, [win.tick, id]);
  const back = <Link to={link('/queries')} className="text-mute hover:text-ink text-[12px] inline-flex items-center gap-1 -mb-2"><ChevronLeft size={13} />Queries</Link>;
  if (error && (error as { status?: number }).status !== 404) return <ErrorBox error={error} />;
  if (error) {
    return (
      <div className="flex flex-col gap-4">
        {back}
        <Card><Empty title="This query didn't run in the selected time range">Pick a longer range at the top, or go back to the list of queries.</Empty></Card>
      </div>
    );
  }
  if (!data) return <Spinner />;
  const s = data.stats;
  const pts = data.series.points;
  const markers = (win.meta?.versions || []).filter((v) => v.service === data.service && v.first > win.from && v.first < win.to).map((v) => ({ t: v.first, label: v.version }));
  const thr = [{ key: 'count', label: 'Calls', color: SERIES[0], type: 'area' as const }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' as const }];
  const lat = [
    { key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const },
    { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const },
    { key: 'p50', label: 'Median', color: SERIES[2], type: 'line' as const, dashed: true },
  ];
  const maxTotal = Math.max(1, ...data.callers.map((c: any) => c.total));
  const system = SYSTEMS[String(data.system || '').toLowerCase()] || data.system || 'database';
  return (
    <div className="flex flex-col gap-4">
      {back}
      <PageHeader icon={<Database size={18} className="text-brand" />}
        title={<span className="inline-flex items-center gap-2.5"><span className="mono">{data.name}</span>{data.nPlusOne && <StateTag kind="serious">N+1 suspect</StateTag>}</span>}
        sub={<span>{data.service} · {system} query</span>} />

      <Card title="Statement" sub="literal values replaced with ? in your process" right={<CopyButton text={data.statement} className="btn btn-ghost h-6 px-1.5 text-[11.5px]" label="" />}>
        <Sql text={data.statement} />
      </Card>

      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat label="Calls" value={num(s.calls)} sub={`${num(s.rpm)} per min`} spark={pts.map((p: any) => p.count)} />
        <Stat label="Failures" value={num(s.failures)} sub={`${pct(s.failureRate)} of calls`} color={s.failures > 0 ? '#ff8a8a' : undefined} />
        <Stat label="Average" value={ms(s.avg)} sub={`${ms(s.total)} in total`} />
        <Stat label="p50" value={ms(s.p50)} />
        <Stat label="p95" value={ms(s.p95)} sub={`p99 ${ms(s.p99)} · max ${ms(s.max)}`} />
        <Stat label="Per execution" value={num(s.perExecution)} sub={`max ${num(s.maxPerExecution)} in one`} color={data.nPlusOne ? STATUS.serious : undefined} />
      </div>

      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
        <ChartCard title="Calls" series={thr}><TimeChart data={pts} series={thr} fmt={(v) => num(v)} markers={markers} /></ChartCard>
        <ChartCard title="Latency" sub="per call; did it change at a deploy?" series={lat}><TimeChart data={pts} series={lat} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
      </div>

      <Card pad={false} title="Called from" sub="the requests and jobs that run this query; click one to open it">
        <DataTable rows={data.callers} initialSort="total" rowKey={(c: any) => `${c.kind} ${c.name}`}
          onRow={(c: any) => c.name !== '(unknown)' && nav(link(`/operations/${c.kind}/${enc(c.service)}/${enc(c.name)}`))}
          empty={<Empty title="No callers recorded" />}
          cols={[
            { key: 'n', label: 'Request or job', sort: (c: any) => c.name, render: (c: any) => (
              <span className="inline-flex items-center gap-2 min-w-0">
                {c.kind === 'job' ? <Workflow size={12} className="text-mute shrink-0" /> : <Globe size={12} className="text-mute shrink-0" />}
                <OpName name={c.name} />
              </span>
            ) },
            { key: 'calls', label: 'Calls', num: true, sort: (c: any) => c.calls, render: (c: any) => <span>{num(c.calls)} <span className="text-mute text-[11px]">{pct(c.callShare)}</span></span> },
            { key: 'per', label: 'Per execution', num: true, sort: (c: any) => c.perExecution, render: (c: any) => (
              <span title={`max ${c.maxPerExecution} in one execution`} style={{ color: c.maxPerExecution >= 10 ? STATUS.serious : undefined }}>
                {num(c.perExecution)} <span className="text-mute text-[11px]">max {num(c.maxPerExecution)}</span>
              </span>
            ) },
            { key: 'avg', label: 'Avg', num: true, sort: (c: any) => c.avg, render: (c: any) => ms(c.avg) },
            { key: 'p95', label: 'p95', num: true, sort: (c: any) => c.p95, render: (c: any) => ms(c.p95) },
            { key: 'fail', label: 'Failures', num: true, sort: (c: any) => c.failures, render: (c: any) => c.failures ? <span style={{ color: '#ff8a8a' }}>{num(c.failures)}</span> : <span className="text-mute">0</span> },
            { key: 'total', label: 'Total time', num: true, sort: (c: any) => c.total, render: (c: any) => (
              <span className="inline-flex items-center gap-2 justify-end"><span className="inline-block min-w-[52px]">{ms(c.total)}</span><ShareBar value={c.total} max={maxTotal} color={SERIES[1]} w={60} /></span>
            ) },
            { key: 'share', label: 'Of its time', num: true, sort: (c: any) => c.share ?? -1, render: (c: any) => c.share == null ? <span className="text-mute">—</span> : (
              <span title="How much of these executions' time was spent in this query" style={{ color: c.share >= 50 ? STATUS.serious : undefined }}>{pct(c.share)}</span>
            ) },
          ]} />
      </Card>
      <div className="text-mute text-[11.5px] -mt-2">Counted from the spans kept for sampled, slow and failed executions.</div>
    </div>
  );
}
