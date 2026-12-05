// Anomalies found without rules (server: anomalies.ts): a row for the feed, and a banner for the page of the
// thing that is unusual (a route, a job, a query).
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronRight, Microscope, Activity, Cpu, Database, Gauge, Hourglass, MemoryStick, Radar, Timer, TrendingDown, TrendingUp, Turtle } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num } from '../lib/format';
import { Ago, StateTag } from './ui';
import { EvidencePanel } from './Investigate';

export interface Anomaly {
  id: number; signal: 'latency' | 'errors' | 'traffic' | 'rate_limited' | 'query_latency' | 'pool_wait' | 'cpu' | 'event_loop' | 'memory'; label: string; unit: string;
  target: 'http' | 'job' | 'query' | 'pool' | 'service'; service: string; name: string; system: string | null; direction: 'up' | 'down';
  state: 'open' | 'closed'; started: number; opened: number; ended: number | null; value: number; peak: number; expected: number; low: number; high: number;
  ratio: number | null; basis: 'week' | 'day' | 'recent' | 'none'; basisText: string; samples: number; calls: number; version: string | null;
  detail: { load?: 'high' | 'normal'; loadMatched?: boolean; waits?: number; maxQueued?: number | null; failed?: number; limited?: number };
  title: string; summary: string; plain: string; action: string; link: string;
}

export const SIGNAL_ICON: Record<Anomaly['signal'], typeof Radar> = {
  latency: Turtle, errors: Activity, traffic: TrendingUp, rate_limited: Gauge, query_latency: Database, pool_wait: Hourglass,
  cpu: Cpu, event_loop: Timer, memory: MemoryStick,
};
const iconOf = (a: Anomaly) => (a.signal === 'traffic' && a.direction === 'down' ? TrendingDown : SIGNAL_ICON[a.signal]);
const tone = (a: Anomaly) => (a.state === 'closed' ? 'var(--color-mute)' : a.signal === 'errors' || a.signal === 'pool_wait' || a.signal === 'event_loop' || (a.signal === 'traffic' && a.direction === 'down') ? '#ff8a8a' : '#ffb27a');

const fmt = (a: Anomaly, v: number) => (a.unit === 'ms' ? ms(v) : a.unit === '%' || a.unit === 'cpu%' ? `${Math.round(v * 100) / 100}%` : a.unit === 'MB' ? `${num(Math.round(v))} MB` : num(Math.round(v)));
const lasted = (a: Anomaly) => { const m = Math.max(1, Math.round(((a.ended ?? Date.now()) - a.opened) / 60000)); return m >= 90 ? `${Math.round(m / 6) / 10} h` : `${m} min`; };

/** The page window around an anomaly: from 30 minutes before it started to 10 minutes after it ended (or now). */
export function anomalyWindow(a: Anomaly): string {
  const from = a.started - 30 * 60000;
  const to = Math.min(Date.now(), (a.ended ?? Date.now()) + 10 * 60000);
  return `from=${Math.round(from)}&to=${Math.round(to)}`;
}

export function AnomalyRow({ a, highlight, children }: { a: Anomaly; highlight?: boolean; children?: ReactNode }) {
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
        {children}
      </span>
    </button>
  );
}

/** Open (or, with `all`, recent) anomalies of one route, job or query, above its page. Nothing when there are none. */
export function AnomalyBanner({ target, service, name }: { target: Anomaly['target']; service: string; name: string }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const { data } = useApi<AnomalyGroup[]>(`/api/anomalies/groups${win.q()}`, [win.tick]);
  const hits = (data || []).flatMap((g) => g.members.filter((m) => m.target === target && m.service === service && m.name === name).map((m) => ({ m, g })));
  if (!hits.length) return null;
  return (
    <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'rgba(255,178,122,.35)', background: 'rgba(255,178,122,.05)' }}>
      <div className="px-4 pt-2.5 text-[11.5px] uppercase tracking-wide text-mute inline-flex items-center gap-1.5"><Radar size={12} />{hits.some(({ m }) => m.state === 'open') ? 'Unusual right now' : 'Unusual in this window'}</div>
      {hits.map(({ m, g }) => (
        <AnomalyRow key={m.id} a={m}>
          {g.members.length > 1 && (
            <span role="link" tabIndex={0} onClick={(e) => { e.stopPropagation(); nav(link(`/anomalies?id=${m.id}`)); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); nav(link(`/anomalies?id=${m.id}`)); } }}
              className="block mt-1.5 text-[12px] text-ink2 hover:text-ink">
              Part of {g.members.length} anomalies together{g.first === m.id ? ', and it started first' : <>, which started with <b className="font-medium">{g.members.find((x) => x.id === g.first)?.title}</b></>} →
            </span>
          )}
        </AnomalyRow>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- groups (0.21.1)

export interface GroupMember extends Anomaly { lagMs: number; groupId: number | null; links: { id: number; kind: 'query' | 'pool' | 'calls' | 'app'; why: string }[] }
export interface AnomalyGroup {
  id: number; state: 'open' | 'closed'; started: number; opened: number; ended: number | null; services: string[];
  members: GroupMember[]; first: number; title: string; plain: string; action: string; link: string;
}

const WHAT: Record<Anomaly['signal'], string> = {
  latency: 'slower', errors: 'failing', traffic: 'traffic', rate_limited: '429s', query_latency: 'slower', pool_wait: 'waits', cpu: 'CPU', event_loop: 'event loop', memory: 'memory',
};
/** "GET /invoices · slower", "billing · CPU": the thing, and what happened to it. */
const shortLabel = (m: Anomaly) => {
  const what = m.signal === 'traffic' ? (m.direction === 'up' ? 'traffic up' : 'traffic down') : WHAT[m.signal];
  return `${m.target === 'query' ? 'query' : m.target === 'pool' ? m.name : m.target === 'service' ? m.service : m.name} · ${what}`;
};
const lagText = (ms: number) => (ms < 60000 ? 'same minute' : ms < 3600e3 ? `+${Math.round(ms / 60000)} min` : `+${Math.round(ms / 360000) / 10} h`);

/** Several anomalies that became unusual together: what started first, the order, and what ties each to the others. */
export function AnomalyGroupCard({ g, focus }: { g: AnomalyGroup; focus?: number | null }) {
  const [open, setOpen] = useState(false);
  const investigate = (
    <div className="border-t border-line">
      <button type="button" onClick={() => setOpen((x) => !x)} className="w-full flex items-center gap-2 px-4 py-2.5 text-[12.5px] text-ink2 hover:text-ink hover:bg-[#1b1b23]">
        <Microscope size={13} />{open ? 'Hide the evidence' : 'Investigate: the evidence for why'}{open ? <ChevronDown size={13} className="ml-auto" /> : <ChevronRight size={13} className="ml-auto" />}
      </button>
      {open && <EvidencePanel groupId={g.id} />}
    </div>
  );
  if (g.members.length === 1) return <section className="card overflow-hidden"><AnomalyRow a={g.members[0]} highlight={g.members[0].id === focus} />{investigate}</section>;
  const end = g.ended ?? Date.now();
  const span = Math.max(60000, end - g.started);
  const byId = new Map(g.members.map((m) => [m.id, m]));
  const pos = (t: number) => `${Math.min(100, Math.max(0, ((t - g.started) / span) * 100))}%`;
  return (
    <section className="card overflow-hidden" id={`anomaly-group-${g.id}`}>
      <div className="px-4 pt-3 pb-2 flex items-start gap-3">
        <span className="mt-[2px] grid place-items-center w-7 h-7 rounded-lg shrink-0" style={{ background: 'rgba(255,178,122,.10)', color: g.state === 'open' ? '#ffb27a' : 'var(--color-mute)' }}><Radar size={15} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-ink">{g.title}</span>
            {g.state === 'open' ? <StateTag kind="serious">ongoing</StateTag> : <StateTag kind="neutral">over</StateTag>}
            <span className="text-[11.5px] text-mute">{g.state === 'open' ? <>since <Ago ts={g.opened} /></> : <>ended <Ago ts={g.ended} /></>}</span>
          </div>
          <div className="text-[12.5px] text-ink2 mt-1">{g.plain}</div>
        </div>
      </div>
      {/* When each one started and how long it lasted, on the group's own clock. */}
      <div className="px-4 pb-3">
        <div className="rounded-lg border border-line bg-[#15151b] px-3 py-2.5">
          {g.members.map((m) => {
            const Icon = iconOf(m);
            return (
              <div key={m.id} className="grid grid-cols-[minmax(0,220px)_1fr_auto] items-center gap-3 py-[3px] text-[12px]">
                <span className="flex items-center gap-1.5 min-w-0 text-ink2"><Icon size={12} style={{ color: tone(m) }} className="shrink-0" /><span className={`truncate ${m.target === 'query' || m.target === 'pool' ? 'mono text-[11.5px]' : ''}`} title={m.title}>{shortLabel(m)}</span></span>
                <span className="relative h-[7px] rounded-full bg-[#202029]">
                  <span className="absolute top-0 h-full rounded-full" style={{ left: pos(m.started), width: `calc(${pos(m.ended ?? end)} - ${pos(m.started)})`, minWidth: 6, background: tone(m), opacity: m.state === 'open' ? 0.85 : 0.45 }} />
                </span>
                <span className="text-[11px] text-mute tabular-nums w-[78px] text-right">{m.id === g.first ? <span style={{ color: '#ffb27a' }}>started first</span> : lagText(m.lagMs)}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="border-t border-line">
        {g.members.map((m) => {
          const why = [...new Set(m.links.filter((l) => byId.has(l.id) && l.kind !== 'app').map((l) => l.why))];
          return (
            <AnomalyRow key={m.id} a={m} highlight={m.id === focus}>
              {why.length > 0 && <span className="block text-[11.5px] text-mute mt-1.5">{why.map((w) => <span key={w} className="block">↳ {w}</span>)}</span>}
            </AnomalyRow>
          );
        })}
      </div>
      {investigate}
    </section>
  );
}
