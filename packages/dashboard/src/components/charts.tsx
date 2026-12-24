import { useState, type ReactNode } from 'react';
import { ResponsiveContainer, ComposedChart, Area, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceArea, ReferenceLine, BarChart, Cell } from 'recharts';
import { axisTime, time } from '../lib/format';
import { useWin } from '../lib/ctx';
import { Info } from 'lucide-react';
import { HoverTip } from './ui';

export const SERIES = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767'];
export const STATUS = { good: '#0ca30c', warn: '#fab219', serious: '#ec835a', crit: '#d03b3b' };

export interface SeriesDef {
  key: string;
  label: string;
  color: string;
  /** 'band': the data value is [low, high], drawn as a shaded range (e.g. the normal range for this hour). */
  type?: 'area' | 'line' | 'bar' | 'band';
  stack?: string;
  dashed?: boolean;
  /** 0.32.7: what the label covers, behind an (i) next to it ("Rejected": BAD_REQUEST, NOT_FOUND…). */
  hint?: ReactNode;
}

function TipBox({ active, payload, label, fmt, series }: any) {
  if (!active || !payload || !payload.length) return null;
  const rows = (series as SeriesDef[]).map((s) => ({ s, p: payload.find((x: any) => x.dataKey === s.key) })).filter((x) => x.p && x.p.value != null);
  return (
    <div className="rounded-lg border border-line2 px-3 py-2 text-[12px] shadow-xl" style={{ background: 'rgba(20,20,27,.97)', minWidth: 150 }}>
      <div className="text-mute mb-1.5">{time(label, true)}</div>
      {rows.map(({ s, p }) => (
        <div key={s.key} className="flex items-center justify-between gap-4 py-[1px]">
          <span className="flex items-center gap-1.5 text-ink2"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: s.color }} />{s.label}</span>
          <span className="tabular-nums font-medium">{Array.isArray(p.value) ? `${fmt(p.value[0], s.key)} – ${fmt(p.value[1], s.key)}` : fmt(p.value, s.key)}</span>
        </div>
      ))}
    </div>
  );
}

export function Legend({ series }: { series: SeriesDef[] }) {
  if (series.length < 2) return null;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-ink2">
      {series.map((s) => (
        <span key={s.key} className="inline-flex items-center gap-1.5">
          <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: s.color, opacity: s.type === 'band' ? 0.3 : s.dashed ? 0.6 : 1 }} />{s.label}
          {s.hint && <HoverTip tip={s.hint} underline="hover" className="inline-flex"><Info size={12} className="text-mute hover:text-ink2" aria-label={`What ${s.label} covers`} /></HoverTip>}
        </span>
      ))}
    </div>
  );
}

/**
 * Time series with crosshair tooltip. Drag across the plot to zoom the global
 * time window to the selection.
 */
export function TimeChart({ data, series, height = 180, fmt = (v: number) => String(v), yFmt, zoom = true, markers, onPointClick, refLines, yDomain }: {
  data: any[]; series: SeriesDef[]; height?: number; fmt?: (v: number, key?: string) => string; yFmt?: (v: number) => string; zoom?: boolean;
  markers?: { t: number; label: string; color?: string }[]; onPointClick?: (t: number) => void;
  refLines?: { y: number; label: string; color?: string }[]; yDomain?: [number | 'auto' | 'dataMin', number | 'auto' | 'dataMax'];
}) {
  const win = useWin();
  const [sel, setSel] = useState<{ a?: number; b?: number }>({});
  const span = data.length > 1 ? data[data.length - 1].t - data[0].t : 3600e3;
  const hasBars = series.some((s) => s.type === 'bar');
  // Bar charts use a category axis, where a reference line needs an exact bucket: snap each marker to its bucket.
  const step = data.length > 1 ? data[1].t - data[0].t : span;
  const marks = (markers || []).filter((m) => !data.length || (m.t >= data[0].t && m.t <= data[data.length - 1].t + step))
    .map((m) => ({ ...m, x: hasBars && data.length ? data.reduce((best, d) => (d.t <= m.t && d.t > best ? d.t : best), data[0].t) : m.t }));
  return (
    <div style={{ height }} className="select-none">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 6, right: 6, bottom: 0, left: -8 }} barCategoryGap={1}
          onMouseDown={(e: any) => zoom && e && e.activeLabel && setSel({ a: e.activeLabel })}
          onMouseMove={(e: any) => sel.a && e && e.activeLabel && setSel((s) => ({ ...s, b: e.activeLabel }))}
          onMouseUp={() => {
            if (sel.a && sel.b && sel.a !== sel.b) win.setCustom(Math.min(sel.a, sel.b), Math.max(sel.a, sel.b));
            else if (sel.a && onPointClick) onPointClick(sel.a);
            setSel({});
          }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="t" type={hasBars ? 'category' : 'number'} domain={['dataMin', 'dataMax']} scale={hasBars ? 'auto' : 'time'} tickFormatter={(t) => axisTime(t, span)} tickLine={false} axisLine={{ stroke: '#2a2a35' }} minTickGap={40} />
          <YAxis tickFormatter={yFmt || ((v) => fmt(v))} tickLine={false} axisLine={false} width={60} allowDecimals domain={yDomain} />
          <Tooltip content={<TipBox fmt={fmt} series={series} />} cursor={{ stroke: '#55556a', strokeWidth: 1, fill: 'rgba(255,255,255,.03)' }} isAnimationActive={false} />
          {series.map((s) => {
            if (s.type === 'band') return <Area key={s.key} dataKey={s.key} stroke="none" fill={s.color} fillOpacity={0.16} dot={false} activeDot={false} isAnimationActive={false} connectNulls />;
            if (s.type === 'bar') return <Bar key={s.key} dataKey={s.key} stackId={s.stack} fill={s.color} isAnimationActive={false} maxBarSize={14} radius={s.stack ? 0 : [3, 3, 0, 0]} stroke="var(--color-panel)" strokeWidth={s.stack ? 1 : 0} />;
            if (s.type === 'line' || !s.type) return <Line key={s.key} dataKey={s.key} stroke={s.color} strokeWidth={2} strokeDasharray={s.dashed ? '4 3' : undefined} dot={false} activeDot={{ r: 4, stroke: 'var(--color-panel)', strokeWidth: 2 }} isAnimationActive={false} connectNulls />;
            return <Area key={s.key} dataKey={s.key} stackId={s.stack} stroke={s.color} strokeWidth={2} fill={s.color} fillOpacity={0.14} dot={false} activeDot={{ r: 4, stroke: 'var(--color-panel)', strokeWidth: 2 }} isAnimationActive={false} connectNulls />;
          })}
          {refLines?.map((r) => <ReferenceLine key={`y${r.y}${r.label}`} y={r.y} stroke={r.color || '#82829a'} strokeDasharray="4 4" label={{ value: r.label, position: 'insideBottomRight', fill: r.color || '#82829a', fontSize: 10 }} />)}
          {marks.map((m) => <ReferenceLine key={`${m.t}${m.label}`} x={m.x} stroke={m.color || '#ff6b9d'} strokeDasharray="3 3" label={{ value: m.label, position: 'insideTopLeft', fill: m.color || '#ff6b9d', fontSize: 10 }} />)}
          {sel.a && sel.b && <ReferenceArea x1={sel.a} x2={sel.b} fill="#ff3d7f" fillOpacity={0.12} stroke="#ff3d7f" strokeOpacity={0.4} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ChartCard({ title, sub, series, children, right }: { title: ReactNode; sub?: ReactNode; series?: SeriesDef[]; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="card">
      <div className="card-h">
        <div className="flex items-baseline gap-2"><span>{title}</span>{sub && <span className="card-sub">{sub}</span>}</div>
        <div className="flex items-center gap-3">{series && <Legend series={series} />}{right}</div>
      </div>
      <div className="px-2 pb-2 pt-2">{children}</div>
    </section>
  );
}

/** Simple categorical histogram. */
export function Histogram({ data, height = 150, color = SERIES[0], highlight }: { data: { label: string; count: number }[]; height?: number; color?: string; highlight?: (d: any) => boolean }) {
  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 6, right: 4, bottom: 0, left: -18 }} barCategoryGap={2}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: '#2a2a35' }} interval={0} tick={{ fontSize: 9.5 }} />
          <YAxis tickLine={false} axisLine={false} allowDecimals={false} />
          <Tooltip cursor={{ fill: 'rgba(255,255,255,.04)' }} isAnimationActive={false}
            content={({ active, payload }: any) => active && payload?.length ? (
              <div className="rounded-lg border border-line2 px-3 py-1.5 text-[12px]" style={{ background: 'rgba(20,20,27,.97)' }}>{payload[0].payload.label}: <b>{payload[0].value}</b> calls</div>
            ) : null} />
          <Bar dataKey="count" radius={[3, 3, 0, 0]} isAnimationActive={false}>
            {data.map((d, i) => <Cell key={i} fill={highlight && highlight(d) ? STATUS.serious : color} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

interface Range { expected: number; low: number; high: number }
export interface BandPoint { t: number; basis: 'week' | 'day' | null; calls: Range | null; p95: Range | null; failureRate: Range | null }

/** Adds `usualCalls` (expected count per bucket) and `p95Normal` ([low, high]) from the server's band to chart points. */
export function withBand<T extends { t: number }>(points: T[], band: BandPoint[] | null | undefined): Array<T & { usualCalls: number | null; p95Normal: [number, number] | null }> {
  return points.map((p, i) => {
    const b = band?.[i];
    return { ...p, usualCalls: b?.calls ? b.calls.expected : null, p95Normal: b?.p95 ? [b.p95.low, b.p95.high] : null };
  });
}

/** Series entries for the normal range, present only when the server had enough history. */
export const usualSeries = (band: BandPoint[] | null | undefined) => band?.length ? {
  calls: { key: 'usualCalls', label: 'Usual for this hour', color: '#82829a', type: 'line' as const, dashed: true },
  p95: { key: 'p95Normal', label: 'Normal p95', color: SERIES[1], type: 'band' as const },
} : null;
