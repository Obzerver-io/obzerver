import type { ReactNode } from 'react';
import { CircleCheck, CircleAlert, OctagonAlert, CircleDot, Sparkles } from 'lucide-react';
import { askObzeri } from '../../lib/mode';

export type Tone = 'good' | 'warn' | 'bad' | 'neutral';

export const TONE_ICON: Record<Tone, typeof CircleCheck> = { good: CircleCheck, warn: CircleAlert, bad: OctagonAlert, neutral: CircleDot };

/** "3 minutes ago", "yesterday": times as people say them. */
export function agoText(ts: number | null | undefined): string {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60e3) return 'just now';
  const m = Math.round(d / 60e3);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(d / 3600e3);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const days = Math.round(d / 86400e3);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

/** One of the five questions, as a section heading. */
export function Question({ n, title, right, children, className = '' }: { n?: number; title: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card p-5 flex flex-col gap-3.5 ${className}`}>
      <div className="flex items-center gap-2.5">
        <h2 className="text-[16px] font-semibold tracking-tight">{title}</h2>
        {n != null && n > 0 && <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#22222d] text-ink2">{n}</span>}
        <div className="flex-1" />
        {right}
      </div>
      {children}
    </section>
  );
}

export function AskButton({ question, label = 'Ask Obzeri', className = 'btn btn-ghost h-7 px-2 text-[12px]' }: { question: string; label?: string; className?: string }) {
  return (
    <button className={className} title={`Ask Obzeri: ${question}`} onClick={(e) => { e.stopPropagation(); askObzeri(question); }}>
      <Sparkles size={13} className="text-brand" />{label}
    </button>
  );
}

/** A soft, friendly empty state. */
export function AllGood({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="tone-good rounded-xl px-4 py-5 flex items-center gap-3" style={{ background: 'var(--tone-bg)' }}>
      <CircleCheck size={22} style={{ color: 'var(--tone)' }} className="shrink-0" />
      <div><div className="font-medium text-[14px]">{title}</div>{children && <div className="text-ink2 text-[12.5px] mt-0.5">{children}</div>}</div>
    </div>
  );
}

export const RANGE_WORDS: Record<string, string> = { '15m': 'the last 15 minutes', '1h': 'the last hour', '6h': 'the last 6 hours', '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', custom: 'the selected time' };
