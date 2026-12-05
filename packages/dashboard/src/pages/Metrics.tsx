import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Gauge, LayoutGrid, List } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin } from '../lib/ctx';
import { num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, Ago } from '../components/ui';
import { TimeChart, ChartCard, SERIES } from '../components/charts';

/** Each metric type has its colour: on badges, sparklines and the list. */
export const METRIC_COLORS: Record<string, string> = { counter: '#9b8cff', gauge: '#2fc191', summary: '#f0a93a' };
const colorOf = (type: string) => METRIC_COLORS[type] || '#82829a';

/** How a gauge combines across series and instances, as its badge and chart say it. */
export const KIND_WORDS: Record<string, { badge: string; how: string }> = {
  additive: { badge: 'sum', how: 'summed across instances' },
  ratio: { badge: 'ratio', how: 'averaged across instances' },
  peak: { badge: 'peak', how: 'the highest instance' },
};

export function MetricType({ type, kind, small }: { type: string; kind?: string | null; small?: boolean }) {
  const c = colorOf(type);
  const k = type === 'gauge' && kind ? KIND_WORDS[kind] : null;
  return (
    <span className={`mono uppercase tracking-wider font-semibold rounded-full border whitespace-nowrap ${small ? 'text-[9.5px] px-1.5 py-[1px]' : 'text-[10.5px] px-2 py-[2px]'}`}
      style={{ color: c, borderColor: `${c}66`, background: `${c}1a` }} title={k ? `Gauge, ${k.how}` : undefined}>{type}{k && <span className="opacity-70"> · {k.badge}</span>}</span>
  );
}

const compact = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v));

interface MetricCardData {
  name: string; type: string; kind?: string | null; services: string[]; series: number; value: number | null; last: number | null;
  lifetime?: number; observations?: number; spark: Array<{ t: number; value: number | null }>;
}

/** The series as an area with a dot at its newest point; the SVG stretches, the dot stays round. */
function Sparkline({ points, color }: { points: Array<{ value: number | null }>; color: string }) {
  const vals = points.map((p) => p.value);
  const known = vals.filter((v): v is number => v != null);
  if (known.length < 2) return <div className="h-[64px]" />;
  const min = Math.min(...known), max = Math.max(...known);
  const span = max - min || 1;
  const W = 300, H = 64, pad = 8;
  const xy = vals.map((v, i) => (v == null ? null : [(i / (vals.length - 1)) * W, pad + (1 - (v - min) / span) * (H - pad * 2)] as const));
  const pts = xy.filter((p): p is readonly [number, number] => !!p);
  // A smooth line: each segment is a curve through the midpoint, so peaks stay where they are.
  const line = pts.map(([x, y], i) => {
    if (!i) return `M${x.toFixed(1)},${y.toFixed(1)}`;
    const [px, py] = pts[i - 1];
    const mx = (px + x) / 2;
    return `C${mx.toFixed(1)},${py.toFixed(1)} ${mx.toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${H} L${pts[0][0].toFixed(1)},${H} Z`;
  const [lx, ly] = pts[pts.length - 1];
  const id = `g${color.slice(1)}`;
  return (
    <div className="relative h-[64px] mr-4">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full" aria-hidden>
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={color} stopOpacity="0.28" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs>
        <path d={area} fill={`url(#${id})`} />
        <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      </svg>
      <span className="absolute w-2.5 h-2.5 rounded-full -translate-x-1/2 -translate-y-1/2 ring-2 ring-[var(--color-panel)]" style={{ left: `${(lx / W) * 100}%`, top: `${(ly / H) * 100}%`, background: color }} />
    </div>
  );
}

function KpiCard({ m, onOpen }: { m: MetricCardData; onOpen: () => void }) {
  const c = colorOf(m.type);
  const apps = m.services.length === 1 ? m.services[0] : m.services.length ? `${m.services.length} applications` : '—';
  const share = m.type === 'counter' && m.lifetime ? Math.min(1, (m.value || 0) / m.lifetime) : null;
  return (
    <div className="card card-click flex flex-col overflow-hidden min-w-0" role="button" tabIndex={0} onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}>
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-line">
        <span className="text-[14px] text-ink font-semibold truncate" title={m.name}>{m.name}</span>
        <MetricType type={m.type} kind={m.kind} />
      </div>
      <div className="px-4 pt-3.5 flex flex-col gap-1.5">
        <div className="font-semibold tracking-tight text-ink tabular-nums leading-none" style={{ fontFamily: 'var(--font-mono)', fontSize: 30 }}>{num(m.value)}</div>
        <div className="mono text-[11.5px] text-ink2 truncate">{apps}{m.series > 1 ? <span className="text-mute"> · {m.series} series</span> : null}</div>
        {share != null && <div className="h-[3px] rounded-full bg-[#23232e] overflow-hidden mt-1"><div className="h-full rounded-full" style={{ width: `${Math.max(1, share * 100)}%`, background: c }} /></div>}
        <div className="mono text-[11px] text-mute">
          {m.type === 'counter' ? <>this window · {compact(m.lifetime)} all time</>
            : m.type === 'gauge' ? <>latest reading · <Ago ts={m.last} /></>
            : <>average · {num(m.observations ?? 0)} values</>}
        </div>
      </div>
      <div className="mt-auto pt-2"><Sparkline points={m.spark} color={c} /></div>
    </div>
  );
}

/** Custom metrics: KPIs (a card per metric, the default) and List (the chart and series of one metric). */
export default function Metrics() {
  const win = useWin();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'list' ? 'list' : 'kpis';
  const list = useApi<any[]>(`/api/metrics${win.q()}`, [win.tick]);
  const cards = useApi<MetricCardData[]>(view === 'kpis' ? `/api/metric-cards${win.q()}` : null, [win.tick, view]);
  const names = [...new Set((list.data || []).map((m) => m.name))];
  const go = (next: { view?: 'kpis' | 'list'; metric?: string | null }, push = false) => {
    const p = new URLSearchParams(params);
    if (next.view) { if (next.view === 'list') p.set('view', 'list'); else p.delete('view'); }
    if (next.metric !== undefined) { if (next.metric) p.set('metric', next.metric); else p.delete('metric'); }
    setParams(p, { replace: !push });
  };
  if (list.error) return <ErrorBox error={list.error} />;
  if (!list.data) return <Spinner />;
  const header = (
    <PageHeader icon={<Gauge size={18} className="text-brand" />} title="Custom metrics"
      sub={<>Counters, gauges and summaries your code reports: <span className="mono">obzerver.metrics.counter('orders_created', {'{'} channel {'}'}).inc()</span></>} />
  );
  if (names.length === 0) return <div className="flex flex-col gap-4">{header}<Card><Empty title="No custom metrics yet">Report business numbers with obzerver.metrics.counter / gauge / summary. They are aggregated in-process and flushed every 10s.</Empty></Card></div>;
  return (
    <div className="flex flex-col gap-4">
      {header}
      <div className="flex gap-2 -mt-3" role="tablist" aria-label="Metrics view">
        {([['kpis', 'KPIs', LayoutGrid], ['list', 'List', List]] as const).map(([k, label, Icon]) => (
          <button key={k} role="tab" aria-selected={view === k} onClick={() => go({ view: k })}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${view === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={view === k ? 'text-brand' : 'text-mute'} />{label}
            <span className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${view === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{names.length}</span>
          </button>
        ))}
      </div>
      {view === 'kpis'
        ? (cards.error ? <ErrorBox error={cards.error} /> : !cards.data ? <Spinner /> : (
          <div className="grid grid-cols-1 @3xl:grid-cols-2 @6xl:grid-cols-3 gap-3">
            {cards.data.map((m) => <KpiCard key={m.name} m={m} onOpen={() => go({ view: 'list', metric: m.name }, true)} />)}
          </div>
        ))
        : <MetricList rows={list.data} names={names} selected={params.get('metric')} onSelect={(n) => go({ metric: n })} />}
    </div>
  );
}

/** The 0.18.2 view: metrics on the left, the chosen one's chart and series on the right. Opened from a card, the metric is scrolled to and flashes. */
function MetricList({ rows, names, selected, onSelect }: { rows: any[]; names: string[]; selected: string | null; onSelect: (n: string) => void }) {
  const win = useWin();
  const current = selected && names.includes(selected) ? selected : names[0] || '';
  const s = useApi<any>(current ? `/api/metrics/${encodeURIComponent(current)}${win.q()}` : null, [win.tick, current]);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const flashed = useRef<string | null>(null);
  useEffect(() => {
    // Only for a metric the URL chose (a card, a link), once: scroll it into view and flash it.
    if (!selected || flashed.current === selected) return;
    flashed.current = selected;
    const el = itemRefs.current.get(selected);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }, [selected]);
  const meta = rows.filter((m) => m.name === current);
  let data: any[] = [];
  let series: any[] = [];
  if (s.data) {
    const m = new Map<number, any>();
    s.data.series.slice(0, 8).forEach((x: any, i: number) => { for (const p of x.points) { if (!m.has(p.t)) m.set(p.t, { t: p.t }); m.get(p.t)[`s${i}`] = p.value; } });
    data = [...m.values()].sort((a, b) => a.t - b.t);
    series = s.data.series.slice(0, 8).map((x: any, i: number) => ({ key: `s${i}`, label: Object.entries(x.labels).map(([k, v]) => `${k}=${v}`).join(', ') || current, color: SERIES[i], type: x.type === 'counter' ? 'bar' : 'line', stack: x.type === 'counter' ? 'c' : undefined }));
  }
  return (
    <div className="grid grid-cols-[300px_1fr] gap-3 items-start">
      <Card pad={false} title="Metrics">
        <div className="py-1.5 max-h-[70vh] overflow-auto">
          {names.map((n) => {
            const row = rows.find((m) => m.name === n)!;
            const t = row.type;
            return (
              <button key={n} ref={(el) => { if (el) itemRefs.current.set(n, el); else itemRefs.current.delete(n); }} onClick={() => onSelect(n)}
                className={`w-full text-left px-3.5 py-2 flex items-center justify-between gap-2 border-l-2 ${n === current ? 'bg-[#1d1d27] border-l-brand cursor-default' : 'border-l-transparent cursor-pointer hover:bg-[#16161e]'}`}>
                <span className="mono text-[12px] truncate">{n}</span><MetricType type={t} kind={row.kind} small />
              </button>
            );
          })}
        </div>
      </Card>
      <div className="flex flex-col gap-3 min-w-0">
        <ChartCard title={<span className="inline-flex items-center gap-2"><span className="mono">{current}</span>{meta[0] && <MetricType type={meta[0].type} kind={meta[0].kind} small />}</span>} sub={meta[0]?.type === 'counter' ? 'sum per bucket' : meta[0]?.type === 'gauge' ? `last value per bucket, ${KIND_WORDS[meta[0].kind || 'additive'].how}` : 'average per bucket'} series={series}>
          {s.data ? <TimeChart data={data} series={series} height={260} fmt={(v) => num(v)} /> : <Spinner />}
        </ChartCard>
        <Card title="Series" pad={false}>
          <table className="tbl"><thead><tr><th>Labels</th><th>Application</th><th className="num">Points</th><th className="num">Average</th></tr></thead>
            <tbody>{meta.map((m, i) => <tr key={i}><td className="mono text-[12px]">{Object.entries(m.labels).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}</td><td className="text-ink2">{m.service}</td><td className="num">{num(m.points)}</td><td className="num">{num(m.avg)}</td></tr>)}</tbody>
          </table>
        </Card>
      </div>
    </div>
  );
}
