import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Cpu } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, OpName } from '../components/ui';
import { AnomalyBanner } from '../components/Anomaly';
import { RuntimeChart, RtCard, RtSection, Trend, AvgBadge, Legend, type RtSeries } from '../components/RuntimeChart';
import { opLink } from './Overview';
import { SERIES } from '../components/charts';
import { Select } from '../components/form';

const C = {
  heapUsed: '#f0506e', heapTotal: '#b0344d', rss: '#7c7c8a',
  memUtil: '#3fa58a', cpuUtil: '#e5484d', user: '#e5484d', system: '#f59bb0',
  elP99: '#f0506e', elP50: '#7c7c8a', elu: '#9085e9',
};
const mb = (v: number) => (v >= 1024 ? `${(v / 1024).toFixed(2)} GB` : `${v.toFixed(2)} MB`);
const p2 = (v: number) => `${v.toFixed(2)}%`;
const pAxis = (v: number) => `${v < 10 && v % 1 ? v.toFixed(1) : Math.round(v)}%`;
const mbAxis = (v: number) => (v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`);
const UPGRADE = 'Utilization needs @obzerver/node 0.8.2 or later, which reports the V8 heap limit, the container limits and CPU time.';

export default function Profiler() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const list = useApi<any[]>(`/api/runtime${win.q()}`, [win.tick]);
  const services = [...new Set((list.data || []).map((i) => i.service as string))];
  const [svc, setSvc] = useState('');
  const [inst, setInst] = useState('');
  const current = svc && services.includes(svc) ? svc : win.service || services[0] || '';
  const view = useApi<any>(current ? `/api/runtime/view${win.q({ service: current, instance: inst })}` : null, [win.tick, current, inst]);
  const [spike, setSpike] = useState<{ ts: number; rows: any[]; auto: boolean } | null>(null);
  useEffect(() => { setSpike(null); setInst(''); }, [current]);
  // Until a point is clicked, show what ran at the worst event-loop delay in the window.
  useEffect(() => {
    const p = view.data?.points as any[] | undefined;
    if (!p?.length || (spike && !spike.auto)) return;
    // .NET has no event loop: the longest thread pool queue is the moment requests waited.
    const key = view.data?.platform === 'dotnet' ? 'tpQueue' : 'elP99';
    const worst = p.reduce((a, b) => ((b[key] ?? 0) > (a[key] ?? 0) ? b : a), p[0]);
    void inspect(worst.t, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.data]);
  if (list.error) return <ErrorBox error={list.error} />;
  if (!list.data) return <Spinner />;
  const v = view.data;
  const pts = v?.points || [];
  const s = v?.summary;
  const prev = v?.prev;
  const hasUtil = pts.some((p: any) => p.memUtil != null || p.cpuUtil != null);
  const instNames: string[] = (list.data || []).filter((i) => i.service === current).map((i) => i.instance);

  async function inspect(t: number, auto = false) {
    const bucket = view.data?.bucketMs || 60000;
    const rows = await api<any[]>(`/api/runtime/spike?service=${encodeURIComponent(current)}${inst ? `&instance=${encodeURIComponent(inst)}` : ''}&ts=${t}&windowMs=${Math.max(60000, bucket / 2)}`);
    setSpike({ ts: t, rows, auto });
    if (!auto) document.getElementById('what-ran')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  const onInspect = (t: number) => { void inspect(t); };
  // Releases of this app that first reported inside the window, marked on every chart.
  const releases = (win.meta?.versions || []).filter((r) => r.service === current && r.first >= win.from && r.first <= win.to).map((r) => ({ t: r.first, version: r.version }));

  // One colour per instance, the same in the table and in the charts that compare instances.
  const byInst: any[] = v?.byInstance || [];
  const instColor = (name: string) => SERIES[Math.max(0, byInst.findIndex((b) => b.instance === name)) % SERIES.length];
  const compare = !inst && byInst.length > 1;
  const perInst = (metric: string) => {
    const m = new Map<number, any>();
    byInst.forEach((b, i) => { for (const p of b.points) { if (!m.has(p.t)) m.set(p.t, { t: p.t }); m.get(p.t)[`i${i}`] = p[metric]; } });
    return [...m.values()].sort((a, b) => a.t - b.t);
  };
  const instSeries: RtSeries[] = byInst.map((b, i) => ({ key: `i${i}`, label: b.instance, color: SERIES[i % SERIES.length], kind: 'line' }));

  const dotnet = view.data?.platform === 'dotnet';
  const memory: RtSeries[] = [
    { key: 'heapUsed', label: dotnet ? 'GC Heap' : 'Heap Used', color: C.heapUsed, kind: 'line' },
    ...(dotnet ? [] : [{ key: 'heapTotal', label: 'Heap Total', color: C.heapTotal, kind: 'line' } as RtSeries]),
    { key: 'rss', label: 'RSS', color: C.rss, kind: 'line', faint: true },
  ];
  const cpuTime: RtSeries[] = [
    { key: 'cpuUser', label: 'User', color: C.user, kind: 'bar' },
    { key: 'cpuSystem', label: 'System', color: C.system, kind: 'bar' },
  ];
  const loop: RtSeries[] = [
    { key: 'elP99', label: 'p99', color: C.elP99, kind: 'line' },
    { key: 'elP50', label: 'p50', color: C.elP50, kind: 'line', faint: true },
  ];
  const many = !inst && instNames.length > 1;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader icon={<Cpu size={18} className="text-brand" />} title="Profiler" sub={`Memory, CPU and ${v?.platform === 'dotnet' ? 'thread pool' : 'event-loop'} health for each app, sampled every 15 seconds.${many ? ` Across ${instNames.length} instances, memory and CPU time add up, while utilization and loop delay follow the busiest instance.` : ''}`}
        right={services.length > 0 && (
          <div className="flex items-center gap-2">
            <Select className="select" value={current} onChange={(e) => setSvc(e.target.value)} aria-label="Application">{services.map((x) => <option key={x}>{x}</option>)}</Select>
            {instNames.length > 1 && (
              <Select className="select" value={inst} onChange={(e) => setInst(e.target.value)} aria-label="Instance">
                <option value="">All instances ({instNames.length})</option>
                {instNames.map((x) => <option key={x} value={x}>{x}</option>)}
              </Select>
            )}
          </div>
        )} />
      {current && <AnomalyBanner target="service" service={current} name={current} />}
      {!services.length ? <Card><Empty title="No runtime samples in this window">The SDK samples every 15s by default (runtimeMetricsInterval).</Empty></Card> : view.error ? <ErrorBox error={view.error} /> : !v ? <Spinner /> : (<>
        <Card title="Instances" sub="latest sample · click one to focus on it" pad={false}>
          <DataTable rows={v.instances} onRow={(r: any) => setInst(r.instance === inst ? '' : r.instance)} cols={[
            { key: 'i', label: 'Instance', render: (r: any) => <span className="inline-flex items-center gap-2"><span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: instColor(r.instance) }} /><span className="mono" style={{ color: r.instance === inst ? '#ff9cc0' : undefined }}>{r.instance}</span>{r.instance === inst && <span className="pill !h-5 !text-[10.5px]">focused</span>}</span> },
            { key: 'cu', label: 'CPU util', num: true, render: (r: any) => (r.cpuUtil != null ? pct(r.cpuUtil, 1) : '—') },
            { key: 'cl', label: 'CPUs', num: true, render: (r: any) => <span className="text-ink2">{r.cpuLimit ? `${num(r.cpuLimit)} (quota)` : r.cores ?? '—'}</span> },
            { key: 'rss', label: 'RSS', num: true, render: (r: any) => mb(r.rss) },
            { key: 'heap', label: 'Heap used / total', num: true, render: (r: any) => (r.heapTotal ? `${num(r.heapUsed)} / ${num(r.heapTotal)} MB` : `${num(r.heapUsed)} MB`) },
            { key: 'mu', label: 'Mem util', num: true, render: (r: any) => (r.memUtil != null ? <span title={r.memBasis === 'container' ? 'RSS of the container limit' : 'Heap of the V8 limit'}>{pct(r.memUtil, 1)}</span> : '—') },
            { key: 'lim', label: 'Limits', num: true, render: (r: any) => <span className="text-ink2">{[r.heapLimitMb && `heap ${mb(r.heapLimitMb)}`, r.memLimitMb && `container ${mb(r.memLimitMb)}`].filter(Boolean).join(' · ') || '—'}</span> },
            { key: 'el', label: 'Loop p99', num: true, render: (r: any) => ms(r.elP99) },
            { key: 'inf', label: 'In-flight', num: true, render: (r: any) => num(r.inflight) },
            { key: 'h', label: 'Handles', num: true, render: (r: any) => num(r.handles) },
          ]} />
        </Card>
        <div id="what-ran" className="scroll-mt-4">
        {spike ? (
          <Card title={`Running around ${time(spike.ts, true)}`} sub={spike.auto ? `${v?.platform === 'dotnet' ? 'the longest thread pool queue' : 'the worst event-loop delay'} in this window · click any point on a chart to look at another moment` : 'the moment you clicked · operations ranked by how far they moved from their own baseline'} pad={false}>
            <DataTable rows={spike.rows} onRow={(r: any) => nav(link(opLink('http', current, r.name)))} empty={<Empty title="Nothing ran in that window" />} cols={[
              { key: 'n', label: 'Operation', render: (r: any) => <OpName name={r.name} /> },
              { key: 'c', label: 'Calls', num: true, render: (r: any) => num(r.calls) },
              { key: 'a', label: 'Avg', num: true, render: (r: any) => ms(r.avg) },
              { key: 'b', label: 'Baseline avg', num: true, render: (r: any) => ms(r.baselineAvg) },
              { key: 'lx', label: 'Latency ×', num: true, render: (r: any) => <span style={{ color: r.latencyX >= 2 ? '#ffb38a' : undefined }}>{r.latencyX ? `${r.latencyX}×` : '—'}</span> },
              { key: 'vx', label: 'Volume ×', num: true, render: (r: any) => <span style={{ color: r.volumeX >= 2 ? '#ffb38a' : undefined }}>{r.volumeX ? `${r.volumeX}×` : '—'}</span> },
            ]} />
          </Card>
        ) : (
          <Card title="Running around…" sub="click any point on a chart to see which operations ran then"><span className="text-mute text-[12px]">Loading…</span></Card>
        )}
        </div>

        <RtSection title="Memory" sub="heap and resident size over time, with garbage collection">
          <RtCard title="Memory" trend={<Trend now={s?.heapUsed} prev={prev?.heapUsed} unit="pct" />} right={<Legend series={[...memory, { key: 'gc', label: 'GC pauses', color: '#8a8a98', kind: 'bar' }]} />}>
            <RuntimeChart releases={releases} data={pts} series={memory} fmt={(x) => mb(x)} yFmt={mbAxis} gcKey="gcMs" onInspect={onInspect}
              extra={(r) => r.gcCount ? <div className="text-mute py-[2px]">GC: {r.gcCount} pauses · {ms(r.gcMs)}</div> : null} />
          </RtCard>
          <RtCard title="Memory utilization" trend={<Trend now={s?.memUtil} prev={prev?.memUtil} unit="pp" />} right={<>{compare && <Legend series={instSeries} />}<AvgBadge value={s?.memUtil} color={C.memUtil} fmt={p2} /></>}>
            {hasUtil ? (
              <RuntimeChart releases={releases} data={compare ? perInst('memUtil') : pts} series={compare ? instSeries : [{ key: 'memUtil', label: 'Utilization', color: C.memUtil, kind: 'area' }]} fmt={p2} yFmt={pAxis}
                extra={(r) => r.memBasis && <div className="text-mute py-[2px]">{r.memBasis === 'container' ? 'RSS of the container memory limit' : 'Heap used of the V8 heap limit'}</div>} />
            ) : <Upgrade />}
          </RtCard>
        </RtSection>

        <RtSection title="CPU" sub="share of the available CPU, and where the time goes">
          <RtCard title="CPU utilization" trend={<Trend now={s?.cpuUtil} prev={prev?.cpuUtil} unit="pp" />} right={<>{compare && <Legend series={instSeries} />}<AvgBadge value={s?.cpuUtil} color={C.cpuUtil} fmt={p2} /></>}>
            {hasUtil ? <RuntimeChart releases={releases} data={compare ? perInst('cpuUtil') : pts} series={compare ? instSeries : [{ key: 'cpuUtil', label: 'Utilization', color: C.cpuUtil, kind: 'area' }]} fmt={p2} yFmt={pAxis} onInspect={onInspect} /> : <Upgrade />}
          </RtCard>
          <RtCard title="CPU" trend={<Trend now={s?.cpuTime} prev={prev?.cpuTime} unit="pct" />} right={<Legend series={cpuTime} />}>
            {pts.some((p: any) => p.cpuUser != null)
              ? <RuntimeChart releases={releases} data={pts} series={cpuTime} fmt={(x) => `${x.toFixed(2)}ms`} yFmt={(x) => `${Math.round(x)}ms`} onInspect={onInspect}
                extra={() => <div className="text-mute py-[2px]">CPU time per second of wall clock</div>} />
              : <Upgrade />}
          </RtCard>
        </RtSection>

        {v?.platform === 'dotnet' ? (
        <RtSection title="Thread pool" sub=".NET: work waiting for a thread, and the threads the pool runs">
          <RtCard title="Queued work items" trend={<Trend now={s?.tpQueue} prev={prev?.tpQueue} unit="pct" />} right={compare ? <Legend series={instSeries} /> : <AvgBadge value={s?.tpQueue} color={C.elP99} fmt={(x) => x.toFixed(1)} />}>
            <RuntimeChart releases={releases} data={compare ? perInst('tpQueue') : pts} series={compare ? instSeries : [{ key: 'tpQueue', label: 'Queued', color: C.elP99, kind: 'area' }]} fmt={(x) => x.toFixed(1)} yFmt={(x) => String(Math.round(x))} onInspect={onInspect}
              extra={() => <div className="text-mute py-[2px]">Steadily above 0 means requests wait for a thread: look for blocking calls (.Result, .Wait()) or raise the minimum threads</div>} />
          </RtCard>
          <RtCard title="Threads" trend={<Trend now={s?.tpThreads} prev={prev?.tpThreads} unit="pct" />} right={<AvgBadge value={s?.tpThreads} color={C.elu} fmt={(x) => x.toFixed(0)} />}>
            <RuntimeChart releases={releases} data={pts} series={[{ key: 'tpThreads', label: 'Threads', color: C.elu, kind: 'area' }]} fmt={(x) => x.toFixed(0)} yFmt={(x) => String(Math.round(x))} />
          </RtCard>
        </RtSection>
        ) : (
        <RtSection title="Event loop" sub="queueing delay and how busy the loop is">
            <RtCard title={compare ? 'Event loop delay p99' : 'Event loop delay'} trend={<Trend now={s?.elP99} prev={prev?.elP99} unit="pct" />} right={<Legend series={compare ? instSeries : loop} />}>
              <RuntimeChart releases={releases} data={compare ? perInst('elP99') : pts} series={compare ? instSeries : loop} fmt={(x) => ms(x)} yFmt={(x) => `${Math.round(x)}ms`} onInspect={onInspect} />
            </RtCard>
            <RtCard title="Event loop utilization" trend={<Trend now={s?.elu} prev={prev?.elu} unit="pp" />} right={<>{compare && <Legend series={instSeries} />}<AvgBadge value={s?.elu} color={C.elu} fmt={p2} /></>}>
              <RuntimeChart releases={releases} data={compare ? perInst('elu') : pts} series={compare ? instSeries : [{ key: 'elu', label: 'Utilization', color: C.elu, kind: 'area' }]} fmt={p2} yFmt={pAxis} />
            </RtCard>
          </RtSection>
        )}

      </>)}
    </div>
  );
}

function Upgrade() {
  return <div className="h-[220px] flex items-center justify-center text-center text-mute text-[12px] px-8">{UPGRADE}</div>;
}
