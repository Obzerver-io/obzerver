import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ScrollText, Search, Radio } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { time, ms, num, exactTime } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Empty, HoverTip } from '../components/ui';
import { TimeChart, ChartCard, STATUS } from '../components/charts';
import { Input } from '../components/form';

const LEVEL_COLOR: Record<string, string> = { error: STATUS.crit, fatal: STATUS.crit, warn: STATUS.warn, info: '#5aa2f0', debug: '#82829a', trace: '#82829a' };

export function LogLine({ l, offset, showService }: { l: any; offset?: number; showService?: boolean }) {
  const link = useLinkQS();
  return (
    <div className="logline flex gap-3 px-3.5 py-[5px] border-b border-[#1b1b23] hover:bg-[#16161e] text-[12px] items-start" style={l.level === 'error' || l.level === 'fatal' ? { background: 'rgba(208,59,59,.05)' } : undefined}>
      <HoverTip tip={exactTime(l.ts)} underline="hover" className="mono text-mute shrink-0 text-[11.5px] tabular-nums">{offset != null ? `+${ms(Math.max(0, offset))}` : time(l.ts)}</HoverTip>
      <span className="mono shrink-0 w-[42px] text-[11px] font-semibold uppercase" style={{ color: LEVEL_COLOR[l.level] || '#aaa' }}>{l.level}</span>
      {showService && <span className="text-ink2 shrink-0 w-[92px] truncate">{l.service}</span>}
      {l.logger && <span className="phone-hide text-mute shrink-0 max-w-[120px] truncate">[{l.logger}]</span>}
      <span className="logline-msg mono text-[12px] flex-1 min-w-0 whitespace-pre-wrap break-words text-[#d8d8e2]">{l.message}{l.attrs && <span className="text-mute"> {JSON.stringify(l.attrs)}</span>}</span>
      {l.executionId && offset == null && <Link to={link(`/executions/${l.executionId}`)} className="logline-link link shrink-0 text-[11.5px]">See trace →</Link>}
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
