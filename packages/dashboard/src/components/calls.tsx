import { useNavigate } from 'react-router-dom';
import { Globe, Workflow } from 'lucide-react';
import { useLinkQS } from '../lib/ctx';
import { ms, num, pct, enc } from '../lib/format';
import { Card, DataTable, OpName, Empty, ShareBar, StatusBadge, StateTag, Ago } from './ui';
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
            { key: 's', label: 'Status', render: (r: any) => r.status != null ? <StatusBadge status={r.status} /> : r.failed ? <StateTag kind="crit">no answer</StateTag> : <span className="text-mute">—</span> }] : []),
          { key: 'c', label: 'In request or job', render: (r: any) => <CallerName kind={r.kind} name={r.caller} /> },
          { key: 'x', label: 'Whole execution', num: true, render: (r: any) => <span className="text-ink2">{ms(r.executionDuration)}</span> },
          { key: 'f', label: '', render: (r: any) => <span className="inline-flex items-center gap-1.5">{r.count > 1 && <span className="text-mute text-[11px]" title="one of a run of repeated calls, counted at their average">×{num(r.count)}</span>}{r.failed && !endpoint && <StateTag kind="crit">failed</StateTag>}</span> },
          { key: 't', label: 'When', num: true, render: (r: any) => <span className="text-mute"><Ago ts={r.ts} /></span> },
        ]} />
    </Card>
  );
}
