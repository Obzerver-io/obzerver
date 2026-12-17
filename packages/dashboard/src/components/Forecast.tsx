// Forecasts (0.30.0, server: forecasts.ts): what is heading for a limit. A card per forming forecast with the trend
// it rests on and where it meets the limit, the ones that ended, what is watched (and what can't be forecast yet),
// and the accuracy record (Obzerver Plus).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bug, Check, Cpu, Database, EyeOff, Gem, HardDrive, Hourglass, Layers, ListOrdered, MemoryStick, Microscope, Rocket, Target, Wallet, X } from 'lucide-react';
import { FixWithAi } from './FixWithAi';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { Can } from '../lib/auth';
import { hasPlus } from '../lib/plus';
import { exactTime, ms, num } from '../lib/format';
import { Ago, Card, Empty, HoverTip, StateTag } from './ui';
import { toast } from './feedback';
import { PlusTag } from './PlusTag';

export type ForecastKind = 'memory' | 'pool' | 'slo' | 'capacity' | 'backlog' | 'llm_budget' | 'threadpool' | 'errors' | 'disk';
export interface Forecast {
  id: number; kind: ForecastKind; kindLabel: string; service: string; instance: string | null; name: string;
  state: 'forming' | 'came_true' | 'went_away' | 'dismissed'; started: number; formed: number | null; ended: number | null;
  eta: number; firstEta: number; inMs: number; inWords: string; value: number; limit: number; unit: string; slope: number;
  confidence: number; likely: boolean; title: string; what: string; plain: string; action: string; basis: string; outcome: string | null; anomalyId: number | null; link: string;
  points: Array<[number, number]>; line: [number, number, number, number] | null; extra: Record<string, unknown>;
  // 0.30.2
  etaLo: number; etaHi: number | null; rangeWords: string; firstLo: number | null; firstHi: number | null;
  release: { version: string; deployedAt: number; withRelease: boolean; previous: string | null; previousGrew: boolean | null } | null; releaseText: string | null;
}
export interface Coverage { at: number; watched: Record<ForecastKind, number>; waiting: Array<{ kind: ForecastKind; what: string; why: string }> }
export interface ForecastList { forming: Forecast[]; ended: Forecast[]; coverage: Coverage | null; historyDays: number }
interface Acc { cameTrue: number; wentAway: number; dismissed: number; hitRate: number | null; warnedAheadMs: number | null; etaOffMs: number | null; inRange?: number | null }
export interface Accuracy extends Acc { days: number; kinds: Record<ForecastKind, Acc> }

export const KIND_ICON: Record<ForecastKind, typeof MemoryStick> = { memory: MemoryStick, pool: Hourglass, slo: Target, capacity: Cpu, backlog: Layers, llm_budget: Wallet, threadpool: ListOrdered, errors: Bug, disk: HardDrive };
const KIND_WORD: Record<ForecastKind, string> = { memory: 'Memory', pool: 'Connection pools', slo: 'SLO budgets', capacity: 'CPU capacity', backlog: 'Job queues', llm_budget: 'LLM budgets', threadpool: '.NET thread pools', errors: 'Errors', disk: "Obzerver's disk" };

const fmt = (f: Pick<Forecast, 'unit'>, v: number) => (f.unit === 'ms' ? ms(v) : f.unit === '%' ? `${Math.round(v * 10) / 10}%` : f.unit === 'MB' ? `${num(Math.round(v))} MB`
  : f.unit === '$' ? `$${v >= 100 ? num(Math.round(v)) : v.toFixed(2)}` : f.unit === 'min' ? `${Math.round(v * 10) / 10} min`
  : f.unit === '/h' ? `${Math.round(v)}/h` : f.unit === 'GB' ? `${Math.round(v * 10) / 10} GB` : f.unit === 'items' ? `${Math.round(v)}` : num(v));
const dur = (m: number | null) => {
  if (m == null) return '—';
  const min = Math.round(m / 60000);
  return min < 60 ? `${Math.max(1, min)} min` : min < 48 * 60 ? `${Math.round(min / 6) / 10} h` : `${Math.round(min / 1440)} days`;
};

/** Axis labels: hours and minutes (with the day when the chart spans days). */
const tick = (t: number, span: number) => {
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return span > 36 * 3600e3 ? `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hm}` : hm;
};

/** The trend it was fitted on, the line to the limit, the limit, and now. */
function ProjectionChart({ f }: { f: Forecast }) {
  const W = 640, H = 150, P = { l: 52, r: 14, t: 12, b: 22 };
  const pts = f.points;
  if (!pts.length || !f.line) return null;
  const now = Date.now();
  const late = f.state === 'forming' && f.etaHi != null ? f.etaHi : f.eta;
  const t0 = Math.min(pts[0][0], f.line[0]), t1 = Math.max(late, now) + (Math.max(late, now) - t0) * 0.08;
  const vs = [...pts.map((p) => p[1]), f.line[1], f.line[3], f.limit];
  const lo = Math.min(0, ...vs), hi = Math.max(...vs) * 1.08 || 1;
  const x = (t: number) => P.l + ((t - t0) / (t1 - t0)) * (W - P.l - P.r);
  const y = (v: number) => H - P.b - ((v - lo) / (hi - lo)) * (H - P.t - P.b);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const span = t1 - t0;
  const ticks = Array.from({ length: 5 }, (_, i) => t0 + (span * i) / 4);
  const color = f.likely ? '#ff8a8a' : '#ffb27a';
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[150px]" role="img" aria-label={`${f.kindLabel}: trend and projection to the limit`}>
      {[0, 0.5, 1].map((k) => { const v = lo + (hi - lo) * k; return <g key={k}><line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} stroke="#23232e" /><text x={P.l - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="#7d7d92">{fmt(f, v)}</text></g>; })}
      {ticks.map((t) => <text key={t} x={x(t)} y={H - 6} textAnchor="middle" fontSize="10" fill="#7d7d92">{tick(t, span)}</text>)}
      <line x1={P.l} x2={W - P.r} y1={y(f.limit)} y2={y(f.limit)} stroke="#ff5c7a" strokeDasharray="5 4" strokeWidth="1.2" />
      <text x={W - P.r} y={y(f.limit) - 5} textAnchor="end" fontSize="10.5" fill="#ff7a92">limit {fmt(f, f.limit)}</text>
      <path d={path} fill="none" stroke="#c9c9d6" strokeWidth="1.6" />
      {f.state === 'forming' && (() => {
        // 0.30.2: the cone from now to the earliest and latest it could get there.
        const [a, va, b, vb] = f.line!;
        const vNow = b === a ? va : va + ((vb - va) * (now - a)) / (b - a);
        const hi = f.etaHi ?? t1;
        return <polygon points={`${x(now)},${y(vNow)} ${x(f.etaLo)},${y(f.limit)} ${x(hi)},${y(f.limit)}`} fill={color} opacity=".13" />;
      })()}
      <line x1={x(f.line[0])} y1={y(f.line[1])} x2={x(f.line[2])} y2={y(f.line[3])} stroke={color} strokeWidth="1.6" strokeDasharray="6 4" />
      {f.state === 'forming' && <>
        <line x1={x(f.etaLo)} x2={Math.max(x(f.etaLo) + 6, x(f.etaHi ?? t1))} y1={y(f.limit)} y2={y(f.limit)} stroke={color} strokeWidth="5" strokeLinecap="round" />
        <text x={(x(f.etaLo) + x(f.etaHi ?? t1)) / 2} y={y(f.limit) + 15} textAnchor="middle" fontSize="10.5" fill={color}>in {f.rangeWords}</text>
      </>}
      {now >= t0 && now <= t1 && <><line x1={x(now)} x2={x(now)} y1={P.t} y2={H - P.b} stroke="#3a3a4a" /><text x={x(now) + 4} y={H - P.b - 5} fontSize="10" fill="#9a9aae">now</text></>}
      {f.state === 'forming' && <circle cx={x(f.eta)} cy={y(f.limit)} r="4" fill={color} />}
    </svg>
  );
}

function Confidence({ f }: { f: Forecast }) {
  return (
    <HoverTip tip={`${Math.round(f.confidence * 100)}% sure: how steady the trend is, how well the line fits, how much history it rests on, and how far ahead it projects.`}>
      <StateTag kind={f.likely ? 'serious' : 'warn'}>{f.likely ? 'Likely' : 'Possible'} · {Math.round(f.confidence * 100)}%</StateTag>
    </HoverTip>
  );
}

/** 0.31.4: the kinds a forecast investigation has questions for. */
export const INVESTIGABLE: ForecastKind[] = ['memory', 'threadpool', 'pool', 'backlog', 'llm_budget', 'errors'];

export function ForecastCard({ f, focus, onChanged }: { f: Forecast; focus?: boolean; onChanged?: () => void }) {
  const link = useLinkQS();
  // 0.31.4: the likely cause on the card itself, and Fix with AI when it points at a route or a job.
  const canInvestigate = f.state === 'forming' && INVESTIGABLE.includes(f.kind);
  const inv = useApi<{ conclusion: { text: string; confidence: 'high' | 'medium' } | null; fixPrompt: string | null }>(canInvestigate ? `/api/forecasts/${f.id}/investigation` : null, [f.id, f.eta]);
  const Icon = KIND_ICON[f.kind];
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    setBusy(true);
    try { await api(`/api/forecasts/${f.id}/dismiss`, { method: 'POST' }); toast.success('Dismissed for 24 hours'); onChanged?.(); }
    catch (e) { toast.error((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div id={`forecast-${f.id}`} className={`rounded-xl border bg-panel ${focus ? 'border-brand/70' : 'border-line'} p-4 flex flex-col gap-3`}>
      <div className="flex items-start gap-3">
        <span className="mt-[2px] shrink-0 grid place-items-center size-8 rounded-lg" style={{ background: f.likely ? 'rgba(255,138,138,.12)' : 'rgba(255,178,122,.12)', color: f.likely ? '#ff8a8a' : '#ffb27a' }}><Icon size={16} /></span>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">{f.title}</div>
          <div className="text-mute text-[12px] mt-0.5">{f.kindLabel} · {f.service}{f.instance && f.instance !== f.service ? ` · ${f.instance}` : ''} · forming since <Ago ts={f.formed} /></div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Confidence f={f} />
          <HoverTip tip={f.etaHi == null ? `From ${exactTime(f.etaLo)}; it may not get there at the slowest plausible rate` : `Between ${exactTime(f.etaLo)} and ${exactTime(f.etaHi)} (most likely ${exactTime(f.eta)})`}><span className="pill tabular-nums">in {f.rangeWords}</span></HoverTip>
        </div>
      </div>
      {f.releaseText && (
        <Link to={link(`/releases?service=${encodeURIComponent(f.service)}`)} className={`flex items-center gap-2 text-[12.5px] rounded-lg border px-3 py-2 hover:bg-[#1b1b25] ${f.release?.withRelease ? 'border-[rgba(255,178,122,.35)] text-ink' : 'border-line text-ink2'}`}>
          <Rocket size={13} className={f.release?.withRelease ? 'text-[#ffb27a] shrink-0' : 'text-mute shrink-0'} />
          <span>{f.release?.withRelease && <b className="font-semibold">Started with {f.release.version}. </b>}{f.releaseText}</span>
        </Link>
      )}
      <ProjectionChart f={f} />
      <div className="grid gap-x-8 gap-y-3 @2xl:grid-cols-[1fr_1fr] text-[12.5px] leading-relaxed mb-1">
        <div><div className="text-mute text-[11px] uppercase tracking-wide mb-1">Why</div><div className="text-ink2">{f.basis}</div></div>
        <div><div className="text-mute text-[11px] uppercase tracking-wide mb-1">What to do</div><div className="text-ink2">{f.action}</div></div>
      </div>
      {inv.data?.conclusion && (
        <div className="flex items-start gap-2 text-[12.5px] rounded-lg border px-3 py-2" style={{ borderColor: `color-mix(in srgb, ${inv.data.conclusion.confidence === 'high' ? '#5fd38a' : '#f0b45a'} 30%, transparent)`, background: `color-mix(in srgb, ${inv.data.conclusion.confidence === 'high' ? '#5fd38a' : '#f0b45a'} 7%, transparent)` }}>
          <Microscope size={13} className="shrink-0 mt-[2px]" style={{ color: inv.data.conclusion.confidence === 'high' ? '#5fd38a' : '#f0b45a' }} />
          <span className="text-ink"><b className="font-semibold">{inv.data.conclusion.confidence === 'high' ? 'Cause' : 'Likely cause'}:</b> {inv.data.conclusion.text}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canInvestigate && <Link className="btn h-7" to={link(`/forecasts/${f.id}/investigate`)}><Microscope size={13} />Investigate</Link>}
        {inv.data?.fixPrompt && <FixWithAi prompt={inv.data.fixPrompt} small />}
        <Link className="btn h-7" to={link(f.link)}>{f.kind === 'memory' || f.kind === 'capacity' || f.kind === 'threadpool' ? 'Open the profiler' : f.kind === 'pool' ? 'Open queries' : f.kind === 'backlog' ? 'Open jobs' : f.kind === 'llm_budget' ? 'See who spends it' : f.kind === 'errors' ? 'Open the error' : f.kind === 'disk' ? 'Data retention' : 'Open SLOs'}</Link>
        {f.anomalyId != null && <Link className="btn h-7" to={link(`/anomalies?id=${f.anomalyId}`)}>The anomaly it became</Link>}
        <Can perm="data.triage"><button type="button" className="btn btn-ghost h-7 ml-auto" disabled={busy} onClick={dismiss} title="Hide it for 24 hours (counted as dismissed in the accuracy record)"><EyeOff size={13} />Dismiss</button></Can>
      </div>
    </div>
  );
}

const OUTCOME: Record<Exclude<Forecast['state'], 'forming'>, { label: string; kind: 'serious' | 'neutral' | 'good'; Icon: typeof Check }> = {
  came_true: { label: 'Came true', kind: 'serious', Icon: Check },
  went_away: { label: 'Went away', kind: 'neutral', Icon: X },
  dismissed: { label: 'Dismissed', kind: 'neutral', Icon: EyeOff },
};

export function EndedForecasts({ list, days, plus }: { list: Forecast[]; days: number; plus: boolean }) {
  const link = useLinkQS();
  if (!list.length) return null;
  return (
    <Card title={`Ended · ${list.length}`} sub={plus ? `the last ${days} days` : `the last ${days} days · older ones and the accuracy record are part of Obzerver Plus`} pad={false}>
      <div className="divide-y divide-line">
        {list.map((f) => {
          const o = OUTCOME[f.state as keyof typeof OUTCOME];
          const Icon = KIND_ICON[f.kind];
          const ahead = f.state === 'came_true' && f.formed && f.ended ? f.ended - f.formed : null;
          return (
            <div key={f.id} className="flex items-start gap-3 px-4 py-2.5 text-[12.5px]">
              <Icon size={14} className="text-mute mt-[3px] shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{f.what}</div>
                <div className="text-mute text-[11.5px]">{f.outcome}{ahead ? ` Warned ${dur(ahead)} ahead.` : ''}{f.state === 'came_true' && f.firstLo != null && f.ended && f.formed ? (f.ended >= f.firstLo - 15 * 60000 && (f.firstHi == null || f.ended <= f.firstHi + 15 * 60000) ? ' Within the range it gave.' : ` Outside the range it gave (${dur(f.firstLo - f.formed)}–${f.firstHi ? dur(f.firstHi - f.formed) : 'later'}).`) : ''}{f.releaseText && f.release?.withRelease ? ` Started with ${f.release.version}.` : ''}{f.anomalyId != null && <> · <Link className="underline underline-offset-2" to={link(`/anomalies?id=${f.anomalyId}`)}>anomaly</Link></>}</div>
              </div>
              <StateTag kind={o.kind}>{o.label}</StateTag>
              <span className="text-mute text-[11.5px] w-[84px] text-right shrink-0"><Ago ts={f.ended} /></span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function Watched({ c }: { c: Coverage | null }) {
  if (!c) return null;
  const kinds = Object.keys(KIND_WORD) as ForecastKind[];
  return (
    <Card title="What is watched" sub={<>checked every 5 minutes · last <Ago ts={c.at} /></>}>
      <div className="flex flex-wrap gap-2 mb-3">
        {kinds.map((k) => { const Icon = KIND_ICON[k]; return <span key={k} className="pill"><Icon size={11} />{KIND_WORD[k]} · {c.watched[k]}</span>; })}
      </div>
      {c.waiting.length ? (
        <>
          <div className="text-[12px] text-mute mb-1.5">Not enough to say yet (a forecast needs a steady trend and enough history; it says nothing rather than guess):</div>
          <ul className="flex flex-col gap-1 text-[12px]">
            {c.waiting.slice(0, 12).map((w, i) => { const Icon = KIND_ICON[w.kind]; return <li key={i} className="flex gap-2"><Icon size={12} className="text-mute mt-[3px] shrink-0" /><span><span className="text-ink2">{w.what}</span><span className="text-mute">: {w.why}</span></span></li>; })}
            {c.waiting.length > 12 && <li className="text-mute">and {c.waiting.length - 12} more</li>}
          </ul>
        </>
      ) : <div className="text-[12px] text-mute">Everything watched has enough data to forecast.</div>}
    </Card>
  );
}

function AccuracyPlus() {
  const { tick } = useWin();
  const { data } = useApi<Accuracy>('/api/forecasts/accuracy?days=30', [tick]);
  if (!data) return null;
  const kinds = (Object.keys(KIND_WORD) as ForecastKind[]).filter((k) => data.kinds[k].cameTrue + data.kinds[k].wentAway + data.kinds[k].dismissed > 0);
  return (
    <Card title={<span className="inline-flex items-center gap-2">How accurate forecasts are<PlusTag /></span>} sub={`the last ${data.days} days`}>
      {data.cameTrue + data.wentAway + data.dismissed === 0 ? <div className="text-[12.5px] text-mute">No forecast has ended yet. Each one that comes true or goes away is counted here.</div> : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 @2xl:grid-cols-4 gap-3">
            <Stat label="Came true" value={data.hitRate == null ? '—' : `${data.hitRate}%`} sub={`${data.cameTrue} of ${data.cameTrue + data.wentAway} that ended on their own`} />
            <Stat label="False alarms" value={num(data.wentAway)} sub="the trend stopped before the limit" />
            <Stat label="Warned ahead" value={dur(data.warnedAheadMs)} sub="median, from forming to happening" />
            <Stat label="Within its range" value={data.inRange == null ? '—' : `${data.inRange}%`} sub={data.etaOffMs == null ? 'came true inside the range it first gave' : `median miss of the first estimate ±${dur(data.etaOffMs)}`} />
          </div>
          {kinds.length > 0 && (
            <table className="w-full text-[12px]">
              <thead className="text-mute text-left"><tr><th className="font-normal py-1">Kind</th><th className="font-normal">Came true</th><th className="font-normal">Went away</th><th className="font-normal">Dismissed</th><th className="font-normal">Warned ahead</th></tr></thead>
              <tbody>{kinds.map((k) => { const a = data.kinds[k]; return <tr key={k} className="border-t border-line"><td className="py-1.5">{KIND_WORD[k]}</td><td>{a.cameTrue}{a.hitRate != null ? ` (${a.hitRate}%)` : ''}</td><td>{a.wentAway}</td><td>{a.dismissed}</td><td>{dur(a.warnedAheadMs)}</td></tr>; })}</tbody>
            </table>
          )}
        </div>
      )}
    </Card>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className="rounded-lg border border-line px-3 py-2"><div className="text-mute text-[11px]">{label}</div><div className="text-[18px] font-semibold tabular-nums">{value}</div><div className="text-mute text-[11px]">{sub}</div></div>;
}

function AccuracyLocked() {
  const link = useLinkQS();
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Gem size={14} className="text-[#ff7aa6]" />How accurate forecasts are<PlusTag /></span>}>
      <div className="flex flex-col gap-2.5 text-[12.5px] max-w-[720px] opacity-90">
        <div className="text-ink2">Obzerver Plus keeps every forecast for 90 days and shows how often they came true, how far ahead they warned, and how close the first estimate was, per kind. That is how you know when to trust one.</div>
        <div><Link className="btn btn-primary inline-flex" to={link('/settings?tab=plus')}><Gem size={13} />See Obzerver Plus</Link></div>
      </div>
    </Card>
  );
}

/** The Forming tab of the Anomalies page. */
export function FormingTab({ focus }: { focus: number | null }) {
  const { tick, meta } = useWin();
  const plus = hasPlus(meta, 'forecasts');
  const { data, error, reload } = useApi<ForecastList>(plus ? '/api/forecasts/history?days=90' : '/api/forecasts', [tick]);
  if (error) return <Card><div className="text-[12.5px] text-mute">{String((error as Error).message ?? error)}</div></Card>;
  if (!data) return null;
  return (
    <div className="flex flex-col gap-3">
      {data.forming.length ? (
        <>
          <div className="text-[12.5px] font-semibold">Forming · {data.forming.length} <span className="text-mute font-normal">soonest first</span></div>
          {/* 0.30.4: two columns on wide screens, instead of one card across the whole page. */}
          <div className="grid gap-3 grid-cols-1 xl:grid-cols-2 items-start">
            {data.forming.map((f) => <ForecastCard key={f.id} f={f} focus={focus === f.id} onChanged={reload} />)}
          </div>
        </>
      ) : (
        <Card><Empty title="Nothing is heading for a limit" icon={<Database size={18} />}>
          Memory, connection pools, job queues, .NET thread pools, growing errors, SLO and LLM budgets, disk and CPU are checked every 5 minutes. A forecast shows up here when one of them climbs steadily toward its limit, with when and how sure.
        </Empty></Card>
      )}
      {plus ? <AccuracyPlus /> : <AccuracyLocked />}
      <EndedForecasts list={data.ended} days={data.historyDays} plus={plus} />
      <Watched c={data.coverage} />
    </div>
  );
}
