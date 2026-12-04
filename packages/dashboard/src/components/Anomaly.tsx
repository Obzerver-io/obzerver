// Anomalies found without rules (server: anomalies.ts): a row for the feed, and a banner for the page of the
// thing that is unusual (a route, a job, a query).
import { useNavigate } from 'react-router-dom';
import { Activity, Database, Gauge, Hourglass, Radar, TrendingDown, TrendingUp, Turtle } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num } from '../lib/format';
import { Ago, StateTag } from './ui';

export interface Anomaly {
  id: number; signal: 'latency' | 'errors' | 'traffic' | 'rate_limited' | 'query_latency' | 'pool_wait'; label: string; unit: string;
  target: 'http' | 'job' | 'query' | 'pool'; service: string; name: string; system: string | null; direction: 'up' | 'down';
  state: 'open' | 'closed'; started: number; opened: number; ended: number | null; value: number; peak: number; expected: number; low: number; high: number;
  ratio: number | null; basis: 'week' | 'day' | 'recent' | 'none'; basisText: string; samples: number; calls: number; version: string | null;
  detail: { load?: 'high' | 'normal'; loadMatched?: boolean; waits?: number; maxQueued?: number | null; failed?: number; limited?: number };
  title: string; summary: string; plain: string; action: string; link: string;
}

export const SIGNAL_ICON: Record<Anomaly['signal'], typeof Radar> = {
  latency: Turtle, errors: Activity, traffic: TrendingUp, rate_limited: Gauge, query_latency: Database, pool_wait: Hourglass,
};
const iconOf = (a: Anomaly) => (a.signal === 'traffic' && a.direction === 'down' ? TrendingDown : SIGNAL_ICON[a.signal]);
const tone = (a: Anomaly) => (a.state === 'closed' ? 'var(--color-mute)' : a.signal === 'errors' || a.signal === 'pool_wait' || (a.signal === 'traffic' && a.direction === 'down') ? '#ff8a8a' : '#ffb27a');

const fmt = (a: Anomaly, v: number) => (a.unit === 'ms' ? ms(v) : a.unit === '%' ? `${Math.round(v * 100) / 100}%` : num(Math.round(v)));
const lasted = (a: Anomaly) => { const m = Math.max(1, Math.round(((a.ended ?? Date.now()) - a.opened) / 60000)); return m >= 90 ? `${Math.round(m / 6) / 10} h` : `${m} min`; };

/** The page window around an anomaly: from 30 minutes before it started to 10 minutes after it ended (or now). */
export function anomalyWindow(a: Anomaly): string {
  const from = a.started - 30 * 60000;
  const to = Math.min(Date.now(), (a.ended ?? Date.now()) + 10 * 60000);
  return `from=${Math.round(from)}&to=${Math.round(to)}`;
}

export function AnomalyRow({ a, highlight }: { a: Anomaly; highlight?: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const Icon = iconOf(a);
  const go = () => { const l = link(a.link); nav(`${l.replace(/([?&])(from|to|range)=[^&]*/g, '$1').replace(/[?&]+$/, '')}${l.includes('?') ? '&' : '?'}${anomalyWindow(a)}`); };
  return (
    <button type="button" onClick={go} id={`anomaly-${a.id}`}
      className={`w-full text-left flex items-start gap-3 px-4 py-3 border-b border-line last:border-b-0 hover:bg-[#1b1b23] transition-colors ${highlight ? 'bg-[#1f1d16]' : ''}`}>
      <span className="mt-[2px] grid place-items-center w-7 h-7 rounded-lg shrink-0" style={{ background: 'rgba(255,255,255,.04)', color: tone(a) }}><Icon size={15} /></span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 flex-wrap">
          <span className="font-medium text-ink">{a.title}</span>
          <span className="pill text-[11px]">{a.service}</span>
          {a.state === 'open' ? <StateTag kind={a.signal === 'errors' || a.signal === 'pool_wait' ? 'crit' : 'serious'}>ongoing</StateTag> : <StateTag kind="neutral">over</StateTag>}
          {a.detail.load === 'high' && <StateTag kind="warn">under high traffic</StateTag>}
        </span>
        {(a.target === 'query' || a.target === 'pool') && <span className="block mono text-[11.5px] text-ink2 truncate mt-0.5">{a.name}</span>}
        <span className="block text-[12.5px] text-ink2 mt-1">
          <span className="mono" style={{ color: tone(a) }}>{fmt(a, a.direction === 'down' ? a.value : a.peak)}</span>
          {a.ratio != null && a.ratio >= 1.5 && <span className="text-mute"> ({a.ratio >= 10 ? Math.round(a.ratio) : a.ratio}× usual)</span>}
          {a.direction === 'down' && a.expected > 0 && <span className="text-mute"> ({Math.round((1 - a.value / a.expected) * 100)}% below usual)</span>}
          <span className="text-mute"> · usual {fmt(a, a.low)}–{fmt(a, a.high)}{a.expected ? `, typically ${fmt(a, a.expected)}` : ''}</span>
        </span>
        <span className="block text-[11.5px] text-mute mt-1">
          {a.state === 'open' ? <>since <Ago ts={a.opened} /></> : <>lasted {lasted(a)}, ended <Ago ts={a.ended} /></>}
          {a.version && <> · running {a.version}</>}
          {' · '}compared with {a.basisText}
          {a.detail.maxQueued != null && <> · up to {a.detail.maxQueued} calls queued</>}
        </span>
      </span>
    </button>
  );
}

/** Open (or, with `all`, recent) anomalies of one route, job or query, above its page. Nothing when there are none. */
export function AnomalyBanner({ target, service, name }: { target: Anomaly['target']; service: string; name: string }) {
  const win = useWin();
  const { data } = useApi<Anomaly[]>(`/api/anomalies${win.q({ target, name, service })}`, [win.tick, target, service, name]);
  const list = (data || []).filter((a) => a.service === service);
  if (!list.length) return null;
  return (
    <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'rgba(255,178,122,.35)', background: 'rgba(255,178,122,.05)' }}>
      <div className="px-4 pt-2.5 text-[11.5px] uppercase tracking-wide text-mute inline-flex items-center gap-1.5"><Radar size={12} />{list.some((a) => a.state === 'open') ? 'Unusual right now' : 'Unusual in this window'}</div>
      {list.map((a) => <AnomalyRow key={a.id} a={a} />)}
    </div>
  );
}
