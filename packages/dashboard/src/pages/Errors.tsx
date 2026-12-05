import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Bug, Search, TrendingDown, TrendingUp, X } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Spark, Empty, Seg, StateTag, OpName, Ago } from '../components/ui';
import { STATUS, TimeChart, type SeriesDef } from '../components/charts';
import { Input } from '../components/form';
import { FIX_LOOK } from '../components/Investigate';

const HANDLED_GRAY = '#5f5f72';
const ERROR_SERIES: SeriesDef[] = [
  { key: 'unhandled', label: 'Unhandled', color: STATUS.crit, type: 'bar', stack: 'e' },
  { key: 'handled', label: 'Handled', color: HANDLED_GRAY, type: 'bar', stack: 'e' },
];
const CHIP_LABEL: Record<string, string> = { '400': 'Bad request', '401': 'Unauthorized', '403': 'Forbidden', '404': 'Not found', '409': 'Conflict', '410': 'Gone', '422': 'Unprocessable', '429': 'Rate limited', '5xx': 'Server errors' };
const codeColor = (c: number | string) => (String(c).startsWith('5') ? '#ff8a8a' : String(c) === '429' ? STATUS.warn : 'var(--color-ink2)');

interface ErrorsChartData {
  points: { t: number; unhandled: number; handled: number }[]; totals: { unhandled: number; handled: number };
  calls: number; rate: number | null; prevRate: number | null; change: number | null; chips: { code: string; count: number }[];
}

/** Handled and unhandled errors over the window, stacked, with their share of calls and the change since the window before. */
function ErrorsChart({ data }: { data: ErrorsChartData | null | undefined }) {
  const down = (data?.change ?? 0) < 0;
  return (
    <section className="card">
      <div className="card-h">
        <div className="flex items-baseline gap-2.5 min-w-0">
          <span>Errors</span>
          {data?.rate != null && <span className="mono text-[12.5px] text-ink">{data.rate < 0.01 && data.rate > 0 ? '<0.01' : data.rate}%</span>}
          {data?.rate != null && <span className="card-sub">of calls</span>}
          {data?.change != null && (
            <span className="inline-flex items-center gap-1 text-[12px]" style={{ color: down ? '#5fd38a' : data.change > 0 ? '#ff8a8a' : 'var(--color-mute)' }}
              title={`Error rate ${data.prevRate}% in the window before`}>
              {down ? <TrendingDown size={13} /> : data.change > 0 ? <TrendingUp size={13} /> : null}
              {data.change > 0 ? '+' : ''}{data.change}% <span className="text-mute">since last period</span>
            </span>
          )}
        </div>
        {data && (
          <div className="flex items-center gap-3 text-[12px] text-ink2">
            {ERROR_SERIES.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <span className="inline-block w-[3px] h-3 rounded-full" style={{ background: s.color }} />{s.label}
                <span className="mono text-[11.5px] text-ink rounded-md px-1.5 py-[1px] bg-[#22222d]">{num(data.totals[s.key as 'handled' | 'unhandled'])}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="px-2 pb-2 pt-2">
        {!data ? <div className="h-[150px] grid place-items-center"><Spinner /></div>
          : <TimeChart data={data.points} series={ERROR_SERIES} height={150} fmt={(v) => num(v)} />}
      </div>
    </section>
  );
}

export default function Errors() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [handled, setHandled] = useState<'0' | '1' | 'all'>('0');
  const [status, setStatus] = useState<'open' | 'resolved' | 'ignored' | ''>('');
  // Status-code chips and the search live in the URL, so a filtered list can be linked.
  const [sp, setSp] = useSearchParams();
  const codes = (sp.get('codes') || '').split(',').filter(Boolean);
  const setParam = (k: string, v: string) => { const n = new URLSearchParams(sp); if (v) n.set(k, v); else n.delete(k); setSp(n, { replace: true }); };
  const toggleCode = (c: string) => setParam('codes', (codes.includes(c) ? codes.filter((x) => x !== c) : [...codes, c]).join(','));
  const [q, setQ] = useState(sp.get('q') || '');
  useEffect(() => { const t = setTimeout(() => { if (q !== (sp.get('q') || '')) setParam('q', q.trim()); }, 250); return () => clearTimeout(t); }, [q]);
  const filters = { codes: codes.join(','), q: sp.get('q') || '' };
  const { data, error } = useApi<any[]>(`/api/errors${win.q({ handled, status, ...filters })}`, [win.tick]);
  const chart = useApi<ErrorsChartData>(`/api/errors/chart${win.q(filters)}`, [win.tick]);
  const fixes = useApi<Record<string, { version: string; verdict: keyof typeof FIX_LOOK; reason: string }>>(`/api/errors/fixes${win.q()}`, [win.tick]);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Bug size={18} className="text-brand" />} title="Errors"
        sub="Grouped into defects by class and stack shape. Unhandled = 5xx or a thrown job/process error; a 4xx from your own code is your API working." />
      {chart.error ? <ErrorBox error={chart.error} /> : <ErrorsChart data={chart.data} />}
      <Card pad={false} title={
        <div className="flex items-center gap-2">
          <Seg value={handled} onChange={setHandled} options={[{ id: '0', label: 'Unhandled' }, { id: '1', label: 'Handled' }, { id: 'all', label: 'All' }]} />
          <Seg value={status} onChange={setStatus} options={[{ id: '', label: 'Any status' }, { id: 'open', label: 'Open' }, { id: 'resolved', label: 'Resolved' }, { id: 'ignored', label: 'Ignored' }]} />
        </div>
      } right={
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
          <Input className="input pl-8 w-[280px] h-7" placeholder="Search errors, messages, routes…" value={q} onChange={(e) => setQ(e.target.value)} onClear={() => setQ('')} />
        </div>
      }>
        <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2.5 border-b border-line">
          <span className="text-[11.5px] text-mute mr-1">Status code</span>
          {(chart.data?.chips ?? Object.keys(CHIP_LABEL).map((code) => ({ code, count: 0 }))).map(({ code, count }) => {
            const on = codes.includes(code);
            return (
              <button key={code} type="button" onClick={() => toggleCode(code)} title={CHIP_LABEL[code]} aria-pressed={on}
                className={`inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-full border text-[12px] transition-colors ${on ? 'border-brand/70 bg-brand/15 text-ink' : 'border-line2 hover:border-[#3a3a48] text-ink2'} ${!count && !on ? 'opacity-45' : ''}`}>
                <span className="mono" style={{ color: on ? undefined : codeColor(code) }}>{code.toUpperCase()}</span>
                <span className="text-mute tabular-nums text-[11px]">{num(count)}</span>
              </button>
            );
          })}
          {codes.length > 0 && (
            <button type="button" className="inline-flex items-center gap-1 h-[26px] px-2 text-[12px] text-mute hover:text-ink" onClick={() => setParam('codes', '')}><X size={12} />Clear</button>
          )}
        </div>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={data} initialSort="count" onRow={(g: any) => nav(link(`/errors/${g.fingerprint}`))} rowKey={(g: any) => g.fingerprint}
              empty={<Empty title={codes.length || filters.q ? 'No errors match these filters' : 'No errors in this window'} icon={<span className="text-[18px]">✓</span>}>{codes.length || filters.q ? 'Change or clear the status codes and search above.' : 'Nothing matched these filters.'}</Empty>}
              cols={[
                { key: 'e', label: 'Error', sort: (g: any) => g.class, render: (g: any) => (
                  <div className="min-w-0 max-w-[504px]">
                    <div className="flex items-center gap-2">
                      <span className="font-medium" style={{ color: g.handled ? 'var(--color-ink)' : '#ff9b9b' }}>{g.class}</span>
                      {g.isNew && <StateTag kind="serious">new</StateTag>}
                      {g.status !== 'open' && <StateTag kind={g.status === 'resolved' ? 'good' : 'neutral'}>{g.status}</StateTag>}
                      {fixes.data?.[g.fingerprint] && (fixes.data[g.fingerprint].verdict === 'fixed' || fixes.data[g.fingerprint].verdict === 'not_fixed' || fixes.data[g.fingerprint].verdict === 'better') && (
                        <span title={fixes.data[g.fingerprint].reason}><StateTag kind={fixes.data[g.fingerprint].verdict === 'fixed' ? 'good' : fixes.data[g.fingerprint].verdict === 'not_fixed' ? 'serious' : 'neutral'}>
                          {FIX_LOOK[fixes.data[g.fingerprint].verdict].text.toLowerCase()} in {fixes.data[g.fingerprint].version}
                        </StateTag></span>
                      )}
                    </div>
                    <div className="text-mute truncate text-[12px]">{g.message}</div>
                  </div>
                ) },
                { key: 'code', label: 'Status', render: (g: any) => g.statuses?.length
                  ? <span className="mono text-[11.5px] inline-flex gap-1.5">{g.statuses.slice(0, 3).map((c: number) => <span key={c} style={{ color: codeColor(c) }}>{c}</span>)}{g.statuses.length > 3 && <span className="text-mute">+{g.statuses.length - 3}</span>}</span>
                  : <span className="text-mute">—</span> },
                { key: 'op', label: 'Where', render: (g: any) => <div className="min-w-0"><div className="truncate max-w-[220px]">{g.operation ? <OpName name={g.operation} /> : '—'}</div><div className="text-mute text-[11px]">{g.service}</div></div> },
                { key: 'trend', label: 'Trend', render: (g: any) => <Spark data={g.spark} color={g.handled ? '#82829a' : STATUS.crit} w={80} h={20} /> },
                { key: 'count', label: 'Events', num: true, sort: (g: any) => g.count, render: (g: any) => num(g.count) },
                { key: 'users', label: 'Users', num: true, sort: (g: any) => g.users, render: (g: any) => num(g.users) },
                { key: 'rel', label: 'Introduced', render: (g: any) => <span className="mono text-[11.5px] text-ink2">{g.firstVersion || '—'}</span> },
                { key: 'first', label: 'First seen', num: true, sort: (g: any) => g.firstSeen, render: (g: any) => <span className="text-mute"><Ago ts={g.firstSeen} /></span> },
                { key: 'last', label: 'Last seen', num: true, sort: (g: any) => g.lastSeen, render: (g: any) => <span className="text-ink2"><Ago ts={g.lastSeen} /></span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}
