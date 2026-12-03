import { useNavigate } from 'react-router-dom';
import { Globe, Workflow, Repeat } from 'lucide-react';
import { useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { Card, DataTable, OpName, Empty, ShareBar, StatusBadge, StateTag, Ago, RpcCode } from './ui';
import { SERIES, STATUS } from './charts';

export function CallerName({ kind, name }: { kind: string; name: string }) {
  return (
    <span className="inline-flex items-center gap-2 min-w-0">
      {kind === 'job' ? <Workflow size={12} className="text-mute shrink-0" /> : <Globe size={12} className="text-mute shrink-0" />}
      <OpName name={name} />
    </span>
  );
}

/** The requests and jobs that make these calls: click one to open that route or job. */
export function CallersCard({ callers, what }: { callers: any[]; what: string }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const maxTotal = Math.max(1, ...callers.map((c) => c.total));
  return (
    <Card pad={false} title="Called from" sub={`the requests and jobs that ${what}; click one to open it`}>
      <DataTable rows={callers} initialSort="total" rowKey={(c: any) => `${c.kind} ${c.name}`}
        onRow={(c: any) => c.name !== '(unknown)' && nav(link(`/operations/${c.kind}/${enc(c.service)}/${enc(c.name)}`))}
        empty={<Empty title="No callers recorded" />}
        cols={[
          { key: 'n', label: 'Request or job', sort: (c: any) => c.name, render: (c: any) => <CallerName kind={c.kind} name={c.name} /> },
          { key: 'calls', label: 'Calls', num: true, sort: (c: any) => c.calls, render: (c: any) => <span>{num(c.calls)} <span className="text-mute text-[11px]">{pct(c.callShare)}</span></span> },
          { key: 'per', label: 'Per execution', num: true, sort: (c: any) => c.perExecution, render: (c: any) => (
            <span title={`max ${c.maxPerExecution} in one execution`} style={{ color: c.maxPerExecution >= 10 ? STATUS.serious : undefined }}>
              {num(c.perExecution)} <span className="text-mute text-[11px]">max {num(c.maxPerExecution)}</span>
            </span>
          ) },
          { key: 'avg', label: 'Avg', num: true, sort: (c: any) => c.avg, render: (c: any) => ms(c.avg) },
          { key: 'p95', label: 'p95', num: true, sort: (c: any) => c.p95, render: (c: any) => ms(c.p95) },
          { key: 'fail', label: 'Failures', num: true, sort: (c: any) => c.failures, render: (c: any) => c.failures ? <span style={{ color: '#ff8a8a' }}>{num(c.failures)}</span> : <span className="text-mute">0</span> },
          { key: 'total', label: 'Total time', num: true, sort: (c: any) => c.total, render: (c: any) => (
            <span className="inline-flex items-center gap-2 justify-end"><span className="inline-block min-w-[52px]">{ms(c.total)}</span><ShareBar value={c.total} max={maxTotal} color={SERIES[1]} w={60} /></span>
          ) },
          { key: 'share', label: 'Of its time', num: true, sort: (c: any) => c.share ?? -1, render: (c: any) => c.share == null ? <span className="text-mute">—</span> : (
            <span title="How much of these executions' time was spent here" style={{ color: c.share >= 50 ? STATUS.serious : undefined }}>{pct(c.share)}</span>
          ) },
        ]} />
    </Card>
  );
}

/** The slowest calls, newest first among equals: click one to open the request or job it ran in, with its waterfall. */
export function SlowestCard({ rows, endpoint }: { rows: any[]; endpoint?: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const max = Math.max(1, ...rows.map((r) => r.duration));
  return (
    <Card pad={false} title="Slowest calls" sub="click one to open the request or job it ran in, with its waterfall">
      <DataTable rows={rows} rowKey={(r: any, i) => `${r.execution}-${i}`} onRow={(r: any) => nav(link(`/executions/${r.execution}`))}
        empty={<Empty title="No calls recorded" />}
        cols={[
          { key: 'd', label: 'This call', render: (r: any) => (
            <span className="inline-flex items-center gap-2"><span className="inline-block min-w-[58px] tabular-nums">{ms(r.duration)}</span><ShareBar value={r.duration} max={max} color={SERIES[1]} w={70} /></span>
          ) },
          ...(endpoint ? [{ key: 'e', label: 'Endpoint', render: (r: any) => <span className="mono text-[11.5px] text-ink2">{r.detail}</span> },
            { key: 's', label: 'Status', render: (r: any) => r.rpcCode != null ? <RpcCode code={r.rpcCode} /> : r.status != null ? <StatusBadge status={r.status} /> : r.failed ? <StateTag kind="crit">no answer</StateTag> : <span className="text-mute">—</span> }] : []),
          ...(rows.some((r) => r.rows != null) ? [{ key: 'rows', label: 'Rows', num: true, render: (r: any) => r.rows != null ? num(r.rows) : <span className="text-mute">—</span> }] : []),
          { key: 'c', label: 'In request or job', render: (r: any) => <CallerName kind={r.kind} name={r.caller} /> },
          { key: 'x', label: 'Whole execution', num: true, render: (r: any) => <span className="text-ink2">{ms(r.executionDuration)}</span> },
          { key: 'f', label: '', render: (r: any) => <span className="inline-flex items-center gap-1.5">{r.count > 1 && <span className="text-mute text-[11px]" title="one of a run of repeated calls, counted at their average">×{num(r.count)}</span>}{r.failed && !endpoint && <StateTag kind="crit">failed</StateTag>}</span> },
          { key: 't', label: 'When', num: true, render: (r: any) => <span className="text-mute"><Ago ts={r.ts} /></span> },
        ]} />
    </Card>
  );
}

const KIND_TONE: Record<string, 'crit' | 'serious' | 'neutral'> = {
  deadlock: 'crit', 'lock wait': 'serious', timeout: 'serious', connection: 'crit', 'server error': 'crit',
  unique: 'neutral', 'foreign key': 'neutral', 'not null': 'neutral', syntax: 'crit', permission: 'crit', other: 'neutral',
};

/** Failed calls grouped by message (values taken out), with what kind of failure each is; click to open the latest. */
export function ErrorsCard({ errors }: { errors: any[] }) {
  const nav = useNavigate();
  const link = useLinkQS();
  if (!errors?.length) return null;
  return (
    <Card pad={false} title="Errors" sub="failed calls grouped by message, values taken out; click one to open the latest">
      <DataTable rows={errors} rowKey={(e: any) => e.message} onRow={(e: any) => nav(link(`/executions/${e.execution}`))}
        cols={[
          { key: 'k', label: 'Kind', render: (e: any) => <StateTag kind={KIND_TONE[e.kind] || 'neutral'}>{e.kind}</StateTag> },
          { key: 'm', label: 'Message', render: (e: any) => <span className="mono text-[11.5px] text-ink2 break-all">{e.message}</span> },
          { key: 'n', label: 'Count', num: true, sort: (e: any) => e.count, render: (e: any) => <span style={{ color: '#ff8a8a' }}>{num(e.count)}</span> },
          { key: 't', label: 'Last', num: true, sort: (e: any) => e.last, render: (e: any) => <span className="text-mute"><Ago ts={e.last} /></span> },
        ]} />
    </Card>
  );
}

/** How to batch a call that runs in a loop, by what it is. */
export function batchingHint(system: string | null | undefined, statement: string, orm?: string | null): string {
  const sys = String(system || '').toLowerCase();
  if (orm === 'prisma' && /^\w+\.\w+$/.test(statement)) {
    const [model, method] = statement.split('.');
    const m = model.charAt(0).toLowerCase() + model.slice(1);
    return /^find(Unique|First)/.test(method)
      ? `Load them in one call with prisma.${m}.findMany({ where: { id: { in: ids } } }), or include the relation in the query that loads the parents.`
      : /^(create|update|upsert|delete)$/.test(method)
        ? `Write them in one call with prisma.${m}.${method === 'create' ? 'createMany' : method === 'delete' ? 'deleteMany' : 'updateMany'}(), or inside one $transaction([...]).`
        : `Call it once for all the items (a where … in, or include) instead of once per item.`;
  }
  if (orm === 'drizzle' && /WHERE[\s\S]*?=\s*\?/i.test(statement)) return 'Load them in one query with inArray(column, ids), or with the relational query API\'s with: { … }, instead of one query per item.';
  if (sys === 'redis') return 'Fetch the keys together with MGET, or send the commands in one pipeline.';
  if (sys === 'mongodb') { const f = /\.find\(\{ (\w+): \?/.exec(statement)?.[1]; return `Load them in one query with ${f ? `{ ${f}: { $in: [ … ] } }` : '$in'}, or a $lookup, instead of one query per item.`; }
  if (sys === 'http') return 'Use the API\'s batch or list endpoint, or cache the answers for the request.';
  if (/WHERE[\s\S]*?\b([\w.]+)\s*=\s*\?/i.test(statement)) {
    const col = /WHERE[\s\S]*?\b([\w.]+)\s*=\s*\?/i.exec(statement)![1];
    return `Load them in one query with ${col} IN (…), or a join, instead of one query per item.`;
  }
  return 'Load them in one query instead of one per item (IN (…), a join, or the ORM\'s eager loading).';
}

/**
 * The N+1 finding in words: which requests and jobs run this in a loop, how many times per execution, how much of
 * their time it takes, and how to batch it.
 */
export function NPlusOneCallout({ callers, what, hint }: { callers: any[]; what: string; hint: string }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const loops = callers.filter((c) => c.maxPerExecution >= 10).slice(0, 3);
  if (!loops.length) return null;
  return (
    <div className="rounded-[10px] border px-4 py-3 flex gap-3" style={{ borderColor: '#5a3a22', background: '#1d1510' }}>
      <Repeat size={16} className="shrink-0 mt-0.5" style={{ color: STATUS.serious }} />
      <div className="flex flex-col gap-1.5 min-w-0 text-[13px]">
        <div className="font-medium" style={{ color: '#ffc49a' }}>N+1: this {what} runs in a loop</div>
        {loops.map((c) => (
          <div key={`${c.kind} ${c.name}`} className="text-ink2 leading-relaxed">
            <button type="button" className="link" onClick={() => nav(link(`/operations/${c.kind}/${enc(c.service)}/${enc(c.name)}`))}><OpName name={c.name} /></button>
            {' '}runs it <b className="text-ink">{num(c.perExecution)}×</b> per {c.kind === 'job' ? 'run' : 'request'} on average (up to {num(c.maxPerExecution)})
            {c.share != null && <>, {pct(c.share)} of its time</>}.
          </div>
        ))}
        <div className="text-mute text-[12px]">{hint}</div>
      </div>
    </div>
  );
}
