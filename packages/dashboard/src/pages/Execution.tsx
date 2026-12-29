import { Trail } from '../lib/trail';
import { useMemo, useState, type ReactNode } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { Bot, ClipboardPlus, ExternalLink, Gauge, TriangleAlert, Lock, Sparkles } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { Can } from '../lib/auth';
import { useLinkQS, useWin } from '../lib/ctx';
import { ms, time, enc, bytes, num } from '../lib/format';
import { JsonTree, parseJson } from '../components/JsonTree';
import { RpcCode } from '../components/ui';
import { Card, Spinner, ErrorBox, OpName, StatusBadge, CopyButton, KV, StateTag, Empty } from '../components/ui';
import { Waterfall } from '../components/Waterfall';
import { usd } from '../components/LlmDetail';
import { StackTrace } from '../components/StackTrace';
import { opLink } from './Overview';
import { LogLine } from './Logs';

/** 0.25.1: why tail sampling kept a run the sampler passed over. */
const KEPT: Record<string, string> = { failed: 'failed', error: 'had an error', slow: 'slow', expensive: 'expensive (LLM tokens)', rule: 'your keep rule' };

export default function Execution() {
  const { id } = useParams();
  const link = useLinkQS();
  const nav = useNavigate();
  const { data, error } = useApi<any>(`/api/executions/${id}`, [id]);
  // 0.22.0: SQL Server blocking its statements were caught in (as the one waiting, or the one holding others up).
  // 0.28.1: SQL Server is part of Obzerver Plus: asked only when this server has it.
  const hasSql = !!useWin().meta?.plus?.features.includes('sqlserver');
  const sqlBlocking = useApi<SqlBlock[]>(hasSql ? `/api/executions/${id}/sqlserver` : null, [id, hasSql]);
  const sqlDeadlocks = useApi<SqlDeadlock[]>(hasSql ? `/api/executions/${id}/deadlocks` : null, [id, hasSql]);
  const llm = useApi<LlmTotal | null>(`/api/executions/${id}/llm`, [id]);
  const [creating, setCreating] = useState(false);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const e = data.execution;
  const b = data.baseline;
  const err = data.errors.find((x: any) => !x.handled) || data.errors[0];
  const t0 = e.ts;
  const rootOffset = Math.min(...data.waterfall.spans.filter((s: any) => s.executionId === e.id).map((s: any) => s.start));
  const logs = data.logs.map((l: any) => ({ ...l, offset: l.ts - t0 + (Number.isFinite(rootOffset) ? rootOffset : 0) }));
  const host = data.host;
  const pressure = host && host.baseline && ((host.cpu > host.baseline.cpu * 1.5 && host.cpu > 40) || (host.elP99 > host.baseline.elP99 * 2 && host.elP99 > 50));
  const wide = e.kind === 'http' && !e.graphql && !!(e.request?.body || e.request?.bodyShape);

  const createIssue = async () => {
    setCreating(true);
    try {
      const r = await api<{ id: number }>('/api/issues', { method: 'POST', json: {
        title: err ? `${err.class}: ${err.message.slice(0, 100)}` : `${e.name} ${e.failed ? 'failed' : 'slow'} (${ms(e.duration)})`,
        severity: e.failed ? 'high' : 'medium', service: e.service,
        sourceType: err ? 'error' : 'execution', sourceRef: err ? err.fingerprint : String(e.id),
        description: `From execution #${e.id} (trace ${e.traceId}) at ${new Date(e.ts).toISOString()}.`,
      } });
      nav(link(`/issues/${r.id}`));
    } finally { setCreating(false); }
  };

  return (
    <div className="flex flex-col gap-4">
      <Trail label={`Trace · ${e.name}`} fallback={[{ path: link(e.kind === 'job' ? '/jobs' : '/requests'), label: e.kind === 'job' ? 'Jobs' : 'Requests' }, { path: link(opLink(e.kind, e.service, e.name)), label: e.name }]} />
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h1 className="text-[19px] font-semibold tracking-tight"><OpName name={e.name} /></h1>
            {e.rpc ? <RpcCode code={e.rpc.code} /> : <StatusBadge status={e.status} />}
            {e.failed ? <StateTag kind="crit">failed</StateTag> : e.status >= 400 ? <StateTag kind="warn">{e.rpc ? 'rejected' : 'client error'}</StateTag> : <StateTag kind="good">ok</StateTag>}
          </div>
          <div className="text-ink2 mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
            <span>{time(e.ts, true)}</span>
            <span className="font-medium text-ink">{ms(e.duration)}</span>
            <span>{e.service}{e.version && <span className="mono text-mute">@{e.version}</span>}</span>
            {e.path && e.kind === 'http' && <span className="mono text-mute">{e.graphql ? `GraphQL ${e.path}` : `${e.method} ${e.path}`}</span>}
            <span className="mono text-mute text-[11.5px]">trace {e.traceId}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <CopyButton text={e.traceId} label="Trace id" />
          {data.worthInvestigating && (
            <CopyButton className="btn btn-primary" label="Copy agent prompt" text={async () => (await api<{ prompt: string }>(`/api/executions/${e.id}/prompt`)).prompt} />
          )}
          {data.issue ? (
            <button className="btn" onClick={() => nav(link(`/issues/${data.issue.id}`))}><ExternalLink size={13} />Issue #{data.issue.id}</button>
          ) : (e.failed || err) && (
            <Can perm="data.triage"><button className="btn" disabled={creating} onClick={createIssue}><ClipboardPlus size={13} />Create issue</button></Can>
          )}
        </div>
      </div>
      {llm.data && <LlmCost t={llm.data} />}
      {(!!sqlBlocking.data?.length || !!sqlDeadlocks.data?.length) && <SqlBlocking rows={sqlBlocking.data ?? []} deadlocks={sqlDeadlocks.data ?? []} />}

      {/* A request with a body: Request details takes two columns, the other two cards stack beside it.
          Otherwise the three cards sit side by side at the same height. */}
      {wide ? (
        <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-3 items-start">
          <div className="flex flex-col gap-3 min-w-0">
          <Card title={e.graphql ? "Compared with this operation" : e.method === 'TRPC' ? "Compared with this procedure" : e.method === 'ACTION' ? "Compared with this action" : "Compared with this route"}>
            {b.samples ? (
              <div className="flex flex-col gap-2">
                <div className="text-[15px]">
                  {b.slowerThanPct >= 50
                    ? <>Slower than <b style={{ color: b.slowerThanPct >= 95 ? '#ffb38a' : undefined }}>{b.slowerThanPct}%</b> of calls</>
                    : <>Faster than <b>{100 - b.slowerThanPct}%</b> of calls</>}
                </div>
                <KV items={[[e.graphql ? 'Operation average' : e.method === 'TRPC' ? 'Procedure average' : e.method === 'ACTION' ? 'Action average' : 'Route average', ms(b.avg)], [e.graphql ? 'Operation p95' : e.method === 'TRPC' ? 'Procedure p95' : e.method === 'ACTION' ? 'Action p95' : 'Route p95', ms(b.p95)], ['Samples', `${b.samples} in the surrounding 24h`],
                  ...(data.usual?.p95 ? [['Usual at this hour', <span key="u">p95 {ms(data.usual.p95.expected)} <span className="text-mute">(normal up to {ms(data.usual.p95.high)})</span>{data.usual.vsUsualP95 >= 2 && <b style={{ color: '#ffb38a' }}> · {data.usual.vsUsualP95}× usual</b>}</span>] as [string, any]] : [])]} />
                {data.usual && <div className="text-mute text-[11.5px]">Usual = {data.usual.description}.</div>}
              </div>
            ) : <span className="text-mute">Not enough history.</span>}
          </Card>
          <Card title="Host at the time" right={pressure ? <StateTag kind="serious">under pressure</StateTag> : host ? <StateTag kind="good">normal</StateTag> : null}>
            {host ? (
              <KV items={[
                ['Instance', <span className="mono text-[11.5px]">{e.instance}</span>],
                ['CPU', <>{host.cpu?.toFixed(0)}% <span className="text-mute">(hour avg {host.baseline?.cpu?.toFixed(0)}%)</span></>],
                ...(host.platform === 'dotnet'
                ? [['Thread pool', <>{num(host.tpQueue ?? 0)} queued <span className="text-mute">· {num(host.tpThreads ?? 0)} threads</span></>] as [string, ReactNode]]
                : [['Event loop p99', <>{ms(host.elP99)} <span className="text-mute">(avg {ms(host.baseline?.elP99)})</span></>] as [string, ReactNode]]),
                ['Memory', bytes(host.rss)],
              ]} />
            ) : <span className="text-mute">No runtime sample near this execution.</span>}
          </Card>
          </div>
          <div className="@3xl:col-span-2 min-w-0">
          {e.kind === 'http' && !e.graphql ? (
            // An HTTP request: what it carried, in the same card as its trace; method and path are in the subtitle.
            <Card title={e.rpc ? 'Call details' : 'Request details'}>
              <RequestData e={e} rows={[
                ...(e.rpc ? [
                  ['gRPC service', <span className="mono">{e.rpc.service}</span>],
                  ['Call style', RPC_TYPES[e.rpc.type] || e.rpc.type],
                  ['Messages', `${num(e.rpc.messagesIn ?? 0)} received · ${num(e.rpc.messagesOut ?? 0)} sent`],
                ] as [string, ReactNode][] : []),
                ['Services in trace', data.waterfall.services.join(', ')],
                ['Spans', e.sampled ? `${data.waterfall.spans.length}${e.keptBy ? ` · kept: ${KEPT[e.keptBy] ?? e.keptBy}` : ''}` : e.spansSkipped ? 'left out (skipSpans)' : 'not sampled'],
                ...(e.tags ? Object.entries(e.tags).map(([k, v]) => [k, String(v)] as [string, string]) : []),
              ]} />
            </Card>
          ) : (
            <Card title="Request">
              <KV items={[
                ['Kind', e.kind === 'job' ? `Job${e.queue ? ` · queue ${e.queue}` : ''}` : e.graphql ? `GraphQL ${e.graphql.type} over HTTP` : 'HTTP'],
                ...(e.kind === 'job' ? [['Queue wait', ms(e.queueWait)], ['Attempt', e.attempt ?? 1]] as [string, any][] : []),
                ['Services in trace', data.waterfall.services.join(', ')],
                ['Spans', e.sampled ? `${data.waterfall.spans.length}${e.keptBy ? ` · kept: ${KEPT[e.keptBy] ?? e.keptBy}` : ''}` : e.spansSkipped ? 'left out (skipSpans)' : 'not sampled'],
                ...(e.tags ? Object.entries(e.tags).map(([k, v]) => [k, String(v)] as [string, string]) : []),
              ]} />
            </Card>
          )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 @3xl:grid-cols-3 gap-3">
        <Card title={e.graphql ? "Compared with this operation" : e.method === 'TRPC' ? "Compared with this procedure" : e.method === 'ACTION' ? "Compared with this action" : "Compared with this route"}>
          {b.samples ? (
            <div className="flex flex-col gap-2">
              <div className="text-[15px]">
                {b.slowerThanPct >= 50
                  ? <>Slower than <b style={{ color: b.slowerThanPct >= 95 ? '#ffb38a' : undefined }}>{b.slowerThanPct}%</b> of calls</>
                  : <>Faster than <b>{100 - b.slowerThanPct}%</b> of calls</>}
              </div>
              <KV items={[[e.graphql ? 'Operation average' : e.method === 'TRPC' ? 'Procedure average' : e.method === 'ACTION' ? 'Action average' : 'Route average', ms(b.avg)], [e.graphql ? 'Operation p95' : e.method === 'TRPC' ? 'Procedure p95' : e.method === 'ACTION' ? 'Action p95' : 'Route p95', ms(b.p95)], ['Samples', `${b.samples} in the surrounding 24h`],
                ...(data.usual?.p95 ? [['Usual at this hour', <span key="u">p95 {ms(data.usual.p95.expected)} <span className="text-mute">(normal up to {ms(data.usual.p95.high)})</span>{data.usual.vsUsualP95 >= 2 && <b style={{ color: '#ffb38a' }}> · {data.usual.vsUsualP95}× usual</b>}</span>] as [string, any]] : [])]} />
              {data.usual && <div className="text-mute text-[11.5px]">Usual = {data.usual.description}.</div>}
            </div>
          ) : <span className="text-mute">Not enough history.</span>}
        </Card>
        <Card title="Host at the time" right={pressure ? <StateTag kind="serious">under pressure</StateTag> : host ? <StateTag kind="good">normal</StateTag> : null}>
          {host ? (
            <KV items={[
              ['Instance', <span className="mono text-[11.5px]">{e.instance}</span>],
              ['CPU', <>{host.cpu?.toFixed(0)}% <span className="text-mute">(hour avg {host.baseline?.cpu?.toFixed(0)}%)</span></>],
              ...(host.platform === 'dotnet'
                ? [['Thread pool', <>{num(host.tpQueue ?? 0)} queued <span className="text-mute">· {num(host.tpThreads ?? 0)} threads</span></>] as [string, ReactNode]]
                : [['Event loop p99', <>{ms(host.elP99)} <span className="text-mute">(avg {ms(host.baseline?.elP99)})</span></>] as [string, ReactNode]]),
              ['Memory', bytes(host.rss)],
            ]} />
          ) : <span className="text-mute">No runtime sample near this execution.</span>}
        </Card>
        {e.kind === 'http' && !e.graphql ? (
          // An HTTP request: what it carried, in the same card as its trace; method and path are in the subtitle.
          <Card title={e.rpc ? 'Call details' : 'Request details'}>
            <RequestData e={e} rows={[
              ...(e.rpc ? [
                ['gRPC service', <span className="mono">{e.rpc.service}</span>],
                ['Call style', RPC_TYPES[e.rpc.type] || e.rpc.type],
                ['Messages', `${num(e.rpc.messagesIn ?? 0)} received · ${num(e.rpc.messagesOut ?? 0)} sent`],
              ] as [string, ReactNode][] : []),
              ['Services in trace', data.waterfall.services.join(', ')],
              ['Spans', e.sampled ? `${data.waterfall.spans.length}${e.keptBy ? ` · kept: ${KEPT[e.keptBy] ?? e.keptBy}` : ''}` : e.spansSkipped ? 'left out (skipSpans)' : 'not sampled'],
              ...(e.tags ? Object.entries(e.tags).map(([k, v]) => [k, String(v)] as [string, string]) : []),
            ]} />
          </Card>
        ) : (
          <Card title="Request">
            <KV items={[
              ['Kind', e.kind === 'job' ? `Job${e.queue ? ` · queue ${e.queue}` : ''}` : e.graphql ? `GraphQL ${e.graphql.type} over HTTP` : 'HTTP'],
              ...(e.kind === 'job' ? [['Queue wait', ms(e.queueWait)], ['Attempt', e.attempt ?? 1]] as [string, any][] : []),
              ['Services in trace', data.waterfall.services.join(', ')],
              ['Spans', e.sampled ? `${data.waterfall.spans.length}${e.keptBy ? ` · kept: ${KEPT[e.keptBy] ?? e.keptBy}` : ''}` : e.spansSkipped ? 'left out (skipSpans)' : 'not sampled'],
              ...(e.tags ? Object.entries(e.tags).map(([k, v]) => [k, String(v)] as [string, string]) : []),
            ]} />
          </Card>
        )}
        </div>
      )}

      {e.graphql && (
        <Card title="GraphQL operation" sub={e.graphql.operation ? `${e.graphql.type} ${e.graphql.operation}` : `anonymous ${e.graphql.type}`}
          right={e.graphql.errors ? <StateTag kind="crit">{e.graphql.errors} resolver error{e.graphql.errors === 1 ? '' : 's'}</StateTag>
            : e.graphql.clientErrors ? <StateTag kind="warn">{e.graphql.clientErrors} client error{e.graphql.clientErrors === 1 ? '' : 's'}</StateTag>
            : <StateTag kind="good">no errors</StateTag>}>
          <div className="flex flex-col gap-3">
            <KV items={[
              ['Type', e.graphql.type],
              ['Root fields', e.graphql.fields.join(', ') || '—'],
              ['HTTP status', String(e.status ?? '—')],
              ...(e.graphql.batch ? [['Operations in batch', String(e.graphql.batch)]] as [string, string][] : []),
            ]} />
            {e.graphql.errors > 0 && e.status !== null && e.status < 400 && <div className="text-[12.5px] text-ink2">The server answered {e.status}, but a resolver threw, so this request counts as failed.</div>}
            {e.graphql.document && <div><div className="text-mute text-[11px] uppercase tracking-wider mb-1">Query</div><div className="code text-[11.5px] !whitespace-pre-wrap">{prettyGraphql(e.graphql.document)}</div></div>}
          </div>
        </Card>
      )}

      {err && (
        <Card title={<span className="flex items-center gap-2"><TriangleAlert size={14} style={{ color: '#ff7070' }} /><span className="text-[#ff9b9b]">{err.class}</span></span>}
          sub={err.handled ? 'handled' : 'unhandled'} right={<Link className="btn h-7" to={link(`/errors/${err.fingerprint}`)}>Error group</Link>}>
          <div className="mb-3 text-[13px]">{err.message}</div>
          <StackTrace frames={err.frames} stack={err.stack} />
        </Card>
      )}

      {(() => {
        // Spans past the cap: not recorded (maxSpans) or recorded but not sent (more than 2,000).
        const sum = (k: string) => data.waterfall.spans.reduce((n: number, sp: any) => n + (Number(sp.attrs?.[k]) || 0), 0);
        const unrecorded = sum('unrecordedSpans'), dropped = sum('droppedSpans');
        const omitted = unrecorded + dropped;
        const both = unrecorded > 0 && dropped > 0;
        const why = [unrecorded ? <>{both ? `${num(unrecorded)} ` : ''}past the app's <span className="mono">maxSpans</span> limit</> : null, dropped ? <>{both ? `${num(dropped)} ` : ''}past the 2,000 a request sends</> : null].filter(Boolean);
        return omitted > 0 ? <div className="text-[12px] text-[#ffc85a] -mb-2">{num(omitted)} more {omitted === 1 ? 'span' : 'spans'} in this request weren't kept: {why.map((w, i) => <span key={i}>{i ? ', ' : ''}{w}</span>)}.</div> : null;
      })()}
      <Card title="Waterfall" sub={data.waterfall.services.length > 1 ? `distributed across ${data.waterfall.services.length} services` : undefined} pad>
        {e.sampled || data.waterfall.services.length > 1 ? <Waterfall spans={data.waterfall.spans} logs={logs} /> : (
          e.spansSkipped
            ? <Empty title="Spans left out" icon={<Gauge size={20} />}>This request matched the app's <span className="mono">skipSpans</span> setting, so its spans weren't sent. It is still counted and timed, and counts toward failures and alerts.</Empty>
            : <Empty title="Span detail not kept" icon={<Gauge size={20} />}>This execution was not sampled. Failed, slow and expensive executions keep their full waterfall (tail sampling), and the rest at tracesSampleRate.</Empty>
        )}
      </Card>

      {data.waterfall.executions.length > 1 && (
        <Card title="Executions in this trace" pad={false}>
          <div className="flex flex-col">
            {data.waterfall.executions.map((x: any) => (
              <Link key={x.id} to={link(`/executions/${x.id}`)} className={`flex items-center gap-3 px-3.5 py-2 border-b border-[#1d1d26] last:border-0 hover:bg-[#181821] ${x.id === e.id ? 'bg-[#16161f]' : ''}`}>
                <span className="w-28 text-ink2">{x.service}</span><OpName name={x.name} /><span className="ml-auto">{x.rpc ? <RpcCode code={x.rpc.code} /> : <StatusBadge status={x.status} />}</span><span className="w-20 text-right tabular-nums">{ms(x.duration)}</span>
              </Link>
            ))}
          </div>
        </Card>
      )}

      <div className="grid grid-cols-1 @5xl:grid-cols-3 gap-3">
        <Card title="Logs" sub={`${data.logs.length} line${data.logs.length === 1 ? '' : 's'} written during this trace`} pad={false} className={e.capture ? '@5xl:col-span-2' : '@5xl:col-span-3'}>
          {data.logs.length ? (
            <div className="max-h-[360px] overflow-auto">{logs.map((l: any) => <LogLine key={l.id} l={l} offset={l.offset} />)}</div>
          ) : <Empty title="No logs for this trace">Logs written with console, pino (obzerver.pino()) or obzerver.log() inside the request are correlated automatically.</Empty>}
        </Card>
        {e.capture && (
          <Card title="Captured request" sub={`kept because the request was ${e.capture.reason}`}>
            <div className="flex flex-col gap-3">
              {e.capture.headers && <div><div className="text-mute text-[11px] uppercase tracking-wider mb-1">Request headers</div><div className="code text-[11.5px]">{Object.entries(e.capture.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}</div></div>}
              {e.capture.query && <div><div className="text-mute text-[11px] uppercase tracking-wider mb-1">Query</div><div className="code text-[11.5px]">{e.capture.query}</div></div>}
              {e.capture.body && <div><div className="text-mute text-[11px] uppercase tracking-wider mb-1">Request body</div><div className="code text-[11.5px] !whitespace-pre-wrap">{prettyJson(e.capture.body)}</div></div>}
              <div className="text-mute text-[11px] flex items-center gap-1"><Bot size={11} />Redacted inside your process before sending.</div>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}

function prettyJson(s: string) {
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
}

/** Indent a one-line GraphQL document for reading: one field per line, arguments kept on their field's line. */
export function prettyGraphql(doc: string): string {
  let out = '';
  let depth = 0;
  let parens = 0;
  const nl = () => { out = out.trimEnd() + '\n' + '  '.repeat(depth); };
  for (let i = 0; i < doc.length; i++) {
    const c = doc[i];
    if (c === '(') parens++;
    if (c === ')') parens = Math.max(0, parens - 1);
    if (parens) { out += c; continue; }
    if (c === '{') { depth++; out = out.trimEnd() + ' {'; nl(); }
    else if (c === '}') { depth = Math.max(0, depth - 1); nl(); out += '}'; }
    else if (/\s/.test(c)) {
      // Between two fields of a selection: a new line. Elsewhere (after a type or name): one space.
      const next = doc.slice(i + 1).trimStart()[0];
      if (!depth && out.endsWith('}')) out += '\n\n';
      else if (depth && next && next !== '{' && next !== '}' && next !== '(' && next !== ':' && !/[:,]$/.test(out.trimEnd())) nl();
      else if (!/\s$/.test(out) && next !== '{') out += ' ';
    } else out += c;
  }
  return out.replace(/[ \t]+\n/g, '\n').trim();
}

/** A small key/value table for params and the query string. */
function Pairs({ title, rows }: { title: string; rows: Array<[string, string]> }) {
  return (
    <div>
      <div className="text-mute text-[11px] uppercase tracking-wider mb-1">{title}</div>
      <div className="rounded-lg border border-line overflow-hidden">
        {rows.map(([k, v], i) => (
          <div key={`${k}${i}`} className="flex gap-3 px-3 py-1.5 border-b border-[#1d1d26] last:border-0 text-[12px]">
            <span className="mono text-ink2 w-36 shrink-0 truncate" title={k}>{k}</span>
            <span className="mono text-ink break-all">{v || <span className="text-mute">(empty)</span>}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const TYPE_COLORS: Record<string, string> = { string: '#7ee0a3', number: '#f0b45a', boolean: '#b89cff', null: '#82829a', undefined: '#82829a' };

/** The body's shape with its types coloured: `{ id: number, tags: [string] }`. */
function ShapeCode({ shape }: { shape: string }) {
  const parts = shape.split(/(\b(?:string|number|boolean|null|undefined)\b)/g);
  return (
    <div className="code text-[11.5px] !whitespace-pre">
      {parts.map((p, i) => TYPE_COLORS[p] ? <span key={i} style={{ color: TYPE_COLORS[p] }}>{p}</span> : <span key={i}>{p}</span>)}
    </div>
  );
}

/**
 * What an HTTP request carried, after the trace rows: route and status, the route params and query, then the body
 * (with a copy button). The body's shape (keys and types) is shown only when the body itself wasn't recorded.
 */
function RequestData({ e, rows }: { e: any; rows: [string, ReactNode][] }) {
  const link = useLinkQS();
  const r = e.request || {};
  const params: Array<[string, string]> = Object.entries(r.params || {}).map(([k, v]) => [k, String(v)]);
  const query: Array<[string, string]> = r.query ? [...new URLSearchParams(r.query).entries()] : [];
  const body = r.body ? prettyJson(r.body) : null;
  const json = useMemo(() => (r.body ? parseJson(r.body) : undefined), [r.body]);
  return (
    <div className="flex flex-col gap-3">
      <KV items={[...rows, [e.rpc ? 'Method' : 'Route', <span className="mono">{e.route || '—'}</span>],
        // Who made the request: the user and their tenant, as the SDK found them.
        ['User', e.userId ? <Link className="link mono text-[12px] break-all" to={link(`/users/${enc(e.userId)}`)}>{e.userId}</Link> : '—'],
        ['Tenant', e.tenantId ? <Link className="link mono text-[12px] break-all" to={link(`/tenants/${enc(e.tenantId)}`)}>{e.tenantId}</Link> : '—'],
        ['Status', e.rpc ? <span><RpcCode code={e.rpc.code} /> <span className="text-mute text-[11.5px]">like HTTP {e.status}</span></span> : String(e.status ?? '—')]]} />
      {params.length > 0 && <Pairs title="Route params" rows={params} />}
      {query.length > 0 && <Pairs title="Query" rows={query} />}
      {body
        ? (json !== undefined
          ? <JsonTree value={json} title={e.rpc ? 'Request message' : 'Body'} actions={<CopyButton text={body} label="" className="btn btn-ghost h-6 px-1.5 text-[11.5px]" />} />
          : <div>
              <div className="flex items-center justify-between mb-1">
                <div className="text-mute text-[11px] uppercase tracking-wider">Body</div>
                <CopyButton text={body} label="" className="btn btn-ghost h-6 px-1.5 text-[11.5px]" />
              </div>
              <div className="code text-[11.5px] !whitespace-pre-wrap">{body}</div>
            </div>)
        : r.bodyShape
          ? <div>
              <div className="text-mute text-[11px] uppercase tracking-wider mb-1">{e.rpc ? 'Request message shape' : 'Body shape'} <span className="normal-case tracking-normal">· keys and types; the body itself isn't recorded</span></div>
              <ShapeCode shape={r.bodyShape} />
              <div className="text-mute text-[11.5px] mt-1.5">To record the {e.rpc ? 'message' : 'body'} (redacted) on every {e.rpc ? 'call' : 'request'}, set <span className="mono text-ink2">http.capture.body: 'always'</span>.</div>
            </div>
          : null}
      {(r.body || r.bodyShape || query.length > 0) && <div className="text-mute text-[11px] flex items-center gap-1"><Bot size={11} />Redacted inside your process before sending.</div>}
    </div>
  );
}

const RPC_TYPES: Record<string, string> = { unary: 'unary (one message each way)', serverStream: 'server streaming', clientStream: 'client streaming', bidi: 'bidirectional streaming' };

interface SqlBlock { id: number; server: string; role: 'blocked' | 'blocker'; session: number; start: number; waitMs: number | null; waitType: string | null }

/** Links to the SQL Server blocking this request was part of: it waited on another session, or held others up. */
interface SqlDeadlock { id: number; server: string; ts: number; victim: boolean; session: number }

interface LlmTotal { calls: number; failed: number; cost: number | null; unpriced: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; durationMs: number; models: Array<{ model: string; calls: number; cost: number | null }> }

/** 0.23.0: what this request spent on LLM calls. */
function LlmCost({ t }: { t: LlmTotal }) {
  const stat = (label: string, v: ReactNode, sub?: string) => (
    <div className="flex flex-col gap-0.5"><span className="text-mute text-[10.5px] uppercase tracking-wider">{label}</span><span className="num tabular-nums text-[15px] text-ink">{v}</span>{sub && <span className="text-mute text-[11px]">{sub}</span>}</div>
  );
  return (
    <div className="card px-4 py-3 flex flex-wrap items-start gap-x-8 gap-y-3">
      <div className="flex items-center gap-2 text-[12.5px] font-medium self-center"><Sparkles size={14} style={{ color: '#2bb3c0' }} />LLM calls</div>
      {stat('Cost', usd(t.cost), t.unpriced ? `${t.unpriced} call${t.unpriced > 1 ? 's' : ''} with no price` : undefined)}
      {stat('Calls', t.calls, t.failed ? `${t.failed} failed` : undefined)}
      {stat('Tokens in', t.inputTokens.toLocaleString(), t.cacheReadTokens ? `${t.cacheReadTokens.toLocaleString()} cached` : undefined)}
      {stat('Tokens out', t.outputTokens.toLocaleString())}
      {stat('Time in LLM calls', ms(t.durationMs))}
      <div className="flex flex-wrap gap-1.5 self-center ml-auto">{t.models.map((m) => <span key={m.model} className="pill mono !text-[11px]">{m.model}<span className="text-mute">&nbsp;×{m.calls}&nbsp;{usd(m.cost)}</span></span>)}</div>
    </div>
  );
}

function SqlBlocking({ rows, deadlocks }: { rows: SqlBlock[]; deadlocks: SqlDeadlock[] }) {
  const link = useLinkQS();
  return (
    <div className="card px-3.5 py-2.5 flex flex-col gap-1.5 text-[12.5px]" style={{ borderColor: '#5a3a2a' }}>
      {rows.map((r) => (
        <div key={`${r.id}:${r.role}:${r.session}`} className="flex flex-wrap items-center gap-2">
          <Lock size={13} style={{ color: '#ffb38a' }} />
          {r.role === 'blocked'
            ? <span>Its query was blocked on SQL Server{r.waitMs ? <> for at least <b className="text-ink">{ms(r.waitMs)}</b></> : null}{r.waitType ? <> (<span className="mono">{r.waitType}</span>)</> : null}: session {r.session} waited on another session.</span>
            : <span>Its session {r.session} held up other SQL Server sessions{r.waitMs ? <>, the longest for <b className="text-ink">{ms(r.waitMs)}</b></> : null}.</span>}
          <Link className="link" to={link(`/sqlserver/blocking?server=${enc(r.server)}&episode=${r.id}`)}>See the blocking →</Link>
        </div>
      ))}
      {deadlocks.map((r) => (
        <div key={`dl${r.id}:${r.session}`} className="flex flex-wrap items-center gap-2">
          <Lock size={13} style={{ color: r.victim ? '#ff8a8a' : '#ffb38a' }} />
          {r.victim
            ? <span>Its query was <b className="text-ink">the victim of a deadlock</b> on SQL Server: session {r.session} was rolled back (error 1205).</span>
            : <span>Its query was in a deadlock on SQL Server (session {r.session}); the other side was rolled back.</span>}
          <Link className="link" to={link(`/sqlserver/deadlocks?server=${enc(r.server)}&deadlock=${r.id}`)}>See the deadlock →</Link>
        </div>
      ))}
    </div>
  );
}
