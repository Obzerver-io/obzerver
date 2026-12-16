import { useSearchParams } from 'react-router-dom';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Rocket, Database, Globe, Box, ChevronRight } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, HoverTip, Ago } from '../components/ui';

const VERDICT: Record<string, { kind: 'crit' | 'warn' | 'good' | 'neutral'; label: string }> = {
  regression: { kind: 'crit', label: 'Regression' },
  changed: { kind: 'warn', label: 'Changed' },
  clean: { kind: 'good', label: 'Clean' },
  not_enough_data: { kind: 'neutral', label: 'Not enough data' },
  baseline: { kind: 'neutral', label: 'Baseline' },
};

/** Exact time with seconds and the time zone, for tooltips. */
const exact = (t: number | null) => (t ? new Date(t).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' }) : '');

export default function Releases() {
  const win = useWin();
  const { data, error } = useApi<any[]>(`/api/releases${win.q()}`, [win.tick]);
  const [sp] = useSearchParams();
  // 0.31.0: an accordion, one release open at a time, its details right under it (they used to sit in a column on the right).
  const [open, setOpen] = useState<string | null | undefined>(sp.get('version') ? `${sp.get('service') || ''}@${sp.get('version')}` : undefined);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const key = (r: any) => `${r.service}@${r.version}`;
  const current = open === undefined ? (data[0] ? key(data[0]) : null) : open;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Rocket size={18} className="text-brand" />} title="Releases"
        sub={<>Each <span className="mono">serviceVersion</span> compared with the one before it: 5xx rate, latency, new error groups, memory and CPU, and what changed in the code path.</>} />
      {data.length === 0 ? <Card><Empty title="No releases yet">Set serviceVersion (or OBZERVER_VERSION / GIT_SHA) so every request is tagged with the release that served it.</Empty></Card> : (
        <Card pad={false}>
          <div className="hidden sm:grid grid-cols-[28px_minmax(140px,1.2fr)_minmax(120px,1fr)_minmax(90px,.8fr)_minmax(80px,.7fr)] items-center px-4 py-2.5 border-b border-line text-[10.5px] uppercase tracking-[.08em] text-mute">
            <span /><span>Release</span><span>Verdict</span><span className="text-right">Deployed</span><span className="text-right">Requests</span>
          </div>
          {data.map((r: any) => {
            const k = key(r), isOpen = current === k;
            return (
              <div key={k} className={`border-b border-[#1d1d26] last:border-0 ${isOpen ? 'bg-[#121219]' : ''}`}>
                <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : k)}
                  className="w-full grid grid-cols-[22px_1fr_auto] sm:grid-cols-[28px_minmax(140px,1.2fr)_minmax(120px,1fr)_minmax(90px,.8fr)_minmax(80px,.7fr)] items-center gap-x-2 sm:gap-x-0 px-3 sm:px-4 py-2.5 text-left hover:bg-[#16161e] cursor-pointer">
                  <ChevronRight size={14} className={`text-mute transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                  <span className="min-w-0"><span className={`mono font-medium block ${isOpen ? 'text-brand2' : ''}`}>{r.version}</span><span className="text-mute text-[11px] block truncate">{r.service}<span className="sm:hidden"> · <Ago ts={r.first} /> · {num(r.requests)} requests</span></span></span>
                  <span><StateTag kind={VERDICT[r.verdict]?.kind || 'neutral'}>{VERDICT[r.verdict]?.label || r.verdict}</StateTag></span>
                  <span className="hidden sm:block text-right tabular-nums"><Ago ts={r.first} className="text-ink2" /></span>
                  <span className="hidden sm:block text-right tabular-nums">{num(r.requests)}</span>
                </button>
                {isOpen && <div className="px-2 sm:px-4 pb-4 pt-1"><ReleaseDetail service={r.service} version={r.version} /></div>}
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}

function ReleaseDetail({ service, version }: { service: string; version: string }) {
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/releases/${encodeURIComponent(service)}/${encodeURIComponent(version)}`, [service, version]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const v = VERDICT[data.verdict] || VERDICT.baseline;
  const a = data.previousStats;
  const b = data.stats;
  const icon = (t: string) => (t === 'query' ? <Database size={12} style={{ color: '#d95926' }} /> : t === 'outbound' ? <Globe size={12} style={{ color: '#e66767' }} /> : <Box size={12} style={{ color: '#d55181' }} />);
  const changeLabel = (c: any) => ({ new: 'New', gone: 'Gone', more_frequent: `${c.multiplier}× more often`, less_frequent: `${c.multiplier}× as often`, slower: `${c.multiplier}× slower` } as Record<string, string>)[c.change];
  return (
    <div className="@container grid grid-cols-1 @4xl:grid-cols-[minmax(360px,2fr)_3fr] gap-3 items-start">
      <Card title={<span className="flex items-center gap-2"><span className="mono">{service}@{version}</span><StateTag kind={v.kind}>{v.label}</StateTag></span>} sub={data.previous ? `vs ${data.previous}` : undefined}>
        <div className="text-[13px] leading-relaxed">{data.summary}</div>
        {a && (
          <div className="overflow-x-auto -mx-1 px-1">
          <table className="tbl mt-3 [&_td]:whitespace-nowrap">
            <thead><tr><th></th><th className="num">{data.previous}</th><th className="num">{version}</th></tr></thead>
            <tbody>
              <tr><td className="text-mute">Requests</td><td className="num">{num(a.requests)}</td><td className="num">{num(b.requests)}</td></tr>
              <tr><td className="text-mute">5xx rate</td><td className="num">{pct(a.errorRate)}</td><td className="num" style={{ color: b.errorRate > a.errorRate * 1.5 && b.errorRate > 0.3 ? '#ff8a8a' : undefined }}>{pct(b.errorRate)}</td></tr>
              <tr><td className="text-mute">p95</td><td className="num">{ms(a.p95)}</td><td className="num" style={{ color: b.p95 > a.p95 * 1.3 ? '#ffb38a' : undefined }}>{ms(b.p95)}</td></tr>
              <tr><td className="text-mute">Average</td><td className="num">{ms(a.avg)}</td><td className="num">{ms(b.avg)}</td></tr>
              <tr><td className="text-mute">Served from</td><td className="num text-[11.5px]"><HoverTip tip={exact(a.first)}>{time(a.first, true)}</HoverTip></td><td className="num text-[11.5px]"><HoverTip tip={exact(b.first)}>{time(b.first, true)}</HoverTip></td></tr>
              {(data.runtime || data.previousRuntime) && (() => {
                const ra = data.previousRuntime || {};
                const rb = data.runtime || {};
                const worse = (x: number | null, y: number | null, rel: number, abs: number) => x != null && y != null && y > x * rel && y - x > abs;
                const mbh = (v: number | null) => (v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)} MB/h`);
                const leak = data.evidence?.some((e: any) => e.type === 'memory_leak');
                return (<>
                  <tr><td colSpan={3} className="!pt-4 text-[10.5px] uppercase tracking-[.08em] text-mute">Runtime, per instance</td></tr>
                  <tr><td className="text-mute">Heap used</td><td className="num">{ra.heapUsed != null ? `${num(ra.heapUsed)} MB` : '—'}</td><td className="num" style={{ color: worse(ra.heapUsed, rb.heapUsed, 1.3, 20) ? '#ffb38a' : undefined }}>{rb.heapUsed != null ? `${num(rb.heapUsed)} MB` : '—'}</td></tr>
                  <tr><td className="text-mute" title="Least-squares slope of heap used over the time each version served">Heap growth</td><td className="num">{mbh(ra.heapGrowth)}</td><td className="num" style={{ color: leak ? '#ff8a8a' : undefined }}>{mbh(rb.heapGrowth)}</td></tr>
                  <tr><td className="text-mute">RSS</td><td className="num">{ra.rss != null ? `${num(ra.rss)} MB` : '—'}</td><td className="num">{rb.rss != null ? `${num(rb.rss)} MB` : '—'}</td></tr>
                  <tr><td className="text-mute">{rb.cpuUtil != null ? 'CPU utilization' : 'CPU'}</td><td className="num">{pct(ra.cpuUtil ?? ra.cpu)}</td><td className="num" style={{ color: worse(ra.cpuUtil ?? ra.cpu, rb.cpuUtil ?? rb.cpu, 1.3, 5) ? '#ffb38a' : undefined }}>{pct(rb.cpuUtil ?? rb.cpu)}</td></tr>
                  <tr><td className="text-mute">Event loop p99</td><td className="num">{ms(ra.elP99)}</td><td className="num" style={{ color: worse(ra.elP99, rb.elP99, 1.5, 10) ? '#ffb38a' : undefined }}>{ms(rb.elP99)}</td></tr>
                </>);
              })()}
            </tbody>
          </table>
          </div>
        )}
      </Card>
      <div className="flex flex-col gap-3 min-w-0">
      {(data.evidence?.length > 0 || data.newErrors?.length > 0) && (
        <Card title="Evidence">
          <ul className="flex flex-col gap-1.5 list-disc pl-4">{data.evidence.map((e: any, i: number) => <li key={i}>{e.text}</li>)}</ul>
          {data.newErrors.length > 0 && (
            <div className="mt-3 flex flex-col">
              {data.newErrors.map((e: any) => (
                <button key={e.fingerprint} className="text-left flex items-center gap-2 py-1.5 border-b border-[#1d1d26] last:border-0 hover:text-white" onClick={() => nav(link(`/errors/${e.fingerprint}`))}>
                  <StateTag kind="serious">new</StateTag><span className="text-[#ff9b9b]">{e.class}</span><span className="text-mute truncate">{e.message}</span><span className="ml-auto tabular-nums">{num(e.count)}</span>
                </button>
              ))}
            </div>
          )}
        </Card>
      )}
      <Card title="What changed in the code" sub="queries, outbound calls and methods per request, beyond noise" pad={false}>
        {/* On a phone: each call on its own line, its change and the count under it (0.31.1). */}
        <div className="sm:hidden flex flex-col">
          {(data.changes || []).length === 0 ? <Empty title="No call-pattern changes detected" /> : (data.changes || []).map((c: any, i: number) => (
            <div key={i} className="px-3.5 py-2.5 border-b border-[#1d1d26] last:border-0 flex flex-col gap-1.5">
              <span className="flex items-start gap-2 min-w-0">{icon(c.type)}<span className="mono text-[11.5px] break-all leading-snug">{c.label}</span></span>
              <span className="flex items-center gap-2 pl-5 text-[12px] text-ink2">
                <StateTag kind={c.change === 'gone' || c.change === 'less_frequent' ? 'neutral' : c.change === 'new' ? 'warn' : 'serious'}>{changeLabel(c)}</StateTag>
                <span className="tabular-nums">{c.perRequest != null ? `${num(c.perRequest)} per request` : c.selfMs != null ? `${ms(c.selfMs)} self` : ''}</span>
              </span>
            </div>
          ))}
        </div>
        <div className="hidden sm:block">
        <DataTable rows={data.changes || []} empty={<Empty title="No call-pattern changes detected" />}
          cols={[
            { key: 't', label: 'Call', render: (c: any) => <span className="inline-flex items-center gap-2 min-w-0">{icon(c.type)}<span className="mono text-[11.5px] truncate max-w-[max(150px,calc(60vw-500px))]" title={c.label}>{c.label}</span></span> },
            { key: 'c', label: 'Change', render: (c: any) => <span className="whitespace-nowrap"><StateTag kind={c.change === 'gone' || c.change === 'less_frequent' ? 'neutral' : c.change === 'new' ? 'warn' : 'serious'}>{changeLabel(c)}</StateTag></span> },
            { key: 'p', label: 'Per request', num: true, render: (c: any) => c.perRequest != null ? num(c.perRequest) : c.selfMs != null ? `${ms(c.selfMs)} self` : '—' },
          ]} />
        </div>
      </Card>
      </div>
    </div>
  );
}
