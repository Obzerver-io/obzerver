import { Fragment, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronRight, ScrollText, Search, Radio } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { time, ms, num, exactTime } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, HoverTip } from '../components/ui';
import { TimeChart, ChartCard, STATUS } from '../components/charts';
import { Input } from '../components/form';

const LEVEL_COLOR: Record<string, string> = { error: STATUS.crit, fatal: STATUS.crit, warn: STATUS.warn, info: '#5aa2f0', debug: '#82829a', trace: '#82829a' };

/** "18:29:45" with the milliseconds dimmed (".779"). */
function Clock({ ts }: { ts: number }) {
  const d = new Date(ts);
  return <>{time(ts)}<span className="text-[#4f4f60]">.{String(d.getMilliseconds()).padStart(3, '0')}</span></>;
}

const fullDate = (ts: number) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} ${time(ts)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

/**
 * 0.30.4: a log line that opens. Closed: time, level, app, context and the message on one line. Open: the whole
 * message, its attributes, when exactly, which app and instance, and the trace it belongs to.
 */
export function LogLine({ l, offset, showService }: { l: any; offset?: number; showService?: boolean }) {
  const link = useLinkQS();
  const [open, setOpen] = useState(false);
  const bad = l.level === 'error' || l.level === 'fatal';
  const attrs = l.attrs && typeof l.attrs === 'object' ? Object.entries(l.attrs as Record<string, unknown>) : [];
  return (
    <div className={`logline border-b border-[#1b1b23] ${open ? 'bg-[#15151d]' : ''}`} style={bad ? { background: open ? 'rgba(208,59,59,.09)' : 'rgba(208,59,59,.05)', boxShadow: open ? 'inset 2px 0 0 rgba(255,92,122,.75)' : undefined } : open ? { boxShadow: 'inset 2px 0 0 #3a3a4a' } : undefined}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="w-full flex gap-3 px-3 py-[5px] hover:bg-[#16161e] text-[12px] items-center text-left cursor-pointer">
        <ChevronRight size={13} className={`text-mute shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
        <HoverTip tip={exactTime(l.ts)} underline="hover" className="mono text-mute shrink-0 text-[11.5px] tabular-nums">{offset != null ? `+${ms(Math.max(0, offset))}` : <Clock ts={l.ts} />}</HoverTip>
        <span className="mono shrink-0 w-[42px] text-[11px] font-semibold uppercase" style={{ color: LEVEL_COLOR[l.level] || '#aaa' }}>{l.level}</span>
        {showService && <span className="text-ink2 shrink-0 w-[92px] truncate">{l.service}</span>}
        {showService && <span className="phone-hide text-mute shrink-0 w-[152px] truncate" title={l.logger || undefined}>{l.logger ? `[${l.logger}]` : ""}</span>}
        {!showService && l.logger && <span className="phone-hide text-mute shrink-0 max-w-[152px] truncate" title={l.logger}>[{l.logger}]</span>}
        <span className="logline-msg mono text-[12px] flex-1 min-w-0 truncate text-[#d8d8e2]">{l.message}</span>
      </button>
      {open && (
        <div className="pl-[34px] pr-4 pb-3 pt-0.5 flex flex-col gap-2.5 text-[12px]">
          <div className="mono whitespace-pre-wrap break-words text-ink leading-relaxed">{l.message}</div>
          {attrs.length > 0 && (
            <div className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 mono text-[11.5px]">
              {attrs.map(([k, v]) => <Fragment key={k}><span className="text-mute">{k}</span><span className="text-ink2 break-all">{typeof v === 'string' ? v : JSON.stringify(v)}</span></Fragment>)}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-mute">
            <span className="mono tabular-nums">{fullDate(l.ts)}</span>
            {l.service && <span>{l.service}{l.instance && l.instance !== l.service ? <span className="text-[#5d5d6e]"> · {l.instance}</span> : null}</span>}
            {l.logger && <span className="mono">{l.logger}</span>}
            {l.executionId && offset == null && <Link to={link(`/executions/${l.executionId}`)} className="link underline underline-offset-2">Show trace</Link>}
            {!l.executionId && l.traceId && <span className="mono text-[#5d5d6e]">trace {String(l.traceId).slice(0, 16)}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function Logs() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') || '');
  const [levels, setLevels] = useState<string[]>([]);
  const [tail, setTail] = useState(false);
  const [extra, setExtra] = useState<any[]>([]);
  const query = win.q({ q: sp.get('q') || '', level: levels.join(','), traceId: sp.get('traceId') || '', limit: 300 });
  const { data, error } = useApi<any>(`/api/logs${query}`, [win.tick]);
  const lastTs = useRef(0);
  useEffect(() => { setExtra([]); }, [query]);
  useEffect(() => {
    if (data?.logs?.length) lastTs.current = data.logs[0].ts;
  }, [data]);
  useEffect(() => {
    if (!tail) return;
    const t = setInterval(async () => {
      const from = lastTs.current + 1 || Date.now() - 10000;
      const r = await api<any>(`/api/logs?from=${from}&to=${Date.now()}&q=${encodeURIComponent(sp.get('q') || '')}&level=${levels.join(',')}${win.service ? `&service=${win.service}` : ''}&limit=200`);
      if (r.logs.length) { lastTs.current = r.logs[0].ts; setExtra((x) => [...r.logs, ...x].slice(0, 1000)); }
    }, 2000);
    return () => clearInterval(t);
  }, [tail, levels, sp, win.service]);
  const all = [...extra, ...(data?.logs || [])];
  const series = [
    { key: 'error', label: 'Error', color: STATUS.crit, type: 'bar' as const, stack: 'l' },
    { key: 'warn', label: 'Warn', color: STATUS.warn, type: 'bar' as const, stack: 'l' },
    { key: 'info', label: 'Info', color: '#3987e5', type: 'bar' as const, stack: 'l' },
    { key: 'debug', label: 'Debug', color: '#4a4a5c', type: 'bar' as const, stack: 'l' },
  ];
  const toggle = (lv: string) => setLevels((l) => (l.includes(lv) ? l.filter((x) => x !== lv) : [...l, lv]));
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<ScrollText size={18} className="text-brand" />} title="Logs" sub="Every line is tied to the request or job that wrote it." />
      {data && <div className="-mt-4"><ChartCard title="Volume by level" series={series}><TimeChart data={data.series} series={series} height={180} fmt={(v) => num(v)} /></ChartCard></div>}
      <Card pad={false} title={
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); const n = new URLSearchParams(sp); if (q) n.set('q', q); else n.delete('q'); setSp(n, { replace: true }); }}>
          <div className="relative"><Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" /><Input className="input pl-8 w-[320px] h-7" placeholder="Search messages… (Enter)" value={q} onChange={(e) => setQ(e.target.value)} onClear={() => { const n = new URLSearchParams(sp); n.delete('q'); setSp(n, { replace: true }); }} /></div>
          <div className="seg">{['error', 'warn', 'info', 'debug'].map((lv) => <button type="button" key={lv} className={levels.includes(lv) ? 'on' : ''} onClick={() => toggle(lv)}><span style={{ color: LEVEL_COLOR[lv] }}>●</span> {lv}</button>)}</div>
          {sp.get('traceId') && <span className="pill">trace {sp.get('traceId')!.slice(0, 8)}… <button type="button" onClick={() => { const n = new URLSearchParams(sp); n.delete('traceId'); setSp(n); }}>✕</button></span>}
        </form>
      } right={<button className={`btn h-7 ${tail ? 'btn-primary' : ''}`} onClick={() => setTail(!tail)}><Radio size={13} />{tail ? 'Tailing…' : 'Live tail'}</button>}>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : all.length === 0 ? (
            <Empty title="No logs in this window">Logs are forwarded from console, pino and obzerver.log() (forwardLogs is on by default).</Empty>
          ) : <div className="max-h-[calc(100vh-380px)] min-h-[300px] overflow-auto">{all.map((l) => <LogLine key={l.id} l={l} showService />)}</div>}
        </div>
      </Card>
    </div>
  );
}
