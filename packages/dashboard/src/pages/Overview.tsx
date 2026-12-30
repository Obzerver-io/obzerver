import { useNavigate } from 'react-router-dom';
import { Bell, ArrowRight, History, ShieldAlert, Radar } from 'lucide-react';
import { AnomalyRow, type AnomalyGroup } from '../components/Anomaly';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, delta, enc } from '../lib/format';
import { Card, Stat, Spinner, ErrorBox, DataTable, OpName, Spark, StateTag, Empty, PageHeader, Ago } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS, withBand, usualSeries } from '../components/charts';
import { SetupSnippets } from './Setup';
import { useAppsInEnv } from '../components/EnvPicker';

export const opLink = (kind: string, service: string, name: string) => `/operations/${kind}/${enc(service)}/${enc(name)}`;

export default function Overview() {
  const win = useWin();
  const apps = useAppsInEnv();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/overview${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  if (win.meta && win.meta.counts.traces === 0) return <Onboarding />;
  const k = data.kpis;
  const pts = withBand(data.series.points, data.band);
  const usual = usualSeries(data.band);
  const throughput = [
    { key: 's2xx', label: '2xx/3xx', color: SERIES[0], type: 'bar' as const, stack: 's' },
    { key: 's4xx', label: '4xx', color: STATUS.warn, type: 'bar' as const, stack: 's' },
    { key: 's5xx', label: '5xx', color: STATUS.crit, type: 'bar' as const, stack: 's' },
    ...(usual ? [usual.calls] : []),
  ];
  const latency = [
    ...(usual ? [usual.p95] : []),
    { key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const },
    { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const },
  ];
  // Compare with what is usual for this window (same window on earlier weeks/days); without enough
  // history, with the previous window, but only when raw data covers it and it had enough traffic.
  const ref = k.usual && k.usual.requests >= 50 ? k.usual : k.prev && k.prev.requests >= 50 ? k.prev : null;
  const refTitle = ref && ref === k.usual ? `vs usual: ${k.usual.description}` : 'vs the previous window of the same length';
  const d = (a: number, b: number | null | undefined) => (ref && b != null ? delta(a, b) : null);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Overview" sub={`${apps.length} application${apps.length === 1 ? '' : 's'} reporting${win.env ? ` in ${win.env}` : ''} · ${ref === k.usual && ref ? `changes vs ${k.usual.description}` : ref ? 'changes vs the previous window' : 'drag across any chart to zoom'}`} />
      {data.fromHistory && <HistoryNote note={data.fromHistory.note} />}
      {data.secrets?.open > 0 && (
        <button className="text-left rounded-xl border px-4 py-3 flex items-center gap-3 hover:brightness-110" style={{ borderColor: '#6b2330', background: 'rgba(208,59,59,.12)' }} onClick={() => nav(link('/security?tab=secrets'))}>
          <ShieldAlert size={20} className="shrink-0" style={{ color: '#ff6b6b' }} />
          <div className="min-w-0 flex-1 text-[13px]">
            <div><b style={{ color: '#ffb0b0' }}>Secrets are leaking</b> <span className="text-ink2">· {data.secrets.open} place{data.secrets.open === 1 ? '' : 's'} to fix{data.secrets.inWindow ? ` · ${num(data.secrets.inWindow)} in this window` : ''} · redacted before storage</span></div>
            <div className="text-ink2 truncate text-[12px] mt-0.5">{data.secrets.top.map((g: any) => `${g.label} ${g.source === 'error' ? 'in error messages of' : g.source === 'llm-prompt' ? 'sent to an LLM by' : g.source === 'llm-response' ? 'in LLM responses to' : 'in logs of'} ${g.service}${g.operation ? ` at ${g.operation}` : ''}`).join(' · ')}</div>
          </div>
          <span className="btn h-7 shrink-0">Review</span>
        </button>
      )}
      {data.firing.length > 0 && (
        <div className="card px-4 py-2.5 flex items-center gap-3 cursor-pointer" style={{ borderColor: '#5a2328', background: 'rgba(208,59,59,.08)' }} onClick={() => nav(link('/alerts'))}>
          <Bell size={15} style={{ color: STATUS.crit }} />
          <span className="font-medium">{data.firing.length} alert{data.firing.length > 1 ? 's' : ''} firing:</span>
          <span className="text-ink2 truncate">{data.firing.map((f: any) => f.name).join(' · ')}</span>
          <ArrowRight size={14} className="ml-auto text-mute" />
        </div>
      )}
      <div className="grid grid-cols-2 @2xl:grid-cols-3 @5xl:grid-cols-6 gap-3">
        <Stat label="Requests" value={num(k.requests)} sub={`${num(k.rpm)} rpm`} deltaTitle={refTitle} deltaText={d(k.requests, ref?.requests)?.text} deltaDir={d(k.requests, ref?.requests)?.dir} badWhen="none" spark={pts.map((p: any) => p.count)} onClick={() => nav(link('/requests'))} />
        <Stat label="Failure rate (5xx)" value={pct(k.failureRate)} sub={`${num(k.failed)} failed · ${num(k.clientErrors)} 4xx`} deltaTitle={refTitle} deltaText={d(k.failureRate, ref?.failureRate)?.text} deltaDir={d(k.failureRate, ref?.failureRate)?.dir} badWhen="up" color={k.failureRate > 1 ? '#ff8a8a' : undefined} onClick={() => nav(link('/errors?codes=5xx'))} />
        <Stat label="p95 latency" value={ms(k.p95)} sub={`p99 ${ms(k.p99)}`} deltaTitle={refTitle} deltaText={d(k.p95, ref?.p95)?.text} deltaDir={d(k.p95, ref?.p95)?.dir} badWhen="up" />
        <Stat label="Average latency" value={ms(k.avg)} deltaTitle={refTitle} deltaText={d(k.avg, ref?.avg)?.text} deltaDir={d(k.avg, ref?.avg)?.dir} badWhen="up" />
        <Stat label="Unhandled errors" value={num(k.errors)} sub={`${data.errorGroups.length} group${data.errorGroups.length === 1 ? '' : 's'}`} onClick={() => nav(link('/errors'))} color={k.errors ? '#ff8a8a' : undefined} />
        <Stat label="Jobs" value={num(k.jobs)} sub={k.jobsFailed ? `${num(k.jobsFailed)} failed (${pct((k.jobsFailed / Math.max(1, k.jobs)) * 100)})` : 'no failures'} onClick={() => nav(link('/jobs'))} />
      </div>
      <AnomaliesCard />
      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
        <ChartCard title="Throughput" sub="requests per bucket by status" series={throughput}><TimeChart data={pts} series={throughput} fmt={(v) => num(v)} /></ChartCard>
        <ChartCard title="Latency" series={latency}><TimeChart data={pts} series={latency} fmt={(v) => ms(v)} /></ChartCard>
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Where time goes" sub="routes by total time" pad={false} right={<button className="btn btn-ghost h-6 text-[11.5px]" onClick={() => nav(link('/requests?sort=time'))}>All routes</button>}>
          <OpsMini rows={data.topByTime} metric={(o) => ms(o.totalTime)} onRow={(o) => nav(link(opLink('http', o.service, o.name)))} />
        </Card>
        <Card title="Slowest routes" sub="by p95" pad={false} right={<button className="btn btn-ghost h-6 text-[11.5px]" onClick={() => nav(link('/requests?sort=p95'))}>All routes</button>}>
          <OpsMini rows={data.slowest} metric={(o) => ms(o.p95)} onRow={(o) => nav(link(opLink('http', o.service, o.name)))} />
        </Card>
        <Card title="Unhandled errors" sub="by occurrences" pad={false} right={<button className="btn btn-ghost h-6 text-[11.5px]" onClick={() => nav(link('/errors'))}>All errors</button>}>
          {data.errorGroups.length === 0 ? <Empty title="No unhandled errors" icon={<span className="text-[18px]">✓</span>}>Nothing escaped a handler in this window.</Empty> : (
            <div className="flex flex-col">
              {data.errorGroups.map((g: any) => (
                <div key={g.fingerprint} className="flex items-center gap-3 px-3.5 py-2 border-b border-[#1d1d26] last:border-0 cursor-pointer hover:bg-[#181821]" onClick={() => nav(link(`/errors/${g.fingerprint}`))}>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2"><span className="font-medium text-[#ff9b9b]">{g.class}</span>{g.isNew && <StateTag kind="serious">new</StateTag>}</div>
                    <div className="text-mute truncate text-[12px]">{g.message}</div>
                  </div>
                  <Spark data={g.spark} color={STATUS.crit} w={56} />
                  <div className="text-right tabular-nums w-10">{num(g.count)}</div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <div className="@5xl:col-span-2">
          <ChartCard title="Jobs" sub="runs and failures" series={[{ key: 'count', label: 'Runs', color: SERIES[2] }, { key: 'failed', label: 'Failed', color: STATUS.crit }]}>
            <TimeChart data={data.jobSeries.points} height={150} series={[{ key: 'count', label: 'Runs', color: SERIES[2], type: 'area' }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' }]} fmt={(v) => num(v)} />
          </ChartCard>
        </div>
        <Card title="Instances" sub="latest runtime sample" pad={false} right={<button className="btn btn-ghost h-6 text-[11.5px]" onClick={() => nav(link('/profiler'))}>Profiler</button>}>
          <DataTable rows={data.runtime} empty={<Empty title="No runtime samples yet" />} onRow={() => nav(link('/profiler'))}
            cols={[
              { key: 'i', label: 'Instance', render: (r: any) => <div className="min-w-0"><div className="truncate">{r.service}</div><div className="text-mute text-[11px] mono truncate">{r.instance}</div></div> },
              { key: 'cpu', label: 'CPU', num: true, render: (r: any) => pct(r.cpu, 0) },
              { key: 'rss', label: 'RSS', num: true, render: (r: any) => `${Math.round(r.rss / 1048576)}MB` },
              { key: 'el', label: 'Loop p99', num: true, render: (r: any) => <span style={{ color: r.elP99 > 100 ? STATUS.serious : undefined }}>{ms(r.elP99)}</span> },
              { key: 'ts', label: 'Seen', num: true, render: (r: any) => <span className="text-mute"><Ago ts={r.ts} /></span> },
            ]} />
        </Card>
      </div>
    </div>
  );
}

function OpsMini({ rows, metric, onRow }: { rows: any[]; metric: (o: any) => string; onRow: (o: any) => void }) {
  if (!rows.length) return <Empty title="No requests in this window" />;
  return (
    <div className="flex flex-col">
      {rows.map((o) => (
        <div key={o.service + o.name} className="flex items-center gap-3 px-3.5 py-2 border-b border-[#1d1d26] last:border-0 cursor-pointer hover:bg-[#181821]" onClick={() => onRow(o)}>
          <div className="min-w-0 flex-1"><OpName name={o.name} /><div className="text-mute text-[11px] pl-[52px]">{o.service} · {num(o.calls)} calls</div></div>
          <div className="tabular-nums font-medium">{metric(o)}</div>
        </div>
      ))}
    </div>
  );
}

export function Onboarding({ simple }: { simple?: boolean }) {
  return (
    <div className="max-w-3xl mx-auto py-6 flex flex-col gap-4">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">{simple ? "Let's connect your app" : 'Waiting for your first request'}</h1>
        <p className="text-ink2 mt-1">{simple
          ? 'Two steps: add the environment variables below, then start your app with the SDK. Visit a few pages and this screen turns into a health check within seconds.'
          : 'Add the SDK to an Express or Fastify app and send it some traffic. Requests, errors, logs and traces show up here within seconds. No spans to wire by hand.'}</p>
      </div>
      <SetupSnippets initialFramework={simple ? 'zero' : undefined} />
      <div className="text-mute text-[12.5px]">Just exploring? Run <span className="mono text-ink2">npx @obzerver/server seed</span> to load 24 hours of demo telemetry.</div>
    </div>
  );
}

/** Shown when a window reaches past raw retention and numbers come from long-term summaries. */
export function HistoryNote({ note }: { note: string }) {
  return <div className="card px-4 py-2 text-[12px] text-ink2 flex items-center gap-2" style={{ borderColor: '#2b3a55', background: 'rgba(57,135,229,.06)' }}><History size={14} className="text-[#7fb2f0] shrink-0" />{note}</div>;
}

/** Ongoing anomalies, above the charts; nothing when all is normal. */
function AnomaliesCard() {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const { data } = useApi<AnomalyGroup[]>(`/api/anomalies/groups${win.q({ state: 'open' })}`, [win.tick]);
  if (!data?.length) return null;
  const n = data.reduce((x, g) => x + g.members.length, 0);
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Radar size={14} style={{ color: '#ffb27a' }} />Unusual right now · {n}{n !== data.length ? <span className="text-mute font-normal"> in {data.length} group{data.length === 1 ? '' : 's'}</span> : null}</span>}
      right={<button type="button" className="text-[12px] text-ink2 hover:text-ink" onClick={() => nav(link('/anomalies'))}>All anomalies →</button>}>
      {data.slice(0, 3).map((g) => g.members.length === 1 ? <AnomalyRow key={g.id} a={g.members[0]} /> : (
        <button key={g.id} type="button" onClick={() => nav(link(`/anomalies?id=${g.first}`))} className="w-full text-left flex items-start gap-3 px-4 py-3 border-b border-line last:border-b-0 hover:bg-[#1b1b23]">
          <span className="mt-[2px] grid place-items-center w-7 h-7 rounded-lg shrink-0" style={{ background: 'rgba(255,178,122,.10)', color: '#ffb27a' }}><Radar size={15} /></span>
          <span className="min-w-0"><span className="block font-medium text-ink">{g.title}</span><span className="block text-[12.5px] text-ink2 mt-0.5">{g.plain}</span></span>
        </button>
      ))}
      {data.length > 3 && <button type="button" className="w-full text-left px-4 py-2 text-[12px] text-mute hover:text-ink" onClick={() => nav(link('/anomalies'))}>{data.length - 3} more…</button>}
    </Card>
  );
}
