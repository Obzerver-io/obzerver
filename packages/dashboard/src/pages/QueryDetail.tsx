import { useParams, Link } from 'react-router-dom';
import { ChevronLeft, Database } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { CallersCard, SlowestCard, ErrorsCard, NPlusOneCallout, batchingHint } from '../components/calls';
import { Card, Spinner, ErrorBox, PageHeader, Stat, Empty, StateTag, CopyButton } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { Sql } from '../components/Waterfall';

const SYSTEMS: Record<string, string> = { postgres: 'PostgreSQL', postgresql: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', mongodb: 'MongoDB' };

/** One query: its numbers, latency and calls over time, the requests and jobs that run it, and its slowest calls. */
export default function QueryDetail() {
  const { id = '' } = useParams();
  const win = useWin();
  const link = useLinkQS();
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
  const system = SYSTEMS[String(data.system || '').toLowerCase()] || data.system || 'database';
  return (
    <div className="flex flex-col gap-4">
      {back}
      <PageHeader icon={<Database size={18} className="text-brand" />}
        title={<span className="inline-flex items-center gap-2.5"><span className="mono">{data.name}</span>{data.nPlusOne && <StateTag kind="serious">N+1 suspect</StateTag>}</span>}
        sub={<span>{data.service} · {system} query</span>} />

      <NPlusOneCallout callers={data.callers} what="query" hint={batchingHint(data.system, data.statement)} />

      <Card title="Statement" sub="literal values replaced with ? in your process" right={<CopyButton text={data.statement} className="btn btn-ghost h-6 px-1.5 text-[11.5px]" label="" />}>
        <Sql text={data.statement} />
      </Card>

      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat label="Calls" value={num(s.calls)} sub={`${num(s.rpm)} per min`} spark={pts.map((p: any) => p.count)} />
        <Stat label="Failures" value={num(s.failures)} sub={`${pct(s.failureRate)} of calls`} color={s.failures > 0 ? '#ff8a8a' : undefined} />
        <Stat label="Average" value={ms(s.avg)} sub={`p50 ${ms(s.p50)} · ${ms(s.total)} in total`} />
        {data.rows
          ? <Stat label="Rows per call" value={num(data.rows.avg)} sub={`p95 ${num(data.rows.p95)} · max ${num(data.rows.max)}`} color={data.rows.max >= 10000 ? STATUS.serious : undefined} />
          : <Stat label="Rows per call" value="—" sub="no row counts recorded" />}
        <Stat label="p95" value={ms(s.p95)} sub={`p99 ${ms(s.p99)} · max ${ms(s.max)}`} />
        <Stat label="Per execution" value={num(s.perExecution)} sub={`max ${num(s.maxPerExecution)} in one`} color={data.nPlusOne ? STATUS.serious : undefined} />
      </div>

      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
        <ChartCard title="Calls" series={thr}><TimeChart data={pts} series={thr} fmt={(v) => num(v)} markers={markers} /></ChartCard>
        <ChartCard title="Latency" sub="per call; did it change at a deploy?" series={lat}><TimeChart data={pts} series={lat} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
      </div>

      <CallersCard callers={data.callers} what="run this query" />
      <ErrorsCard errors={data.errors || []} />
      <SlowestCard rows={data.slowest || []} />
      <div className="text-mute text-[11.5px] -mt-2">Counted from the spans kept for sampled, slow and failed executions.</div>
    </div>
  );
}
