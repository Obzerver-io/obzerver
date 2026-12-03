import { useRef, useState, type ReactNode } from 'react';
import { ResponsiveContainer, ComposedChart, Area, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine } from 'recharts';
import { TrendingDown, TrendingUp, Minus } from 'lucide-react';

export interface RtSeries {
  key: string;
  label: string;
  color: string;
  kind: 'line' | 'area' | 'bar';
  /** Drawn quieter (thinner, translucent) — e.g. RSS behind the heap lines. */
  faint?: boolean;
}

const longTime = (t: number) => new Date(t).toLocaleString('en-US', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const pad = (n: number) => String(n).padStart(2, '0');
/** X-axis label: HH:mm, with MM/DD once the window spans more than a day. */
const axisLabel = (t: number, span: number) => {
  const d = new Date(t);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const md = `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return span <= 20 * 3600e3 ? hm : span <= 3 * 86400e3 ? `${md} ${hm}` : md;
};

/** A small vertical bar in the series colour, used in legends and tooltips. */
export const Tick = ({ color }: { color: string }) => <span className="inline-block w-[2px] h-[11px] rounded-full align-[-1px]" style={{ background: color }} />;

/** "Memory · WHAT THE HEAP HOLDS…" */
export function RtSection({ title, sub, children }: { title: string; sub: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-baseline gap-2.5 px-0.5">
        <h2 className="text-[15px] font-medium tracking-tight">{title}</h2>
        <span className="mono text-[10.5px] uppercase tracking-[.12em] text-mute">{sub}</span>
      </div>
      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">{children}</div>
    </section>
  );
}

/**
 * Change versus the previous window. `unit` 'pct' = relative change (+4%), 'pp' = percentage points
 * (+3.10pp) for values that are already percentages. `badWhen` colours the direction that is worse.
 */
export function Trend({ now, prev, unit, badWhen = 'up' }: { now: number | null | undefined; prev: number | null | undefined; unit: 'pct' | 'pp'; badWhen?: 'up' | 'down' }) {
  if (now == null || prev == null || (unit === 'pct' && !prev)) return null;
  const d = unit === 'pp' ? now - prev : ((now - prev) / prev) * 100;
  const flat = Math.abs(d) < (unit === 'pp' ? 0.05 : 0.5);
  const up = d > 0;
  const bad = !flat && (up ? badWhen === 'up' : badWhen === 'down');
  const Icon = flat ? Minus : up ? TrendingUp : TrendingDown;
  const text = unit === 'pp' ? `${up ? '+' : '−'}${Math.abs(d).toFixed(2)}pp` : `${up ? '+' : '−'}${Math.abs(d).toFixed(0)}%`;
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-ink2" title="Average over this window compared with the window of the same length before it">
      <Icon size={13} style={{ color: flat ? 'var(--color-mute)' : bad ? '#f0506e' : '#3fb68b' }} />
      {flat ? 'no change' : text} since last period
    </span>
  );
}

export function AvgBadge({ value, color, fmt }: { value: number | null | undefined; color: string; fmt: (v: number) => string }) {
  if (value == null) return null;
  return (
    <span className="inline-flex items-center gap-2 text-[12px] text-ink2">
      <Tick color={color} />AVG
      <span className="mono text-[11.5px] font-semibold px-1.5 py-[2px] rounded" style={{ background: '#2a2a33', color: '#e8e8ef' }}>{fmt(value)}</span>
    </span>
  );
}

export function RtCard({ title, trend, right, children }: { title: string; trend?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-line overflow-hidden" style={{ background: 'linear-gradient(180deg, #17171d 0%, #121217 100%)' }}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-5 py-2 min-h-[52px] border-b border-line">
        <div className="flex items-center gap-3 shrink-0"><span className="font-medium text-[14px] whitespace-nowrap">{title}</span>{trend}</div>
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 min-w-0 ml-auto">{right}</div>
      </div>
      <div className="px-3 pt-4 pb-2">{children}</div>
    </div>
  );
}

export const Legend = ({ series }: { series: RtSeries[] }) => (
  <>{series.map((s) => <span key={s.key} className="inline-flex items-center gap-1.5 text-[12px] text-ink2"><Tick color={s.color} />{s.label}</span>)}</>
);

function TipBox({ active, payload, label, series, fmt, pinned, hint, extra }: any) {
  if (!active || !payload?.length) return null;
  const row = payload[0].payload;
  return (
    <div className="mono rounded-md border border-[#2c2c36] px-3 py-2.5 text-[11.5px] shadow-2xl" style={{ background: 'rgba(17,17,22,.97)', minWidth: 200 }}>
      {(series as RtSeries[]).filter((s) => row[s.key] != null).map((s) => {
        const p = pinned?.[s.key];
        const d = p != null && row[s.key] != null ? row[s.key] - p : null;
        return (
          <div key={s.key} className="flex items-center gap-2 py-[2px]">
            <Tick color={s.color} />
            <span className="font-semibold text-ink">{s.label}: {fmt(row[s.key], s.key)}</span>
            {d != null && <span className="text-mute">({d >= 0 ? '+' : '−'}{fmt(Math.abs(d), s.key)} vs pin)</span>}
          </div>
        );
      })}
      {extra?.(row)}
      <div className="text-ink2 mt-1.5">{longTime(label)}</div>
      <div className="text-mute mt-2 pt-2 border-t border-[#24242c]">{pinned ? `Pinned ${longTime(pinned.t)} · shift+click to unpin` : hint}</div>
    </div>
  );
}

/**
 * Profiler chart: smooth lines/areas or paired bars, no axes, start and end time underneath, a tooltip
 * with every value. Click a point to see what ran there (when `onInspect` is given); shift+click pins a
 * point and the tooltip then shows the difference from it. `gcKey` draws GC pauses as ticks along the bottom.
 */
export function RuntimeChart({ data, series, fmt, yFmt, height = 240, yMax, onInspect, gcKey, extra, releases = [] }: {
  data: any[]; series: RtSeries[]; fmt: (v: number, key?: string) => string; yFmt?: (v: number) => string; height?: number; yMax?: number;
  /** Releases to mark: a dashed line with the version where each one first reported. */
  releases?: { t: number; version: string }[];
  onInspect?: (t: number) => void; gcKey?: string; extra?: (row: any) => ReactNode;
}) {
  const shift = useRef(false);
  const [pinned, setPinned] = useState<any | null>(null);
  if (!data.length) return <div className="flex items-center justify-center text-mute text-[12px]" style={{ height }}>No samples in this window</div>;
  const gcMax = gcKey ? Math.max(1, ...data.map((d) => d[gcKey] || 0)) : 1;
  const hasBars = series.some((s) => s.kind === 'bar');
  const span = data.length > 1 ? data[data.length - 1].t - data[0].t : 3600e3;
  // Snap each release to the bucket it falls in (bar charts use a category axis, which needs an exact bucket).
  const step = data.length > 1 ? data[1].t - data[0].t : span;
  const marks = releases.filter((r) => r.t >= data[0].t && r.t <= data[data.length - 1].t + step)
    .map((r) => ({ ...r, at: data.reduce((best, d) => (d.t <= r.t && d.t > best ? d.t : best), data[0].t) }));
  const releaseAt = (t: number) => marks.filter((m) => m.at === t);
  const hint = onInspect ? 'Click to see what ran here · shift+click to pin and compare' : 'Shift+click to pin and compare';
  return (
    <div className="relative select-none" onMouseDownCapture={(e) => { shift.current = e.shiftKey; }}>
      <div style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 8, right: 44, bottom: 0, left: 0 }} barGap={2} barCategoryGap="30%"
            onClick={(e: any) => {
              if (!e || e.activeLabel == null) return;
              const row = data.find((d) => d.t === e.activeLabel);
              if (shift.current) setPinned((p: any) => (p && p.t === e.activeLabel ? null : row));
              else onInspect?.(e.activeLabel);
            }}
            style={{ cursor: onInspect ? 'pointer' : 'default' }}>
            <defs>
              {series.filter((s) => s.kind === 'area' || s.kind === 'bar').map((s) => (
                <linearGradient key={s.key} id={`g-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity={s.kind === 'bar' ? 1 : 0.42} />
                  <stop offset="100%" stopColor={s.color} stopOpacity={s.kind === 'bar' ? 0.35 : 0.02} />
                </linearGradient>
              ))}
            </defs>
            <CartesianGrid vertical={false} stroke="#ffffff" strokeOpacity={0.045} strokeDasharray="2 6" />
            <XAxis dataKey="t" type={hasBars ? 'category' : 'number'} domain={['dataMin', 'dataMax']} scale={hasBars ? 'auto' : 'time'}
              tickFormatter={(t: number) => axisLabel(t, span)} tick={{ fill: '#6f6f7d', fontSize: 10.5, fontFamily: 'var(--font-mono)' }}
              tickLine={false} axisLine={{ stroke: '#2a2a35' }} minTickGap={44} tickMargin={6} />
            <YAxis yAxisId="v" width={64} tickLine={false} axisLine={false} tickCount={5} tick={{ fill: '#6f6f7d', fontSize: 10.5, fontFamily: 'var(--font-mono)' }}
              tickFormatter={(v: number) => (yFmt ?? fmt)(v)} domain={[0, yMax ?? 'auto']} allowDecimals />
            {gcKey && <YAxis yAxisId="gc" hide domain={[0, gcMax * 6]} />}
            <Tooltip content={<TipBox series={series} fmt={fmt} pinned={pinned} hint={hint} extra={(row: any) => (<>
              {releaseAt(row.t).map((m) => <div key={m.version} className="py-[2px]" style={{ color: '#ff6b9d' }}>Release {m.version} deployed {new Date(m.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</div>)}
              {extra?.(row)}
            </>)} />} cursor={{ stroke: '#ffffff', strokeOpacity: 0.18, strokeDasharray: '3 3' }} isAnimationActive={false} />
            {gcKey && <Bar yAxisId="gc" dataKey={gcKey} fill="#8a8a98" fillOpacity={0.55} barSize={1.5} isAnimationActive={false} />}
            {series.map((s) => s.kind === 'bar'
              ? <Bar key={s.key} yAxisId="v" dataKey={s.key} fill={`url(#g-${s.key})`} barSize={3} radius={[2, 2, 0, 0]} isAnimationActive={false} />
              : s.kind === 'area'
                ? <Area key={s.key} yAxisId="v" type="monotone" dataKey={s.key} stroke={s.color} strokeWidth={1.6} fill={`url(#g-${s.key})`} dot={false} activeDot={{ r: 4, fill: s.color, stroke: '#121217', strokeWidth: 2 }} isAnimationActive={false} connectNulls />
                : <Line key={s.key} yAxisId="v" type="monotone" dataKey={s.key} stroke={s.color} strokeOpacity={s.faint ? 0.55 : 1} strokeWidth={s.faint ? 1.3 : 1.6} dot={false} activeDot={{ r: 4, fill: s.color, stroke: '#121217', strokeWidth: 2 }} isAnimationActive={false} connectNulls />)}
            {marks.map((m) => (
              <ReferenceLine key={`${m.version}${m.t}`} yAxisId="v" x={m.at} stroke="#ff6b9d" strokeDasharray="3 3" strokeOpacity={0.85}
                label={{ value: m.version, position: 'insideTopLeft', fill: '#ff6b9d', fontSize: 10.5, fontFamily: 'var(--font-mono)' }} />
            ))}
            {pinned && <ReferenceLine yAxisId="v" x={pinned.t} stroke="#ff9cc0" strokeDasharray="4 3" strokeOpacity={0.8} />}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
