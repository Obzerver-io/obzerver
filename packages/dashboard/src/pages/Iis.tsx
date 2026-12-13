// The IIS screen (0.29.1, Obzerver Plus): Windows servers running IIS, as the OpenTelemetry Collector reports them.
// Each application pool's state and what happened to it (recycles with their reason, crashes, hangs, rapid-fail
// protection), each site's traffic and request queue, and the requests HTTP.sys refused before any app saw them.
import { useNavigate, useParams } from 'react-router-dom';
import { Layers, RefreshCw, ShieldAlert, Globe, Info } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Stat, Ago, CopyButton } from '../components/ui';
import { ChartCard, TimeChart, type SeriesDef } from '../components/charts';
import { PlusTag } from '../components/PlusTag';

// ---------------------------------------------------------------- types (as the API sends them)

type Kind = 'recycle' | 'crash' | 'hang' | 'disabled' | 'idle';
interface WasEvent { ts: number; host: string | null; pool: string | null; kind: Kind; reason: string; eventId: number | null; pid: string | null; exitCode: string | null; message: string }
interface Pool {
  pool: string; host: string | null; state: number | null; stateName: string; tone: 'good' | 'warn' | 'crit' | 'neutral'; uptimeMs: number | null; seenAt: number | null;
  recycles: number; crashes: number; hangs: number; disabled: number; lastEvent: WasEvent | null; refused503: number;
}
interface Site { site: string; requests: number; perSecond: number; rejected: number; queueNow: number; queueMax: number; queueAgeMaxMs: number; connections: number; threads: number }
interface Overview {
  pools: Pool[]; sites: Site[];
  totals: { pools: number; running: number; down: number; recycles: number; crashes: number; hangs: number; refused503: number; requests: number; rejected: number };
  stepMs: number; series: Array<{ ts: number; requests: number; rejected: number; queue: number; refused503: number; recycles: number }>;
  hasMetrics: boolean; hasEvents: boolean; hasHttpErr: boolean;
}
interface Events { events: WasEvent[]; byReason: Array<{ pool: string | null; kind: Kind; reason: string; count: number; last: number }> }
interface HttpErr { ts: number; host: string | null; status: number | null; reason: string; queue: string | null; site: string | null; method: string; url: string; clientIp: string }
interface Errors { total: number; refused503: number; groups: Array<{ status: number | null; reason: string; queue: string | null; count: number; last: number; meaning: string | null; quiet: boolean }>; recent: HttpErr[] }

const KIND: Record<Kind, { label: string; tag: 'crit' | 'warn' | 'neutral' | 'good' }> = {
  disabled: { label: 'pool disabled', tag: 'crit' }, crash: { label: 'crash', tag: 'crit' }, hang: { label: 'hang', tag: 'warn' },
  recycle: { label: 'recycle', tag: 'neutral' }, idle: { label: 'idle shutdown', tag: 'neutral' },
};
/** How long, in words, for uptimes. */
const span = (v: number | null) => (v == null ? '—' : v < 90e3 ? `${Math.round(v / 1000)} s` : v < 5400e3 ? `${Math.round(v / 60e3)} min` : v < 172800e3 ? `${(v / 3600e3).toFixed(1)} h` : `${Math.round(v / 86400e3)} d`);

type Tab = 'pools' | 'events' | 'errors';
const TABS: Tab[] = ['pools', 'events', 'errors'];

// ---------------------------------------------------------------- page

export default function Iis() {
  const meta = useWin().meta;
  if (meta && !meta.plus?.features.includes('iis')) return <PlusOnly />;
  return <IisPage />;
}

function PlusOnly() {
  return (
    <Card title="IIS" sub="part of Obzerver Plus">
      <div className="text-[12.5px] text-ink2">Application pools and why they recycled or crashed, each site's request queue, and the requests HTTP.sys refused, from the OpenTelemetry Collector on your Windows servers, come with Obzerver Plus: Settings → Plus. The .NET apps themselves are traced in Free over OpenTelemetry.</div>
    </Card>
  );
}

function IisPage() {
  const win = useWin();
  const params = useParams();
  const nav = useNavigate();
  const link = useLinkQS();
  const tab: Tab = TABS.includes(params.tab as Tab) ? params.tab as Tab : 'pools';
  const go = (t: Tab) => { if (t !== tab) nav(link(`/iis/${t}`)); };
  const o = useApi<Overview>(`/api/iis${win.q()}`, [win.tick]);
  const d = o.data;
  const header = <PageHeader icon={<Layers size={18} className="text-brand" />} title={<span className="inline-flex items-center gap-2">IIS<PlusTag /></span>}
    sub="Application pools, sites and HTTP.sys on your Windows servers, from the OpenTelemetry Collector running on each of them." />;
  if (o.error) return <div className="flex flex-col gap-4">{header}<ErrorBox error={o.error} /></div>;
  if (!d) return <div className="flex flex-col gap-4">{header}<Spinner /></div>;
  if (!d.hasMetrics && !d.hasEvents && !d.hasHttpErr) return <div className="flex flex-col gap-4">{header}<IisSetupCard /></div>;
  const t = d.totals;
  return (
    <div className="flex flex-col gap-4">
      {header}
      <div className="flex flex-wrap gap-2 -mt-3" role="tablist" aria-label="IIS">
        {([['pools', 'Pools and sites', Layers, t.down || null], ['events', 'Recycles and crashes', RefreshCw, t.recycles + t.crashes + t.hangs || null], ['errors', 'HTTP.sys errors', ShieldAlert, t.refused503 || null]] as const).map(([k, label, Icon, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => go(k)}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
            {n != null && <span className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{n}</span>}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat onClick={() => go('pools')} label="Pools running" value={`${t.running} of ${t.pools}`} color={t.down ? '#ff8a8a' : undefined} sub={t.down ? `${t.down} down` : 'all running'} />
        <Stat onClick={() => go('events')} label="Recycles" value={num(t.recycles)} sub="in this window" />
        <Stat onClick={() => go('events')} label="Crashes" value={num(t.crashes)} color={t.crashes ? '#ff8a8a' : undefined} sub={t.crashes ? 'worker processes that died' : 'none in this window'} />
        <Stat onClick={() => go('events')} label="Hangs" value={num(t.hangs)} color={t.hangs ? '#fab219' : undefined} sub="stopped answering WAS" />
        <Stat onClick={() => go('errors')} label="503 from HTTP.sys" value={num(t.refused503)} color={t.refused503 ? '#ff8a8a' : undefined} sub="never reached the app" />
        <Stat onClick={() => go('pools')} label="Requests" value={num(t.requests)} sub={t.rejected ? `${num(t.rejected)} rejected` : 'none rejected'} />
      </div>
      {tab === 'pools' && <PoolsTab d={d} />}
      {tab === 'events' && <EventsTab />}
      {tab === 'errors' && <ErrorsTab />}
    </div>
  );
}

// ---------------------------------------------------------------- pools and sites

function PoolsTab({ d }: { d: Overview }) {
  const data = d.series.map((x) => ({ ...x, t: x.ts }));
  const traffic: SeriesDef[] = [{ key: 'requests', label: 'Requests', color: '#3987e5', type: 'area' }, { key: 'refused503', label: '503 from HTTP.sys', color: '#d03b3b', type: 'bar' }];
  const queue: SeriesDef[] = [{ key: 'queue', label: 'Longest request queue', color: '#fab219', type: 'line' }];
  // Pool restarts (recycles, crashes, hangs) as marks on the traffic chart.
  const markers = d.series.filter((x) => x.recycles > 0).map((x) => ({ t: x.ts, label: `↻ ${x.recycles}`, color: '#9085e9' }));
  return (
    <>
      <Card title="Application pools" sub="state now, and what WAS reported in this window" pad={false}>
        <DataTable rows={d.pools} rowKey={(p) => `${p.pool}@${p.host}`} initialSort="state" initialDir="asc" cols={[
          { key: 'pool', label: 'Pool', render: (p) => <div className="flex flex-col"><span className="font-medium text-ink">{p.pool}</span>{p.host && <span className="text-mute text-[11.5px] mono">{p.host}</span>}</div>, sort: (p) => p.pool },
          { key: 'state', label: 'State', render: (p) => <StateTag kind={p.tone}>{p.stateName}</StateTag>, sort: (p) => (p.tone === 'crit' ? 0 : p.tone === 'warn' ? 1 : p.tone === 'neutral' ? 2 : 3) },
          { key: 'up', label: 'Up for', num: true, render: (p) => span(p.uptimeMs), sort: (p) => p.uptimeMs ?? -1 },
          { key: 'rec', label: 'Recycles', num: true, render: (p) => num(p.recycles), sort: (p) => p.recycles },
          { key: 'crash', label: 'Crashes', num: true, render: (p) => <span style={{ color: p.crashes ? '#ff8a8a' : undefined }}>{num(p.crashes)}</span>, sort: (p) => p.crashes },
          { key: 'hang', label: 'Hangs', num: true, render: (p) => num(p.hangs), sort: (p) => p.hangs },
          { key: '503', label: '503s', num: true, render: (p) => <span style={{ color: p.refused503 ? '#ff8a8a' : undefined }}>{num(p.refused503)}</span>, sort: (p) => p.refused503 },
          { key: 'last', label: 'Last event', render: (p) => p.lastEvent ? <span className="inline-flex items-center gap-2"><StateTag kind={KIND[p.lastEvent.kind].tag}>{p.lastEvent.reason}</StateTag><Ago ts={p.lastEvent.ts} className="text-mute" /></span> : <span className="text-mute">—</span>, sort: (p) => p.lastEvent?.ts ?? 0 },
        ]} />
      </Card>
      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-4">
        <ChartCard title="Requests" sub="all sites" series={traffic}>
          <TimeChart data={data} series={traffic} fmt={(v) => num(v)} markers={markers} />
        </ChartCard>
        <ChartCard title="Request queue" sub="longest queue of any site" series={queue}>
          <TimeChart data={data} series={queue} fmt={(v) => num(v)} />
        </ChartCard>
      </div>
      <Card title="Sites" sub="traffic, the request queue, connections and threads" pad={false}>
        <DataTable rows={d.sites} rowKey={(s) => s.site} initialSort="req" cols={[
          { key: 'site', label: 'Site', render: (s) => <span className="inline-flex items-center gap-2 font-medium text-ink"><Globe size={13} className="text-mute" />{s.site}</span>, sort: (s) => s.site },
          { key: 'req', label: 'Requests', num: true, render: (s) => <span>{num(s.requests)} <span className="text-mute">· {s.perSecond.toFixed(1)}/s</span></span>, sort: (s) => s.requests },
          { key: 'rej', label: 'Rejected', num: true, render: (s) => <span style={{ color: s.rejected ? '#ff8a8a' : undefined }}>{num(s.rejected)}</span>, sort: (s) => s.rejected },
          { key: 'q', label: 'Queue now · max', num: true, render: (s) => <span><span style={{ color: s.queueMax > 100 ? '#fab219' : undefined }}>{num(s.queueNow)} · {num(s.queueMax)}</span></span>, sort: (s) => s.queueMax },
          { key: 'age', label: 'Longest wait in queue', num: true, render: (s) => ms(s.queueAgeMaxMs), sort: (s) => s.queueAgeMaxMs },
          { key: 'conn', label: 'Connections', num: true, render: (s) => num(s.connections), sort: (s) => s.connections },
          { key: 'thr', label: 'Threads', num: true, render: (s) => num(s.threads), sort: (s) => s.threads },
        ]} />
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- WAS events

function EventsTab() {
  const win = useWin();
  const ev = useApi<Events>(`/api/iis/events${win.q()}`, [win.tick]);
  if (ev.error) return <ErrorBox error={ev.error} />;
  if (!ev.data) return <Spinner />;
  const e = ev.data;
  return (
    <>
      <Card title="Why pools restarted" sub="each pool and reason, worst first" pad={false}>
        <DataTable rows={e.byReason} rowKey={(r) => `${r.pool}|${r.reason}`} initialSort="kind" initialDir="asc"
          empty={<Empty title="No WAS events in this window">Recycles, crashes and hangs show here from the System event log (Microsoft-Windows-WAS).</Empty>} cols={[
            { key: 'pool', label: 'Pool', render: (r) => <span className="font-medium text-ink">{r.pool ?? '—'}</span>, sort: (r) => r.pool ?? '' },
            { key: 'kind', label: 'What happened', render: (r) => <span className="inline-flex items-center gap-2"><StateTag kind={KIND[r.kind].tag}>{KIND[r.kind].label}</StateTag>{r.reason}</span>, sort: (r) => ['disabled', 'crash', 'hang', 'recycle', 'idle'].indexOf(r.kind) },
            { key: 'n', label: 'Times', num: true, render: (r) => num(r.count), sort: (r) => r.count },
            { key: 'last', label: 'Last', render: (r) => <Ago ts={r.last} />, sort: (r) => r.last },
          ]} />
      </Card>
      <Card title="Events" sub="newest first" pad={false}>
        <DataTable rows={e.events} rowKey={(x, i) => `${x.ts}-${i}`} paged noun="events" cols={[
          { key: 'ts', label: 'When', render: (x) => <Ago ts={x.ts} />, sort: (x) => x.ts },
          { key: 'host', label: 'Server', render: (x) => <span className="mono text-ink2">{x.host ?? '—'}</span>, sort: (x) => x.host ?? '' },
          { key: 'pool', label: 'Pool', render: (x) => x.pool ?? '—', sort: (x) => x.pool ?? '' },
          { key: 'what', label: 'What happened', render: (x) => <span className="inline-flex items-center gap-2"><StateTag kind={KIND[x.kind].tag}>{KIND[x.kind].label}</StateTag>{x.reason}</span>, sort: (x) => x.reason },
          { key: 'detail', label: 'Details', render: (x) => <span className="text-mute text-[12px]">{[x.eventId ? `event ${x.eventId}` : null, x.pid ? `process ${x.pid}` : null, x.exitCode ? `exit code ${x.exitCode}` : null].filter(Boolean).join(' · ') || '—'}</span> },
        ]} />
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- HTTP.sys

function ErrorsTab() {
  const win = useWin();
  const er = useApi<Errors>(`/api/iis/errors${win.q()}`, [win.tick]);
  if (er.error) return <ErrorBox error={er.error} />;
  if (!er.data) return <Spinner />;
  const e = er.data;
  return (
    <>
      <Card title="Refused by HTTP.sys" sub="grouped by status, reason and pool; these never reached your app, so its traces don't show them" pad={false}>
        <DataTable rows={e.groups} rowKey={(g) => `${g.status}|${g.reason}|${g.queue}`}
          empty={<Empty title="No HTTP.sys errors in this window">Lines from the HTTPERR log show here when the collector reads it.</Empty>} cols={[
            { key: 'status', label: 'Status', render: (g) => <span className="mono" style={{ color: g.status === 503 ? '#ff8a8a' : undefined }}>{g.status ?? '—'}</span>, sort: (g) => g.status ?? 0 },
            { key: 'reason', label: 'Reason', render: (g) => <div className={`flex flex-col ${g.quiet ? 'opacity-60' : ''}`}><span className="mono text-ink">{g.reason}</span>{g.meaning && <span className="text-mute text-[12px]">{g.meaning}</span>}</div>, sort: (g) => g.reason },
            { key: 'pool', label: 'Pool', render: (g) => g.queue ?? '—', sort: (g) => g.queue ?? '' },
            { key: 'n', label: 'Requests', num: true, render: (g) => num(g.count), sort: (g) => g.count },
            { key: 'last', label: 'Last', render: (g) => <Ago ts={g.last} />, sort: (g) => g.last },
          ]} />
      </Card>
      {e.recent.length > 0 && <Card title="Latest" sub="the refused requests themselves" pad={false}>
        <DataTable rows={e.recent} rowKey={(x, i) => `${x.ts}-${i}`} paged noun="requests" cols={[
          { key: 'ts', label: 'When', render: (x) => <Ago ts={x.ts} />, sort: (x) => x.ts },
          { key: 'host', label: 'Server', render: (x) => <span className="mono text-ink2">{x.host ?? '—'}</span> },
          { key: 's', label: 'Status', render: (x) => <span className="mono">{x.status ?? '—'} {x.reason}</span> },
          { key: 'pool', label: 'Pool', render: (x) => x.queue ?? '—' },
          { key: 'url', label: 'Request', render: (x) => <span className="mono text-ink2">{x.method} {x.url}</span> },
          { key: 'ip', label: 'Client', render: (x) => <span className="mono text-mute">{x.clientIp}</span> },
        ]} />
      </Card>}
    </>
  );
}

// ---------------------------------------------------------------- setup

export const COLLECTOR_YAML = `receivers:
  iis:
    collection_interval: 30s
  windowseventlog/system:
    channel: System
  filelog/httperr:
    include: ['C:\\Windows\\System32\\LogFiles\\HTTPERR\\*.log']
processors:
  resourcedetection:
    detectors: [system]
  resource:
    attributes:
      - { key: service.name, value: iis, action: upsert }
  filter/was-only:
    logs:
      log_record: ['body["provider"]["name"] != "Microsoft-Windows-WAS"']
  filter/no-headers:
    logs:
      log_record: ['IsMatch(body, "^#")']
  batch: {}
exporters:
  otlphttp:
    endpoint: https://obzerver.example.com
    headers: { x-obzerver-key: "<ingest key>" }
service:
  pipelines:
    metrics: { receivers: [iis], processors: [resourcedetection, resource, batch], exporters: [otlphttp] }
    logs/was: { receivers: [windowseventlog/system], processors: [filter/was-only, resourcedetection, resource, batch], exporters: [otlphttp] }
    logs/httperr: { receivers: [filelog/httperr], processors: [filter/no-headers, resourcedetection, resource, batch], exporters: [otlphttp] }`;

export function IisSetupCard() {
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Info size={14} className="text-mute" />Connect a Windows server</span>} sub="the OpenTelemetry Collector (contrib), on each server running IIS">
      <div className="flex flex-col gap-3 text-[12.5px] text-ink2">
        <ol className="list-decimal pl-5 flex flex-col gap-1.5">
          <li>Install the <b className="text-ink">OpenTelemetry Collector Contrib</b> for Windows (the MSI), as a service.</li>
          <li>Put this in its <span className="mono">config.yaml</span>, with your server's address and an ingest key (Settings → API keys).</li>
          <li>Restart the service. Pools and sites show here within a minute; recycles, crashes and HTTP.sys errors as they happen.</li>
        </ol>
        <div className="relative">
          <pre className="code whitespace-pre overflow-x-auto max-h-[360px]">{COLLECTOR_YAML}</pre>
          <div className="absolute top-2 right-2"><CopyButton text={COLLECTOR_YAML} className="btn btn-ghost h-7" /></div>
        </div>
        <div className="text-mute">Your .NET apps on IIS report their requests, errors and runtime over OpenTelemetry as before (Connect an app → .NET): this adds what IIS itself sees around them.</div>
      </div>
    </Card>
  );
}
