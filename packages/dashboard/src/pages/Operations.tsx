import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Activity, Workflow, Search, X, Globe, Braces, Network, Zap } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, DataTable, OpName, Spark, PageHeader, Empty, ShareBar, METHOD_COLORS, GRAPHQL_METHODS, Ago, StateTag } from '../components/ui';
import { RateLimitCard } from '../components/RateLimit';
import { TimeChart, ChartCard, SERIES, STATUS, withBand, usualSeries } from '../components/charts';
import { opLink, HistoryNote } from './Overview';
import { Input } from '../components/form';

export default function Operations({ kind }: { kind: 'http' | 'job' }) {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [sp, setSp] = useSearchParams();
  const SORTS = ['calls', 'rpm', 'avg', 'p95', 'fail', 'time', 'last', 'qw', 'name', 'service'];
  const initialSort = SORTS.includes(sp.get('sort') || '') ? sp.get('sort')! : 'calls';
  const { data: all, error } = useApi<any[]>(`/api/operations${win.q({ kind })}`, [win.tick, kind]);
  const ov = useApi<any>(`/api/overview${win.q()}`, [win.tick]);
  const isJob = kind === 'job';
  // Requests come in tabs: HTTP routes, GraphQL operations (stored as QUERY/MUTATION/SUBSCRIPTION requests),
  // gRPC methods (stored as GRPC requests), Next.js server actions (stored as ACTION requests) and (0.32.7) tRPC
  // procedures (stored as TRPC requests, named QUERY user.byId).
  const protocolOf = (o: any): 'http' | 'graphql' | 'grpc' | 'action' | 'trpc' => { const m = o.method || o.name.split(' ')[0]; return m === 'TRPC' ? 'trpc' : GRAPHQL_METHODS.includes(m) ? 'graphql' : m === 'GRPC' ? 'grpc' : m === 'ACTION' ? 'action' : 'http'; };
  const count = (p: string) => (all || []).filter((o) => protocolOf(o) === p).length;
  const gqlCount = count('graphql');
  const grpcCount = count('grpc');
  const actionCount = count('action');
  const trpcCount = count('trpc');
  // 0.32.7: a tab is there for apps that use it (the SDK reports tRPC once @trpc/server is loaded), even in a window
  // with no calls, or when the window has some (apps in other languages, over OpenTelemetry); otherwise it's left out.
  // The same for GraphQL and gRPC: an app reports 'graphql' and 'grpc' once it loads them.
  const uses = (name: string) => (win.meta?.services || []).some((x) => (!win.service || x.id === win.service) && x.frameworks.some((f) => f === name || f.startsWith(`${name}@`)));
  const usesTrpc = uses('trpc'), usesGraphql = uses('graphql'), usesGrpc = uses('grpc');
  const tabParam = sp.get('tab');
  const tab: 'http' | 'graphql' | 'grpc' | 'action' | 'trpc' | null = isJob ? null : tabParam === 'graphql' || tabParam === 'grpc' || tabParam === 'action' || tabParam === 'trpc' ? tabParam : 'http';
  const graphql = tab === 'graphql';
  const grpc = tab === 'grpc';
  const action = tab === 'action';
  const trpc = tab === 'trpc';
  const data = all && tab ? all.filter((o) => protocolOf(o) === tab) : all;
  // With GraphQL or gRPC present, each tab charts only its own requests (the Overview's charts cover all of them).
  const split = !isJob && gqlCount + grpcCount + actionCount + trpcCount > 0;
  const own = useApi<any>(split ? `/api/operations/series${win.q({ protocol: tab! })}` : null, [win.tick, tab, split]);
  // Filters live in the URL, so a filtered list can be shared and survives a reload.
  const methods = (sp.get('method') || '').split(',').filter(Boolean);
  const numParam = (k: string) => { const v = sp.get(k); return v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v); };
  const avgMin = numParam('avgMin'), avgMax = numParam('avgMax'), callsMin = numParam('callsMin'), callsMax = numParam('callsMax');
  // Built from the live URL, not the last render, so quick successive edits never drop each other.
  const setParams = (kv: Record<string, string | null>) => setSp(() => {
    const n = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(kv)) { if (v === null || v === '') n.delete(k); else n.set(k, v); }
    return n;
  }, { replace: true });
  const setParam = (k: string, v: string | null) => setParams({ [k]: v });
  // A tRPC procedure's type (QUERY, MUTATION) is the first word of its name; its stored method is TRPC.
  const methodOf = (o: any): string => (o.method && o.method !== 'TRPC' ? o.method : '') || (o.name.includes(' ') ? o.name.slice(0, o.name.indexOf(' ')) : '');
  // The common methods are always offered (a method with no routes in this window just matches nothing), plus any others seen.
  const STD = graphql || trpc ? GRAPHQL_METHODS : action ? [] : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const allMethods = [...STD, ...[...new Set((data || []).map(methodOf).filter(Boolean))].filter((m) => !STD.includes(m)).sort()];
  const filtering = methods.length > 0 || avgMin != null || avgMax != null || callsMin != null || callsMax != null;
  const rows = (data || []).filter((o) => (!q || o.name.toLowerCase().includes(q.toLowerCase()) || o.service.toLowerCase().includes(q.toLowerCase()))
    && (!methods.length || methods.includes(methodOf(o)))
    && (avgMin == null || (o.avg ?? 0) >= avgMin) && (avgMax == null || (o.avg ?? 0) <= avgMax)
    && (callsMin == null || o.calls >= callsMin) && (callsMax == null || o.calls <= callsMax));
  const maxTime = Math.max(1, ...rows.map((r) => r.totalTime));
  // Normal range for this hour (from long-term history) and release markers, as on the Overview and route pages.
  const band = ov.data && !split ? (isJob ? ov.data.jobBand : ov.data.band) : null;
  const series = split ? (own.data?.points || []).map((p: any) => ({ ...p, ok: p.count - p.failed })) : ov.data ? withBand((isJob ? ov.data.jobSeries : ov.data.series).points, band) : [];
  const usual = usualSeries(band);
  // Releases of the apps on this page (Jobs: only apps that run jobs).
  const pageServices = new Set((data || []).map((o) => o.service));
  const markers = (win.meta?.versions || []).filter((v) => (win.service ? v.service === win.service : pageServices.has(v.service)) && v.first > win.from && v.first < win.to)
    .map((v) => ({ t: v.first, label: win.service ? v.version : `${v.service}@${v.version}` }));
  const thr: any[] = trpc
    ? [{ key: 's2xx', label: 'OK', color: SERIES[0], type: 'bar' as const, stack: 's' }, { key: 's4xx', label: 'Rejected', hint: 'BAD_REQUEST, NOT_FOUND, UNAUTHORIZED, FORBIDDEN…: the procedure turned the call down', color: STATUS.warn, type: 'bar' as const, stack: 's' }, { key: 's5xx', label: 'Failed', hint: 'INTERNAL_SERVER_ERROR…: the procedure threw', color: STATUS.crit, type: 'bar' as const, stack: 's' }]
    : grpc
    ? [{ key: 's2xx', label: 'OK', color: SERIES[0], type: 'bar' as const, stack: 's' }, { key: 's4xx', label: 'Rejected', hint: 'NOT_FOUND, INVALID_ARGUMENT, PERMISSION_DENIED…', color: STATUS.warn, type: 'bar' as const, stack: 's' }, { key: 's5xx', label: 'Failed', hint: 'UNAVAILABLE, INTERNAL, DEADLINE_EXCEEDED…', color: STATUS.crit, type: 'bar' as const, stack: 's' }]
    : graphql || action
    ? [{ key: 'ok', label: 'Succeeded', color: SERIES[0], type: 'bar' as const, stack: 'g' }, { key: 'failed', label: 'Failed', hint: action ? 'The action threw' : 'A resolver threw, even when HTTP said 200', color: STATUS.crit, type: 'bar' as const, stack: 'g' }]
    : isJob
    ? [{ key: 'count', label: 'Runs', color: SERIES[2], type: 'bar' as const, stack: 'a' }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'bar' as const, stack: 'a' }]
    : [{ key: 's2xx', label: '2xx/3xx', color: SERIES[0], type: 'bar' as const, stack: 's' }, { key: 's4xx', label: '4xx', color: STATUS.warn, type: 'bar' as const, stack: 's' }, { key: 's5xx', label: '5xx', color: STATUS.crit, type: 'bar' as const, stack: 's' }];
  if (usual) thr.push(usual.calls);
  const lat: any[] = isJob
    ? [{ key: 'p95', label: 'Duration p95', color: SERIES[1], type: 'line' as const }, { key: 'queueWaitP95', label: 'Queue wait p95', color: SERIES[6], type: 'line' as const }]
    : [{ key: 'p95', label: 'p95', color: SERIES[1], type: 'line' as const }, { key: 'avg', label: 'Average', color: SERIES[0], type: 'line' as const }];
  if (usual) lat.unshift({ ...usual.p95, label: isJob ? "Normal duration p95" : "Normal p95" });
  const tabs = ([['http', 'HTTP', Globe, all ? all.length - gqlCount - grpcCount - actionCount - trpcCount : null], ...(actionCount || action ? [['action', 'Server actions', Zap, all ? actionCount : null]] : []), ...(trpcCount || trpc || usesTrpc ? [['trpc', 'tRPC', ProcedureIcon as unknown as typeof Globe, all ? trpcCount : null]] : []), ...(gqlCount || graphql || usesGraphql ? [['graphql', 'GraphQL', Braces, all ? gqlCount : null]] : []), ...(grpcCount || grpc || usesGrpc ? [['grpc', 'gRPC', Network, all ? grpcCount : null]] : [])] as Array<[string, string, typeof Globe, number | null]>);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={isJob ? <Workflow size={18} className="text-brand" /> : <Activity size={18} className="text-brand" />} title={isJob ? 'Jobs' : 'Requests'}
        sub={isJob ? 'Queue consumers (BullMQ) and cron runs, with queue wait, attempts and failures.'
          : graphql ? 'Every GraphQL operation, by its name (anonymous ones by their root fields). A resolver that throws fails the request even when HTTP says 200.'
          : action ? 'Every Next.js server action, by its exported name (inline ones by their file). Each one is a POST to the page that calls it; here they are apart, as the functions you wrote.'
          : trpc ? 'Every tRPC procedure, by its path and type, in Next.js, Express or Fastify; a batch is split into its procedures, each with its own time. BAD_REQUEST, NOT_FOUND, UNAUTHORIZED and the like are rejections; INTERNAL_SERVER_ERROR is a failure.'
          : grpc ? 'Every gRPC method the app serves, by service and method, all four call styles. NOT_FOUND, INVALID_ARGUMENT and the like are rejections; UNAVAILABLE, INTERNAL and the like are failures.'
          : 'Every HTTP route, by its route template. Click a route to see its executions.'} />
      {tab && tabs.length > 1 && (
        // Closer to the title than the page's usual gap, with a little space kept.
        <div className="flex gap-2 -mt-3" role="tablist" aria-label="Request type">
          {/* 0.32.7: each tab only for apps that use it (server actions: Next.js; tRPC, GraphQL, gRPC: reported by the SDK, or calls in the window). */}
          {tabs.map(([k, label, Icon, n]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setParams({ tab: k === 'http' ? null : k, method: null })}
              className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
              {/* Icon, label and count on one centre line: each a box of its own height, centred by the flex row. */}
              <Icon size={14} className={`shrink-0 block ${tab === k ? 'text-brand' : 'text-mute'}`} /><span className="leading-none">{label}</span>
              {n != null && <span className={`inline-flex items-center h-[18px] leading-none text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{n}</span>}
            </button>
          ))}
        </div>
      )}
      {(data?.[0] as any)?.fromHistory && <HistoryNote note="This window reaches past the raw data, so routes come from hourly summaries (latency within ~5%). Executions and traces are only kept for the raw-data period." />}
      {series.length > 0 && !(graphql && !gqlCount) && !(grpc && !grpcCount) && !(action && !actionCount) && !(trpc && !trpcCount) && (
        <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3">
          <ChartCard title={isJob ? 'Runs' : 'Throughput'} series={thr}><TimeChart data={series} series={thr} height={150} fmt={(v) => num(v)} markers={markers} /></ChartCard>
          <ChartCard title={isJob ? 'Duration & queue wait' : 'Latency'} series={lat}><TimeChart data={series} series={lat} height={150} fmt={(v) => ms(v)} markers={markers} /></ChartCard>
        </div>
      )}
      {!isJob && !graphql && !grpc && !action && !trpc && <RateLimitCard />}
      <Card pad={false} title={`${rows.length}${filtering && data ? ` of ${data.length}` : ''} ${isJob ? 'job' : graphql ? 'operation' : grpc ? 'method' : action ? 'action' : trpc ? 'procedure' : 'route'}${(filtering ? data?.length : rows.length) === 1 ? '' : 's'}`} right={
        <RouteSearch q={q} setQ={setQ} ops={data || []} label={isJob ? 'jobs' : graphql ? 'operations' : grpc ? 'methods' : action ? 'actions' : trpc ? 'procedures' : 'routes'} onPick={(o) => nav(link(opLink(kind, o.service, o.name)))} />
      }>
        {/* Two parts on one row: the method filter at the start, the number filters at the end. */}
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 px-4 pt-3 pb-1 text-[12px]">
          {!isJob && !grpc && !action && allMethods.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-mute">{graphql || trpc ? 'Type' : 'Method'}</span>
              <div className="seg">
                <button className={!methods.length ? 'on' : ''} onClick={() => setParam('method', null)}>All</button>
                {allMethods.map((m) => (
                  <button key={m} className={`mono font-semibold ${methods.includes(m) ? 'on' : ''}`} style={{ color: METHOD_COLORS[m] || undefined }} onClick={() => setParam('method', (methods.includes(m) ? methods.filter((x) => x !== m) : [...methods, m]).join(',') || null)}>{m}</button>
                ))}
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 ml-auto">
          <RangeFilter label="Mean duration" unit="ms" min={avgMin} max={avgMax} onChange={(a, b) => setParams({ avgMin: a, avgMax: b })} />
          <RangeFilter label={isJob ? 'Runs' : 'Calls'} min={callsMin} max={callsMax} onChange={(a, b) => setParams({ callsMin: a, callsMax: b })} />
          {filtering && <button className="btn btn-ghost h-7 text-[12px]" onClick={() => setParams({ method: null, avgMin: null, avgMax: null, callsMin: null, callsMax: null })}><X size={12} />Clear filters</button>}
          </div>
        </div>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
             <DataTable key={initialSort} rows={rows} paged resetKey={`${tab}|${q}|${sp.get('method')}|${sp.get('avgMin')}|${sp.get('avgMax')}|${sp.get('callsMin')}|${sp.get('callsMax')}|${win.service}|${win.env}`} initialSort={initialSort} initialDir={initialSort === 'name' || initialSort === 'service' ? 'asc' : 'desc'} onRow={(o) => nav(link(opLink(kind, o.service, o.name)))} rowKey={(o) => o.service + o.name}
              noun={isJob ? 'jobs' : graphql ? 'operations' : grpc ? 'methods' : action ? 'actions' : trpc ? 'procedures' : 'routes'}
              empty={data.length > 0
                ? <Empty title={`No ${isJob ? 'jobs' : graphql ? 'operations' : grpc ? 'methods' : action ? 'actions' : trpc ? 'procedures' : 'routes'} match the filters`}>Change or clear the filters above to see more.</Empty>
                : trpc
                ? <Empty title="No tRPC procedures in this window">Nothing to set up: every procedure is recorded by its path with @trpc/server 11 on Express, Fastify or a Next.js route handler.</Empty>
                : action
                ? <Empty title="No server actions in this window">With @obzerver/next, every server action is recorded by its name; nothing else to set up.</Empty>
                : grpc
                ? <Empty title="No gRPC calls in this window">Nothing to set up: every method served with @grpc/grpc-js is recorded, and so are OpenTelemetry gRPC server spans.</Empty>
                : graphql
                ? <Empty title="No GraphQL operations in this window">Nothing to set up: the SDK names each request after its operation with Apollo Server, Mercurius, graphql-yoga or graphql-http (graphql-js 16 or 17).</Empty>
                : <Empty title={isJob ? 'No jobs in this window' : 'No requests in this window'}>{isJob ? 'Wrap processors with obzerver.bullmq(), obzerver.job() or obzerver.cron().' : 'Send some traffic to an instrumented app.'}</Empty>}
              cols={[
                // The route gets 290px, room on a laptop for the path next to a 429 tag; the application column keeps
                // the width it had.
                { key: 'name', label: isJob ? 'Job' : graphql ? 'Operation' : grpc ? 'Method' : action ? 'Action' : trpc ? 'Procedure' : 'Route', width: 290, sort: (o) => o.name, render: (o) => (
                  <div className="min-w-[220px] flex items-center gap-2"><OpName name={o.name} />
                    {(o as any).s429 > 0 && <span className="shrink-0" title={`${(o as any).s429} requests answered 429 Too Many Requests`}><StateTag kind="warn">429 ×{num((o as any).s429)}</StateTag></span>}
                  </div>
                ) },
                { key: 'service', label: 'Application', width: 118, sort: (o) => o.service, render: (o) => <span className="text-ink2 inline-block min-w-[94px]">{o.service}</span> },
                ...(isJob ? [{ key: 'queue', label: 'Queue', sort: (o: any) => o.queue || '', render: (o: any) => <span className="pill">{o.queue || 'default'}</span> }] : []),
                { key: 'spark', label: 'Volume', render: (o) => <Spark data={o.spark} color={SERIES[0]} w={64} h={18} /> },
                { key: 'calls', label: isJob ? 'Runs' : 'Calls', num: true, sort: (o) => o.calls, render: (o) => num(o.calls) },
                { key: 'rpm', label: 'Per min', num: true, sort: (o) => o.rpm, render: (o) => num(o.rpm) },
                { key: 'avg', label: 'Avg', num: true, sort: (o) => o.avg, render: (o) => ms(o.avg) },
                { key: 'p95', label: 'p95', num: true, sort: (o) => o.p95, render: (o) => ms(o.p95) },
                ...(isJob ? [{ key: 'qw', label: 'Wait p95', num: true, sort: (o: any) => o.queueWaitP95 || 0, render: (o: any) => <span style={{ color: o.queueWaitP95 > 1000 ? STATUS.serious : undefined }}>{ms(o.queueWaitP95)}</span> }] : []),
                { key: 'db', label: 'In database', num: true, sort: (o: any) => o.dbShare ?? -1, render: (o: any) => o.dbShare == null ? <span className="text-mute">—</span> : (
                  <span className="inline-flex items-center gap-2 justify-end" title="Share of this route's time spent in database calls (from executions whose spans were kept)">
                    <span className="inline-block min-w-[40px]" style={{ color: o.dbShare >= 50 ? STATUS.serious : undefined }}>{pct(o.dbShare)}</span>
                    <ShareBar value={o.dbShare} max={100} color={o.dbShare >= 50 ? STATUS.serious : SERIES[3]} w={40} />
                  </span>
                ) },
                { key: 'fail', label: 'Failure', num: true, sort: (o) => o.failureRate, render: (o) => <span style={{ color: o.failureRate >= 5 ? '#ff7070' : o.failureRate > 1 ? '#ffb38a' : o.failureRate > 0 ? 'var(--color-ink2)' : 'var(--color-mute)' }}>{pct(o.failureRate)}</span> },
                { key: 'time', label: 'Total time', num: true, sort: (o) => o.totalTime, render: (o) => <span className="inline-flex items-center gap-2"><span className="inline-block min-w-[52px]">{ms(o.totalTime)}</span><ShareBar value={o.totalTime} max={maxTime} w={50} /></span> },
                { key: 'last', label: 'Last', num: true, sort: (o) => o.lastSeen, render: (o) => <span className="text-mute whitespace-nowrap"><Ago ts={o.lastSeen} /></span> },
              ]} />
          )}
        </div>
      </Card>
    </div>
  );
}

/**
 * The filter box, with suggestions: routes (or jobs, or operations) in this window whose name or app contains
 * what is typed, busiest first. Up/Down and Enter open one; Esc closes the list. Typing still filters the table.
 */
function RouteSearch({ q, setQ, ops, label, onPick }: { q: string; setQ: (v: string) => void; ops: any[]; label: string; onPick: (o: any) => void }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const needle = q.trim().toLowerCase();
  const matches = needle
    ? ops.filter((o) => o.name.toLowerCase().includes(needle) || o.service.toLowerCase().includes(needle)).sort((a, b) => b.calls - a.calls).slice(0, 8)
    : [];
  const show = open && matches.length > 0;
  const mark = (text: string) => {
    const i = text.toLowerCase().indexOf(needle);
    if (!needle || i < 0) return text;
    return <>{text.slice(0, i)}<mark className="bg-transparent text-brand">{text.slice(i, i + needle.length)}</mark>{text.slice(i + needle.length)}</>;
  };
  const pick = (o: any) => { setOpen(false); setAt(-1); onPick(o); };
  return (
    <div className="relative">
      <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
      <Input className="input pl-8 w-[240px] h-7" placeholder="Filter…" value={q} role="combobox" aria-expanded={show} aria-controls="route-suggestions" aria-autocomplete="list"
        aria-activedescendant={show && at >= 0 ? `route-suggestion-${at}` : undefined}
        onChange={(e) => { setQ(e.target.value); setOpen(true); setAt(-1); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { setOpen(false); return; }
          if (!show) { if (e.key === 'ArrowDown' && matches.length) { setOpen(true); setAt(0); e.preventDefault(); } return; }
          if (e.key === 'ArrowDown') { setAt((at + 1) % matches.length); e.preventDefault(); }
          else if (e.key === 'ArrowUp') { setAt(at <= 0 ? matches.length - 1 : at - 1); e.preventDefault(); }
          else if (e.key === 'Enter' && at >= 0) { pick(matches[at]); e.preventDefault(); }
        }} />
      {show && (
        <ul id="route-suggestions" role="listbox" aria-label={`Matching ${label}`}
          className="absolute right-0 top-[calc(100%+4px)] z-30 w-[420px] max-w-[80vw] rounded-lg border border-line2 bg-panel2 shadow-xl py-1 text-[12.5px]">
          {matches.map((o, i) => (
            <li key={o.service + o.name} id={`route-suggestion-${i}`} role="option" aria-selected={i === at}
              className={`flex items-center gap-3 px-3 h-8 cursor-pointer ${i === at ? 'bg-[#22222d]' : 'hover:bg-[#1b1b25]'}`}
              onMouseDown={(e) => { e.preventDefault(); pick(o); }} onMouseEnter={() => setAt(i)}>
              <div className="min-w-0 flex-1 truncate"><OpName name={o.name} render={mark} /></div>
              <span className="text-mute shrink-0">{mark(o.service)}</span>
              <span className="text-mute tabular-nums shrink-0 w-[64px] text-right">{num(o.calls)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "Mean duration ≥ [ ] ≤ [ ] ms": both ends optional, applied as you type. */
function RangeFilter({ label, unit, min, max, onChange }: { label: string; unit?: string; min: number | null; max: number | null; onChange: (min: string | null, max: string | null) => void }) {
  const box = (v: number | null, which: 'min' | 'max') => (
    <Input className="input h-7 w-[76px] mono text-[12px] px-2" type="number" min={0} inputMode="numeric" placeholder={which === 'min' ? 'min' : 'max'} aria-label={`${label} ${which}`}
      value={v ?? ''} onChange={(e) => (which === 'min' ? onChange(e.target.value || null, max == null ? null : String(max)) : onChange(min == null ? null : String(min), e.target.value || null))} />
  );
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-mute mr-0.5">{label}</span>
      <span className="text-mute">≥</span>{box(min, 'min')}
      <span className="text-mute">≤</span>{box(max, 'max')}
      {unit && <span className="text-mute">{unit}</span>}
    </div>
  );
}

/** 0.32.7: the tRPC tab's icon: a slanted f (a function you call), drawn a little larger than its neighbours since a
 *  single letter carries less ink than an icon; the extra 2px are taken back by a negative margin, so spacing stays. */
function ProcedureIcon({ size = 14, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size + 2} height={size + 2} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className={`-m-px ${className}`} aria-hidden="true">
      <path d="M6 20.5c2.2 0 3.3-1.2 3.8-3.6l2.1-10c.5-2.4 1.8-3.6 4.3-3.6" />
      <path d="M8 9.5h7.5" />
    </svg>
  );
}
