import { useSearchParams } from 'react-router-dom';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Rocket, Database, Globe, Box } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, time, ago } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag } from '../components/ui';

const VERDICT: Record<string, { kind: 'crit' | 'warn' | 'good' | 'neutral'; label: string }> = {
  regression: { kind: 'crit', label: 'Regression' },
  changed: { kind: 'warn', label: 'Changed' },
  clean: { kind: 'good', label: 'Clean' },
  not_enough_data: { kind: 'neutral', label: 'Not enough data' },
  baseline: { kind: 'neutral', label: 'Baseline' },
};

export default function Releases() {
  const win = useWin();
  const { data, error } = useApi<any[]>(`/api/releases${win.q()}`, [win.tick]);
  const [sp] = useSearchParams();
  const [open, setOpen] = useState<{ service: string; version: string } | null>(sp.get('version') ? { service: sp.get('service') || '', version: sp.get('version')! } : null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const sel = open || (data[0] ? { service: data[0].service, version: data[0].version } : null);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Rocket size={18} className="text-brand" />} title="Releases"
        sub={<>Each <span className="mono">serviceVersion</span> compared with the one before it: 5xx rate, latency, new error groups, and what changed in the code path.</>} />
      {data.length === 0 ? <Card><Empty title="No releases yet">Set serviceVersion (or OBZERVER_VERSION / GIT_SHA) so every request is tagged with the release that served it.</Empty></Card> : (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(380px,40%)_1fr] gap-3 items-start">
          <Card pad={false}>
            <DataTable rows={data} rowKey={(r: any) => r.service + r.version} onRow={(r: any) => setOpen({ service: r.service, version: r.version })}
              cols={[
                { key: 'v', label: 'Release', render: (r: any) => <div className={sel && sel.service === r.service && sel.version === r.version ? 'text-brand2' : ''}><div className="mono font-medium">{r.version}</div><div className="text-mute text-[11px]">{r.service}</div></div> },
                { key: 'verdict', label: 'Verdict', render: (r: any) => <StateTag kind={VERDICT[r.verdict]?.kind || 'neutral'}>{VERDICT[r.verdict]?.label || r.verdict}</StateTag> },
                { key: 'f', label: 'Deployed', num: true, render: (r: any) => <span className="text-ink2">{ago(r.first)}</span> },
                { key: 'n', label: 'Requests', num: true, render: (r: any) => num(r.requests) },
              ]} />
          </Card>
          {sel && <ReleaseDetail service={sel.service} version={sel.version} />}
        </div>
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
    <div className="flex flex-col gap-3">
      <Card title={<span className="flex items-center gap-2"><span className="mono">{service}@{version}</span><StateTag kind={v.kind}>{v.label}</StateTag></span>} sub={data.previous ? `vs ${data.previous}` : undefined}>
        <div className="text-[13px] leading-relaxed">{data.summary}</div>
        {a && (
          <table className="tbl mt-3">
            <thead><tr><th></th><th className="num">{data.previous}</th><th className="num">{version}</th></tr></thead>
            <tbody>
              <tr><td className="text-mute">Requests</td><td className="num">{num(a.requests)}</td><td className="num">{num(b.requests)}</td></tr>
              <tr><td className="text-mute">5xx rate</td><td className="num">{pct(a.errorRate)}</td><td className="num" style={{ color: b.errorRate > a.errorRate * 1.5 && b.errorRate > 0.3 ? '#ff8a8a' : undefined }}>{pct(b.errorRate)}</td></tr>
              <tr><td className="text-mute">p95</td><td className="num">{ms(a.p95)}</td><td className="num" style={{ color: b.p95 > a.p95 * 1.3 ? '#ffb38a' : undefined }}>{ms(b.p95)}</td></tr>
              <tr><td className="text-mute">Average</td><td className="num">{ms(a.avg)}</td><td className="num">{ms(b.avg)}</td></tr>
              <tr><td className="text-mute">Served</td><td className="num text-[11.5px]">{time(a.first, true)}</td><td className="num text-[11.5px]">{time(b.first, true)}</td></tr>
            </tbody>
          </table>
        )}
      </Card>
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
        <DataTable rows={data.changes || []} empty={<Empty title="No call-pattern changes detected" />}
          cols={[
            { key: 't', label: 'Call', render: (c: any) => <span className="inline-flex items-center gap-2 min-w-0">{icon(c.type)}<span className="mono text-[11.5px] truncate max-w-[420px]">{c.label}</span></span> },
            { key: 'c', label: 'Change', render: (c: any) => <StateTag kind={c.change === 'gone' || c.change === 'less_frequent' ? 'neutral' : c.change === 'new' ? 'warn' : 'serious'}>{changeLabel(c)}</StateTag> },
            { key: 'p', label: 'Per request now', num: true, render: (c: any) => c.perRequest != null ? num(c.perRequest) : c.selfMs != null ? `${ms(c.selfMs)} self` : '—' },
          ]} />
      </Card>
    </div>
  );
}
