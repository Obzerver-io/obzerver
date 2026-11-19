import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ScrollText, Search, ChevronRight, X } from 'lucide-react';
import { useApi } from '../../lib/api';
import { useWin, useLinkQS } from '../../lib/ctx';
import { num, time } from '../../lib/format';
import { Spinner, ErrorBox } from '../../components/ui';
import { AskButton, RANGE_WORDS, agoText } from './shared';

const FILTERS = [
  { id: 'all', label: 'Everything', levels: '' },
  { id: 'problems', label: 'Problems only', levels: 'warn,error,fatal' },
  { id: 'errors', label: 'Errors only', levels: 'error,fatal' },
] as const;

const LEVEL: Record<string, { word: string; color: string; bg: string }> = {
  fatal: { word: 'Error', color: '#ff7a7a', bg: 'rgba(208,59,59,.14)' },
  error: { word: 'Error', color: '#ff7a7a', bg: 'rgba(208,59,59,.14)' },
  warn: { word: 'Warning', color: '#f5c04e', bg: 'rgba(250,178,25,.12)' },
  info: { word: 'Info', color: '#7fb2f0', bg: 'rgba(57,135,229,.12)' },
  debug: { word: 'Debug', color: '#9a9ab0', bg: 'rgba(130,130,154,.12)' },
  trace: { word: 'Debug', color: '#9a9ab0', bg: 'rgba(130,130,154,.12)' },
};

export default function SimpleLogs() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') || '');
  const filter = FILTERS.find((f) => f.id === sp.get('show')) ?? FILTERS[0];
  const { data, error } = useApi<any>(`/api/logs${win.q({ q: sp.get('q') || '', level: filter.levels, limit: 300 })}`, [win.tick]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(window.location.search); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const totals = { all: 0, error: 0, warn: 0 };
  for (const p of data?.series || []) { for (const lv of ['error', 'fatal', 'warn', 'info', 'debug', 'trace']) totals.all += p[lv] || 0; totals.error += (p.error || 0) + (p.fatal || 0); totals.warn += p.warn || 0; }
  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-tight flex items-center gap-2.5"><ScrollText size={22} className="text-brand" />Logs</h1>
        <p className="text-ink2 mt-1 text-[14px]">Everything your app printed, newest first. Each line knows which request wrote it.</p>
      </div>
      <section className="card p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <form className="relative flex-1 min-w-[240px]" onSubmit={(e) => { e.preventDefault(); set('q', q.trim()); }}>
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute" />
            <input className="input w-full h-10 pl-9 pr-9 text-[13.5px] rounded-xl" placeholder="Search your logs, then press Enter" value={q} onChange={(e) => setQ(e.target.value)} />
            {sp.get('q') && <button type="button" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-mute hover:text-ink" title="Clear" onClick={() => { setQ(''); set('q', ''); }}><X size={15} /></button>}
          </form>
          <div className="seg seg-lg">{FILTERS.map((f) => <button key={f.id} className={filter.id === f.id ? 'on' : ''} onClick={() => set('show', f.id === 'all' ? '' : f.id)}>{f.label}</button>)}</div>
        </div>
        {data && (
          <div className="text-[12.5px] text-ink2">
            {num(totals.all)} line{totals.all === 1 ? '' : 's'} in {RANGE_WORDS[win.range] || 'this period'}
            {totals.error > 0 && <> · <span className="text-[#ff8a8a]">{num(totals.error)} error{totals.error === 1 ? '' : 's'}</span></>}
            {totals.warn > 0 && <> · <span className="text-[#f5c04e]">{num(totals.warn)} warning{totals.warn === 1 ? '' : 's'}</span></>}
            {sp.get('q') && <> · matching “{sp.get('q')}”</>}
          </div>
        )}
        {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : data.logs.length === 0 ? (
          <div className="text-center text-ink2 py-12 text-[13.5px]">{sp.get('q') || filter.levels ? 'Nothing matches. Try another word or show everything.' : 'No logs in this period. console.log and pino output shows up here automatically.'}</div>
        ) : (
          <div className="flex flex-col -mx-2">{data.logs.map((l: any) => <Line key={l.id} l={l} />)}</div>
        )}
      </section>
    </div>
  );
}

function Line({ l }: { l: any }) {
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const link = useLinkQS();
  const lv = LEVEL[l.level] || LEVEL.info;
  return (
    <div className={`rounded-lg ${open ? 'bg-[#16161e]' : 'hover:bg-[#15151c]'}`}>
      <button className="w-full flex items-start gap-3 px-2 py-2 text-left" onClick={() => setOpen(!open)}>
        <span className="text-mute text-[12px] tabular-nums shrink-0 w-[62px] pt-px" title={agoText(l.ts)}>{time(l.ts)}</span>
        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md shrink-0 w-[64px] text-center" style={{ color: lv.color, background: lv.bg }}>{lv.word}</span>
        <span className={`mono text-[12.5px] flex-1 min-w-0 text-[#dcdce6] ${open ? 'whitespace-pre-wrap break-words' : 'truncate'}`}>{l.message}</span>
        <span className="text-mute text-[12px] shrink-0 max-w-[110px] truncate">{l.service}</span>
        <ChevronRight size={14} className={`text-mute shrink-0 mt-0.5 transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className="px-2 pb-3 pl-[150px] flex flex-col gap-2.5">
          <div className="text-[12px] text-mute">{time(l.ts, true)} · {agoText(l.ts)}{l.logger ? ` · ${l.logger}` : ''}{l.instance ? ` · ${l.instance}` : ''}</div>
          {l.attrs && <pre className="code !text-[11.5px] !py-2 max-h-[240px] overflow-auto">{JSON.stringify(l.attrs, null, 2)}</pre>}
          <div className="flex gap-2">
            {l.executionId && <button className="btn h-8" onClick={() => nav(link(`/executions/${l.executionId}`))}>See the request that wrote it<ChevronRight size={13} /></button>}
            <AskButton className="btn h-8" label="Ask Obzeri about this" question={`What does this ${l.level} log from ${l.service} mean, and do I need to do anything? "${String(l.message).slice(0, 300)}"`} />
          </div>
        </div>
      )}
    </div>
  );
}
