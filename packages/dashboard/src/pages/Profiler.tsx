import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Cpu } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, OpName } from '../components/ui';
import { TimeChart, ChartCard, SERIES, type SeriesDef } from '../components/charts';
import { opLink } from './Overview';

export default function Profiler() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any[]>(`/api/runtime${win.q()}`, [win.tick]);
  const services = [...new Set((data || []).map((i) => i.service))];
  const [svc, setSvc] = useState('');
  const [spike, setSpike] = useState<{ ts: number; rows: any[] } | null>(null);
  const current = svc && services.includes(svc) ? svc : win.service || services[0] || '';
  useEffect(() => setSpike(null), [current]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const insts = data.filter((i) => i.service === current).slice(0, 8);
  // Merge instance series into one row per timestamp: { t, "<inst>:<metric>": v }
  const merge = (metric: string) => {
    const m = new Map<number, any>();
    insts.forEach((i, idx) => { for (const p of i.points) { if (!m.has(p.t)) m.set(p.t, { t: p.t }); m.get(p.t)[`i${idx}`] = p[metric]; } });
    return [...m.values()].sort((a, b) => a.t - b.t);
  };
  const ser: SeriesDef[] = insts.map((i, idx) => ({ key: `i${idx}`, label: i.instance, color: SERIES[idx], type: 'line' }));
  const onSpike = async (t: number) => {
    const rows = await api<any[]>(`/api/runtime/spike?service=${encodeURIComponent(current)}&ts=${t}&windowMs=${Math.max(60000, win.rangeMs / 90)}`);
    setSpike({ ts: t, rows });
  };
  const charts: { title: string; metric: string; fmt: (v: number) => string; sub?: string; spike?: boolean }[] = [
    { title: 'CPU', metric: 'cpu', fmt: (v) => pct(v, 0) },
    { title: 'Memory (RSS)', metric: 'rss', fmt: (v) => `${num(v)} MB`, sub: 'click a spike to see what was running', spike: true },
    { title: 'Event loop delay p99', metric: 'elP99', fmt: (v) => ms(v), sub: 'click a spike to see what was running', spike: true },
    { title: 'Event loop utilization', metric: 'elu', fmt: (v) => pct(v, 0) },
    { title: 'Heap used', metric: 'heapUsed', fmt: (v) => `${num(v)} MB` },
    { title: 'Garbage collection', metric: 'gcMs', fmt: (v) => ms(v), sub: 'pause time per bucket' },
  ];
  const latest = insts.map((i) => ({ instance: i.instance, ...i.points[i.points.length - 1] }));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Cpu size={18} className="text-brand" />} title="Profiler" sub="Runtime health per instance: CPU, memory, event loop and GC, sampled in-process."
        right={services.length > 0 && <select className="select" value={current} onChange={(e) => setSvc(e.target.value)}>{services.map((s) => <option key={s}>{s}</option>)}</select>} />
      {!insts.length ? <Card><Empty title="No runtime samples in this window">The SDK samples every 15s by default (runtimeMetricsInterval).</Empty></Card> : (<>
        <Card title="Instances" sub="latest sample" pad={false}>
          <DataTable rows={latest} cols={[
            { key: 'i', label: 'Instance', render: (r: any) => <span className="inline-flex items-center gap-2"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: SERIES[latest.indexOf(r)] }} /><span className="mono">{r.instance}</span></span> },
            { key: 'cpu', label: 'CPU', num: true, render: (r: any) => pct(r.cpu, 0) },
            { key: 'rss', label: 'RSS', num: true, render: (r: any) => `${num(r.rss)} MB` },
            { key: 'heap', label: 'Heap', num: true, render: (r: any) => `${num(r.heapUsed)} / ${num(r.heapTotal)} MB` },
            { key: 'el', label: 'Loop p99', num: true, render: (r: any) => ms(r.elP99) },
            { key: 'elu', label: 'ELU', num: true, render: (r: any) => pct(r.elu, 0) },
            { key: 'gc', label: 'GC', num: true, render: (r: any) => ms(r.gcMs) },
            { key: 'inf', label: 'In-flight', num: true, render: (r: any) => num(r.inflight) },
            { key: 'h', label: 'Handles', num: true, render: (r: any) => num(r.handles) },
          ]} />
        </Card>
        {spike && (
          <Card title={`Running around ${time(spike.ts, true)}`} sub="operations ranked by deviation from their own baseline" right={<button className="btn btn-ghost h-6" onClick={() => setSpike(null)}>Close</button>} pad={false}>
            <DataTable rows={spike.rows} onRow={(r: any) => nav(link(opLink('http', current, r.name)))} empty={<Empty title="Nothing ran in that window" />} cols={[
              { key: 'n', label: 'Operation', render: (r: any) => <OpName name={r.name} /> },
              { key: 'c', label: 'Calls', num: true, render: (r: any) => num(r.calls) },
              { key: 'a', label: 'Avg', num: true, render: (r: any) => ms(r.avg) },
              { key: 'b', label: 'Baseline avg', num: true, render: (r: any) => ms(r.baselineAvg) },
              { key: 'lx', label: 'Latency ×', num: true, render: (r: any) => <span style={{ color: r.latencyX >= 2 ? '#ffb38a' : undefined }}>{r.latencyX ? `${r.latencyX}×` : '—'}</span> },
              { key: 'vx', label: 'Volume ×', num: true, render: (r: any) => <span style={{ color: r.volumeX >= 2 ? '#ffb38a' : undefined }}>{r.volumeX ? `${r.volumeX}×` : '—'}</span> },
            ]} />
          </Card>
        )}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          {charts.map((c) => (
            <ChartCard key={c.metric} title={c.title} sub={c.sub} series={ser}>
              <TimeChart data={merge(c.metric)} series={ser} height={170} fmt={c.fmt} zoom={!c.spike} onPointClick={c.spike ? onSpike : undefined} />
            </ChartCard>
          ))}
        </div>
      </>)}
    </div>
  );
}
