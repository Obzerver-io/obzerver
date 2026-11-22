import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Lock, TriangleAlert, Gauge as GaugeIcon, ArrowRight } from 'lucide-react';
import { useLinkQS, useWin, type PlanFeature, type UsageState } from '../lib/ctx';

export const FEATURE_INFO: Record<PlanFeature, { label: string; from: string; what: string }> = {
  logs: { label: 'Logs', from: 'Pro', what: 'Every log line your apps write, searchable and linked to the request that wrote it.' },
  alerts: { label: 'Alerts', from: 'Pro', what: 'Rules that watch error rates, latency, silence and more, and tell you by email, Slack or webhook.' },
  slos: { label: 'SLOs', from: 'Scale', what: 'Service level objectives with error budgets and burn-rate alerts.' },
};

/** Events, short: 1.2M, 300k. */
export function events(n: number | null | undefined): string {
  if (n == null) return '—';
  const f = (v: number, u: string) => `${+v.toFixed(v < 10 && v % 1 ? 1 : v < 100 && v % 1 ? 1 : 0)}${u}`;
  if (n >= 1e9) return f(n / 1e9, 'B');
  if (n >= 1e6) return f(n / 1e6, 'M');
  if (n >= 1e3) return f(n / 1e3, 'k');
  return String(Math.round(n));
}

/** Share of the allowance: whole percent, "<1%" for a little. */
export const pctText = (p: number | null | undefined) => p == null ? '—' : p > 0 && p < 1 ? '<1%' : `${Math.floor(p)}%`;

/** Whether the plan includes a feature (true until /api/meta has loaded, and on servers before 0.12). */
export function useFeature(f: PlanFeature): boolean {
  const { meta } = useWin();
  return meta?.usage ? meta.usage.features[f] : true;
}

/** Shows the page, or what the feature is and which plan has it. */
export function FeatureGate({ feature, children }: { feature: PlanFeature; children: ReactNode }) {
  const { meta } = useWin();
  const link = useLinkQS();
  if (!meta?.usage || meta.usage.features[feature]) return <>{children}</>;
  const f = FEATURE_INFO[feature];
  return (
    <div className="max-w-[560px] mx-auto mt-16 card p-7 flex flex-col items-center text-center gap-3">
      <span className="w-11 h-11 rounded-xl grid place-items-center bg-[#1d1d27]"><Lock size={20} className="text-mute" /></span>
      <h1 className="text-[19px] font-semibold tracking-tight">{f.label} aren't in the {meta.usage.name} plan</h1>
      <p className="text-ink2 text-[13.5px] leading-relaxed">{f.what} They come with <b className="text-ink">{f.from}</b> and up.</p>
      <Link to={link('/usage')} className="btn btn-primary h-9 mt-1">See plans <ArrowRight size={14} /></Link>
    </div>
  );
}

export const STATE_TEXT: Record<UsageState, { label: string; tone: 'good' | 'warn' | 'serious' | 'crit' | 'neutral' }> = {
  unlimited: { label: 'No limit', tone: 'neutral' },
  ok: { label: 'Within allowance', tone: 'good' },
  paced: { label: 'Paced today', tone: 'warn' },
  reduced: { label: 'Reduced detail', tone: 'serious' },
  refused: { label: 'Refusing new data', tone: 'crit' },
  overage: { label: 'In overage', tone: 'warn' },
  paused: { label: 'Overage paused', tone: 'serious' },
};

/** A thin line over every page when the plan is holding data back. */
export function UsageBanner() {
  const { meta } = useWin();
  const link = useLinkQS();
  const u = meta?.usage;
  if (!u || !['paced', 'reduced', 'refused', 'paused'].includes(u.state)) return null;
  const crit = u.state === 'refused';
  return (
    <Link to={link('/usage')} className={`flex items-center gap-2 px-5 h-9 text-[12.5px] border-b border-line ${crit ? 'bg-[rgba(208,59,59,.14)]' : 'bg-[rgba(250,178,25,.09)]'} hover:brightness-125`}>
      <TriangleAlert size={14} style={{ color: crit ? '#f07070' : '#fab219' }} />
      <b className="font-medium">{STATE_TEXT[u.state].label}</b>
      <span className="text-ink2 truncate">{u.reason}</span>
      <span className="ml-auto flex items-center gap-1 text-ink2 shrink-0"><GaugeIcon size={13} />Usage</span>
    </Link>
  );
}

/** Used vs allowance, with the notification thresholds as ticks. */
export function UsageBar({ used, included, thresholds = [], height = 10 }: { used: number; included: number | null; thresholds?: number[]; height?: number }) {
  if (!included) return null;
  const pct = (used / included) * 100;
  // The bar shows up to 2× the allowance on Free's scale only when it is past 100%.
  const scale = Math.max(100, Math.ceil(pct / 50) * 50);
  const color = pct >= 100 ? '#ec835a' : pct >= 80 ? '#fab219' : '#3ccf7a';
  return (
    <div className="relative w-full rounded-full bg-[#1d1d27]" style={{ height }} role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Events used this month">
      <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, (pct / scale) * 100)}%`, background: color }} />
      {scale > 100 && <div className="absolute -inset-y-1 w-[2px] bg-ink" style={{ left: `${(100 / scale) * 100}%` }} title="Allowance" />}
      {thresholds.filter((t) => t <= scale).map((t) => (
        <div key={t} className="absolute -bottom-1 w-[2px] h-[4px] bg-mute" style={{ left: `calc(${(t / scale) * 100}% - 1px)` }} title={`Notify at ${t}%`} />
      ))}
    </div>
  );
}
