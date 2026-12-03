import { useEffect, useRef, useState } from 'react';
import { CalendarRange, X } from 'lucide-react';
import { useWin } from '../lib/ctx';
import { time } from '../lib/format';
import { DateTimePicker } from './form';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
/** "YYYY-MM-DDTHH:mm" in local time, as the date-time pickers take it. */
const toInput = (t: number) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const fromInput = (v: string) => (v ? new Date(v).getTime() : NaN);
const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** Custom time window: any from/to, plus presets. Older than raw retention, lists use long-term history. */
export function RangePicker() {
  const win = useWin();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [err, setErr] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    setFrom(toInput(win.from)); setTo(toInput(win.to)); setErr('');
    const onDown = (e: MouseEvent) => { const t = e.target as HTMLElement; if (box.current && !box.current.contains(t) && !t.closest?.('[data-radix-popper-content-wrapper]')) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[data-radix-popper-content-wrapper]')) setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const apply = (f: number, t: number) => {
    if (!Number.isFinite(f) || !Number.isFinite(t)) return setErr('Pick both dates');
    if (t <= f) return setErr('"To" must be after "From"');
    win.setCustom(f, Math.min(t, Date.now()));
    setOpen(false);
  };
  const now = Date.now();
  const today = startOfDay(now);
  const presets: Array<[string, number, number]> = [
    ['Today', today, now],
    ['Yesterday', today - DAY, today],
    ['Same day last week', today - 7 * DAY, today - 6 * DAY],
    ['Last 14 days', now - 14 * DAY, now],
    ['Last 30 days', now - 30 * DAY, now],
    ['Last 90 days', now - 90 * DAY, now],
  ];
  const custom = win.range === 'custom';

  return (
    <div className="relative" ref={box}>
      {custom ? (
        <div className="flex items-center gap-1 pill !h-[30px] !px-2.5 !text-[12px] cursor-pointer" style={{ borderColor: '#5a2340', color: '#ff9cc0' }} onClick={() => setOpen((o) => !o)} title="Change the custom window">
          <CalendarRange size={12} />{time(win.from, true)} → {time(win.to, true)}
          <button className="ml-1 hover:text-white" onClick={(e) => { e.stopPropagation(); win.setRange('1h'); }} title="Back to live window"><X size={12} /></button>
        </div>
      ) : (
        <button className="btn px-2" onClick={() => setOpen((o) => !o)} title="Custom time window" aria-label="Custom time window"><CalendarRange size={13} /></button>
      )}
      {open && (
        <div className="absolute right-0 top-[36px] z-50 w-[340px] rounded-lg border border-line2 p-3 shadow-2xl flex flex-col gap-3" style={{ background: 'rgba(20,20,27,.99)' }}>
          <div className="text-[12px] font-medium">Custom window</div>
          <div className="grid grid-cols-2 gap-1.5">
            {presets.map(([label, f, t]) => <button key={label} className="btn h-7 justify-start text-[12px]" onClick={() => apply(f, t)}>{label}</button>)}
          </div>
          <div className="grid grid-cols-[40px_1fr] items-center gap-x-2 gap-y-1.5 text-[12px]">
            <label className="text-mute" htmlFor="rp-from">From</label>
            <DateTimePicker id="rp-from" className="w-full" value={from} max={toInput(now)} onChange={setFrom} />
            <label className="text-mute" htmlFor="rp-to">To</label>
            <DateTimePicker id="rp-to" className="w-full" value={to} max={toInput(now)} onChange={setTo} />
          </div>
          {err && <div className="text-[12px]" style={{ color: '#ff8a8a' }}>{err}</div>}
          <div className="flex items-center justify-between gap-2">
            <span className="text-mute text-[11px] leading-snug">Older than raw data, Requests, Jobs and the Overview use hourly summaries.</span>
            <button className="btn btn-primary h-7 shrink-0" onClick={() => apply(fromInput(from), fromInput(to))}>Apply</button>
          </div>
        </div>
      )}
    </div>
  );
}
