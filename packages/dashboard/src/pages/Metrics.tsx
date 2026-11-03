import { useState } from 'react';
import { Gauge } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty } from '../components/ui';
import { TimeChart, ChartCard, SERIES } from '../components/charts';

export default function Metrics() {
  const win = useWin();
  const list = useApi<any[]>(`/api/metrics${win.q()}`, [win.tick]);
  const names = [...new Set((list.data || []).map((m) => m.name))];
  const [sel, setSel] = useState('');
  const current = sel && names.includes(sel) ? sel : names[0] || '';
  const s = useApi<any>(current ? `/api/metrics/${encodeURIComponent(current)}${win.q()}` : null, [win.tick, current]);
  if (list.error) return <ErrorBox error={list.error} />;
  if (!list.data) return <Spinner />;
  const meta = list.data.filter((m) => m.name === current);
  let data: any[] = [];
  let series: any[] = [];
  if (s.data) {
    const m = new Map<number, any>();
    const many = s.data.series.length > 8;
    s.data.series.slice(0, 8).forEach((x: any, i: number) => { for (const p of x.points) { if (!m.has(p.t)) m.set(p.t, { t: p.t }); m.get(p.t)[`s${i}`] = p.value; } });
    data = [...m.values()].sort((a, b) => a.t - b.t);
    series = s.data.series.slice(0, 8).map((x: any, i: number) => ({ key: `s${i}`, label: Object.entries(x.labels).map(([k, v]) => `${k}=${v}`).join(', ') || current, color: SERIES[i], type: x.type === 'counter' ? 'bar' : 'line', stack: x.type === 'counter' ? 'c' : undefined }));
    if (many) series.push();
  }
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Gauge size={18} className="text-brand" />} title="Custom metrics"
        sub={<>Counters, gauges and summaries your code reports: <span className="mono">tracebeam.metrics.counter('orders_created', {'{'} channel {'}'}).inc()</span></>} />
      {names.length === 0 ? <Card><Empty title="No custom metrics yet">Report business numbers with tracebeam.metrics.counter / gauge / summary. They are aggregated in-process and flushed every 10s.</Empty></Card> : (
        <div className="grid grid-cols-[240px_1fr] gap-3">
          <Card pad={false} title="Metrics">
            <div className="py-1.5">
              {names.map((n) => {
                const t = list.data!.find((m) => m.name === n)!.type;
                return <button key={n} onClick={() => setSel(n)} className={`w-full text-left px-3.5 py-2 flex items-center justify-between gap-2 ${n === current ? 'bg-[#1d1d27]' : 'hover:bg-[#16161e]'}`}><span className="mono text-[12px] truncate">{n}</span><span className="pill !text-[10px]">{t}</span></button>;
              })}
            </div>
          </Card>
          <div className="flex flex-col gap-3">
            <ChartCard title={<span className="mono">{current}</span>} sub={meta[0]?.type === 'counter' ? 'sum per bucket' : meta[0]?.type === 'gauge' ? 'last value per bucket' : 'average per bucket'} series={series}>
              {s.data ? <TimeChart data={data} series={series} height={260} fmt={(v) => num(v)} /> : <Spinner />}
            </ChartCard>
            <Card title="Series" pad={false}>
              <table className="tbl"><thead><tr><th>Labels</th><th>Application</th><th className="num">Points</th><th className="num">Average</th></tr></thead>
                <tbody>{meta.map((m, i) => <tr key={i}><td className="mono text-[12px]">{Object.entries(m.labels).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}</td><td className="text-ink2">{m.service}</td><td className="num">{num(m.points)}</td><td className="num">{num(m.avg)}</td></tr>)}</tbody>
              </table>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
