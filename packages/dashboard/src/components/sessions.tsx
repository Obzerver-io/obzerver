import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useLinkQS } from '../lib/ctx';
import { ms, num, time } from '../lib/format';
import { OpName, StatusBadge, Ago } from './ui';

export interface Action { id: number; ts: number; name: string; status: number | null; duration: number; failed: number; error_message: string | null }
export interface Session { n: number; start: number; end: number; actions: number; failed: number; items?: Action[] }

/** "4/6 11:24": day/month and the time, as people read it in a log. */
export function shortStart(ts: number): string {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${d.getDate()}/${d.getMonth() + 1} ${hm}`;
}

/** Session length: "<1m", "48m", "1h 12m". */
export function span(msLen: number): string {
  if (msLen < 60e3) return '<1m';
  const m = Math.round(msLen / 60e3);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

export function sessionTitle(s: Session): string {
  return `Session #${s.n} · ${shortStart(s.start)} (${span(s.end - s.start)})`;
}

/** A session's header bar: "Session #4 · 4/6 11:24 (48m)" and its counts. Clickable when `onClick` is given. */
export function SessionHeader({ s, sticky, open, onClick }: { s: Session; sticky?: boolean; open?: boolean; onClick?: () => void }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div onClick={onClick} role={onClick ? 'button' : undefined} aria-expanded={onClick ? !!open : undefined}
      className={`flex items-center justify-between gap-3 px-3.5 py-2 border-b border-line ${open ? 'bg-[#17171f]' : 'bg-[#111118]'} ${sticky ? 'sticky top-0 z-[1]' : ''} ${onClick ? 'cursor-pointer hover:bg-[#191922] select-none' : ''}`}>
      <span className="flex items-center gap-1.5 text-ink text-[12.5px] font-medium tabular-nums">
        {onClick && <Chevron size={14} className={open ? 'text-brand' : 'text-mute'} />}{sessionTitle(s)}
      </span>
      <span className="flex items-center gap-2.5 text-mute text-[11.5px] tabular-nums whitespace-nowrap">
        {num(s.actions)} {s.actions === 1 ? 'action' : 'actions'}
        {s.failed > 0 && <span className="text-[11px] font-medium px-1.5 py-[1px] rounded" style={{ color: 'var(--color-crit)', background: 'color-mix(in srgb, var(--color-crit) 16%, transparent)' }}>{num(s.failed)} failed</span>}
      </span>
    </div>
  );
}

/** A session's actions, newest first. */
export function SessionActionRows({ items }: { items: Action[] }) {
  const nav = useNavigate();
  const link = useLinkQS();
  return (
    <>
      {items.map((a) => (
        <div key={a.id} className="flex items-center gap-3 px-3.5 py-1.5 border-b border-[#1b1b23] hover:bg-[#16161e] cursor-pointer" onClick={() => nav(link(`/executions/${a.id}`))}>
          <span className="mono text-mute text-[11.5px] w-16">{time(a.ts)}</span>
          <span className="flex-1 min-w-0 flex items-center"><OpName name={a.name} />{a.error_message && <span className="text-[#ff9b9b] text-[12px] ml-2 truncate">{a.error_message}</span>}</span>
          <StatusBadge status={a.status} />
          <span className="w-16 text-right tabular-nums">{ms(a.duration)}</span>
        </div>
      ))}
    </>
  );
}

/** A session's header and its actions (the user page's replay). */
export function SessionBlock({ s }: { s: Session }) {
  return <div><SessionHeader s={s} sticky /><SessionActionRows items={s.items || []} /></div>;
}

/** "Last seen": a dot that is green while the user is active (under 5 minutes), the relative time, and the exact time. */
export function LastSeen({ ts }: { ts: number | null }) {
  const live = ts != null && Date.now() - ts < 5 * 60e3;
  return (
    <div className="flex items-center gap-3 rounded-lg border border-line bg-panel px-3.5 py-2">
      <span className={`w-2 h-2 rounded-full ${live ? 'bg-good shadow-[0_0_0_3px_rgba(12,163,12,0.25)]' : 'bg-mute'}`} />
      <div className="leading-tight">
        <div className="text-[10.5px] uppercase tracking-wider text-mute">Last seen</div>
        <div className="text-ink text-[14px] font-semibold">{ts ? (live ? 'Active now' : <Ago ts={ts} />) : 'Never'}</div>
      </div>
      {ts != null && <div className="text-mute text-[11.5px] tabular-nums pl-3 border-l border-line">{time(ts, true)}</div>}
    </div>
  );
}
