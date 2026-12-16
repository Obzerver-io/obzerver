import { Trail } from '../lib/trail';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Building2 } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct, delta, enc } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, OpName, Stat, StateTag, Ago, StatusBadge } from '../components/ui';
import { TimeChart, ChartCard, SERIES, STATUS } from '../components/charts';
import { LastSeen } from '../components/sessions';
import { ISSUE_STATUS } from './Issues';
import { opLink } from './Overview';
import { qUnscoped } from '../components/Scope';
import { hasPlus, useTenantHref } from '../lib/plus';
import { PlusTag } from '../components/PlusTag';

/** "+12% vs previous" in the card's corner. */
function vs(cur: number | null, prev: number | null) {
  const d = delta(cur, prev);
  return d ? { deltaText: d.text, deltaDir: d.dir, deltaTitle: 'Compared with the previous period of the same length' } : {};
}

/** How this tenant compares with all tenants: "4.9× all tenants" or "about the same as all tenants". */
function against(cur: number | null, all: number | null, fmt: (v: number) => string, extra = ''): { text: string; worse: boolean } | null {
  if (cur == null || all == null) return null;
  const fig = (v: number) => `${fmt(v)}${extra}`;
  const r = all === 0 ? (cur === 0 ? 1 : Infinity) : cur / all;
  // Same, or this tenant has none: no ratio, just the figure for all tenants.
  if (cur === 0 || (r >= 0.9 && r <= 1.1)) return { text: `all tenants: ${fmt(all)}${extra ? ` (${extra.slice(2)})` : ''}`, worse: false };
  if (!Number.isFinite(r)) return { text: `all tenants: ${fmt(all)}${extra ? ` (${extra.slice(2)})` : ''}`, worse: true };
  return { text: r > 1 ? `${r.toFixed(1)}× all tenants (${fig(all)})` : `${Math.round((1 - r) * 100)}% below all tenants (${fig(all)})`, worse: r > 1.1 };
}

export default function Tenant() {
  // 0.28.1: tenant pages are part of Obzerver Plus.
  const meta = useWin().meta;
  if (meta && !hasPlus(meta, 'tenants')) return <PlusOnly />;
  return <TenantPage />;
}

function PlusOnly() {
  const { id = '' } = useParams();
  const [qs] = useSearchParams();
  const nav = useNavigate();
  const href = useTenantHref();
  return (
    <Card title={id} sub="tenant pages are part of Obzerver Plus">
      <div className="flex flex-col gap-3 text-[12.5px] text-ink2">
        <div>One page per tenant (its requests, failures and 429s against every other tenant, its routes, users, errors and open incidents) comes with Obzerver Plus: Settings → Plus. In Free you can narrow every page to this tenant.</div>
        <div><button type="button" className="btn" onClick={() => nav(href(id, qs.get('guessed') === '1'))}>See the dashboard as this tenant</button></div>
      </div>
    </Card>
  );
}

/** One tenant: KPIs against the previous period and all tenants, requests over time, operations, users, errors, incidents. */
function TenantPage() {
  const { id = '' } = useParams();
  const [qs] = useSearchParams();
  const guessed = qs.get('guessed') === '1';
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  // The page is about this tenant (and compares it with all tenants), so the top bar's tenant/user filter doesn't apply to it.
  const q = qUnscoped(win.q());
  const { data, error } = useApi<any>(`/api/tenants/${enc(id)}${q}${guessed ? `${q ? '&' : '?'}guessed=1` : ''}`, [win.tick, guessed]);
  /** A link that opens the page narrowed to this tenant. */
  const scoped = (path: string) => { const l = link(path); return `${l}${l.includes('?') ? '&' : '?'}tenant=${enc(id)}${guessed ? '&tenantGuessed=1' : ''}`; };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const k = data.kpis;
  const fr = against(k.failureRate, k.allFailureRate, (v) => pct(v), `, ${num(k.allFailed)} ${k.allFailed === 1 ? 'failure' : 'failures'}`);
  const p95 = against(k.p95, k.allP95, (v) => ms(v));
  const usersLink = link(`/users?tenant=${enc(id)}`);
  return (
    <div className="flex flex-col gap-4">
      <Trail label={id} fallback={[{ path: link('/users?tab=tenants'), label: 'Tenants' }]} />
      <PageHeader icon={<Building2 size={18} />} title={<span className="inline-flex items-center gap-2">{id}<PlusTag /></span>}
        sub={guessed
          ? <span className="inline-flex items-center gap-1.5">Tenant <span className="text-[10.5px] text-mute border border-line rounded px-1 py-[0.5px]">email domain</span> requests without a tenant, from users <span className="mono">@{id}</span></span>
          : 'Tenant'}
        right={<div className="flex items-center gap-3"><LastSeen ts={data.lastSeen} />
          <button type="button" className="btn" onClick={() => nav(scoped('/'))} title="Every page narrowed to this tenant: requests, queries, errors, logs">See the dashboard as {id}</button></div>} />
      <div className={`grid grid-cols-2 @3xl:grid-cols-3 gap-3 ${k.rateLimited > 0 || k.prevRateLimited > 0 ? '@6xl:grid-cols-6' : '@6xl:grid-cols-5'}`}>
        <Stat label="Requests" value={num(k.requests)} {...vs(k.requests, k.prevRequests)} badWhen="none" sub={k.prevRequests ? `${num(k.prevRequests)} in the previous period` : 'no data for the previous period'} />
        <Stat label="Failure rate" value={<>{pct(k.failureRate)}{k.failed > 0 && <span className="text-mute text-[12px] font-normal ml-1.5">{num(k.failed)} failed</span>}</>} color={k.failureRate > 0 && fr?.worse ? '#ff8a8a' : undefined} {...vs(k.failureRate, k.prevFailureRate)} badWhen="up"
          sub={fr ? <span className={k.failureRate > 0 && fr.worse ? 'text-[#ff8a8a]' : ''}>{fr.text}</span> : undefined} />
        <Stat label="p95 latency" value={ms(k.p95)} color={p95?.worse ? '#ffb27a' : undefined} {...vs(k.p95, k.prevP95)} badWhen="up"
          sub={p95 ? <span className={p95.worse ? 'text-[#ffb27a]' : ''}>{p95.text}</span> : undefined} />
        <Stat label="Active users" value={num(k.users)} {...vs(k.users, k.prevUsers)} badWhen="down" sub={k.prevRequests ? `${num(k.prevUsers)} in the previous period` : 'no data for the previous period'} onClick={() => nav(usersLink)} />
        <Stat label="Errors" value={num(k.errors)} color={k.errors ? '#ff8a8a' : undefined} sub={k.incidents ? `${k.incidents} open ${k.incidents === 1 ? 'incident' : 'incidents'}` : 'no open incidents'} />
        {(k.rateLimited > 0 || k.prevRateLimited > 0) && (
          <Stat label="Rate limited" value={<>{num(k.rateLimited)}<span className="text-mute text-[12px] font-normal ml-1.5">{pct(k.requests ? (k.rateLimited / k.requests) * 100 : 0)}</span></>}
            color={k.rateLimited ? '#ffb27a' : undefined} {...vs(k.rateLimited, k.prevRateLimited)} badWhen="up" sub="requests answered 429 Too Many Requests" />
        )}
      </div>
      <ChartCard title="Requests" sub="requests and failures over time" series={[{ key: 'count', label: 'Requests', color: SERIES[0] }, { key: 'failed', label: 'Failed', color: STATUS.crit }]}>
        <TimeChart data={data.series.points} height={170} series={[{ key: 'count', label: 'Requests', color: SERIES[0], type: 'area' }, { key: 'failed', label: 'Failed', color: STATUS.crit, type: 'line' }]} fmt={(v) => num(v)} />
      </ChartCard>
      <Card title="Latest activity" sub="its newest requests and jobs; open one for its trace" pad={false}
        right={<div className="flex items-center gap-2">
          {data.latest.some((r: any) => r.failed) && <Link to={scoped('/traces?show=failed')} className="btn h-7">Failed only</Link>}
          <Link to={scoped('/traces')} className="btn h-7">All {id} traces →</Link>
        </div>}>
        <DataTable rows={data.latest} rowKey={(r: any) => r.id} onRow={(r: any) => nav(link(`/executions/${r.id}`))} empty={<Empty title="No requests in this window" />} cols={[
          { key: 't', label: 'Time', render: (r: any) => <span className="tabular-nums text-ink2"><Ago ts={r.ts} /></span> },
          { key: 'n', label: 'Operation', render: (r: any) => <OpName name={r.name} /> },
          { key: 'u', label: 'User', render: (r: any) => r.user_id ? <span className="mono text-[12px] text-ink2">{r.user_id}</span> : <span className="text-mute">signed out</span> },
          { key: 's', label: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          { key: 'd', label: 'Duration', num: true, render: (r: any) => ms(r.duration) },
          { key: 'e', label: 'Error', render: (r: any) => r.error_message ? <span className="text-[#ff8a8a] text-[12px] truncate block max-w-[320px]" title={r.error_message}>{r.error_message}</span> : null },
        ]} />
      </Card>
      {data.incidents.length > 0 && (
        <Card title="Open incidents" sub="from errors that hit this tenant" pad={false}>
          <DataTable rows={data.incidents} rowKey={(i: any) => i.id} onRow={(i: any) => nav(link(`/issues/${i.id}`))} cols={[
            { key: 't', label: 'Incident', render: (i: any) => <span className="text-ink">{i.title}</span> },
            { key: 's', label: 'Status', render: (i: any) => <StateTag kind={ISSUE_STATUS[i.status]?.kind || 'neutral'}>{ISSUE_STATUS[i.status]?.label || i.status}</StateTag> },
            { key: 'u', label: 'Updated', num: true, render: (i: any) => <Ago ts={i.updated} className="text-mute" /> },
          ]} />
        </Card>
      )}
      <div className="grid grid-cols-1 @5xl:grid-cols-2 gap-3 items-start">
        <Card title="Operations" sub="what this tenant uses, busiest first · open one to see it for this tenant only" pad={false}>
          <DataTable rows={data.operations} paged noun="operations" resetKey={`${id}|${win.service}|${win.env}`} initialSort="c" rowKey={(o: any) => `${o.service}|${o.name}`}
            onRow={(o: any) => nav(scoped(opLink(o.kind, o.service, o.name)))}
            empty={<Empty title="No requests in this window" />} cols={[
              { key: 'o', label: 'Operation', sort: (o: any) => o.name, render: (o: any) => <OpName name={o.name} /> },
              { key: 'c', label: 'Calls', num: true, sort: (o: any) => o.calls, render: (o: any) => num(o.calls) },
              { key: 'f', label: 'Failure rate', num: true, sort: (o: any) => o.failureRate ?? 0, render: (o: any) => <span style={{ color: o.failed ? '#ff8a8a' : undefined }}>{pct(o.failureRate)} <span className="text-mute">({o.failed})</span></span> },
              { key: 'p', label: 'p95', num: true, sort: (o: any) => o.p95 ?? 0, render: (o: any) => ms(o.p95) },
            ]} />
        </Card>
        <Card title="Users" sub={<>busiest first · <Link to={usersLink} className="text-ink2 hover:text-ink underline decoration-dotted underline-offset-4">in the Users list</Link></>} pad={false}>
          <DataTable rows={data.users} paged noun="users" resetKey={`${id}|${win.service}|${win.env}`} initialSort="c" rowKey={(u: any) => u.userId}
            onRow={(u: any) => nav(link(`/users/${enc(u.userId)}`))} empty={<Empty title="No identified users in this window" />} cols={[
              { key: 'u', label: 'User', sort: (u: any) => u.userId, render: (u: any) => <span className="font-medium">{u.userId}</span> },
              { key: 'c', label: 'Calls', num: true, sort: (u: any) => u.calls, render: (u: any) => num(u.calls) },
              { key: 'f', label: 'Failure rate', num: true, sort: (u: any) => u.failureRate ?? 0, render: (u: any) => <span style={{ color: u.failed ? '#ff8a8a' : undefined }}>{pct(u.failureRate)} <span className="text-mute">({u.failed})</span></span> },
              { key: 'l', label: 'Last seen', num: true, sort: (u: any) => u.lastSeen, render: (u: any) => <Ago ts={u.lastSeen} className="text-ink2" /> },
            ]} />
        </Card>
      </div>
      <Card title="Errors" sub="that hit this tenant, most frequent first" pad={false}>
        <DataTable rows={data.errors} paged noun="errors" resetKey={`${id}|${win.service}|${win.env}`} initialSort="n" rowKey={(e: any) => e.fingerprint}
          onRow={(e: any) => nav(link(`/errors/${enc(e.fingerprint)}`))} empty={<Empty title="No errors for this tenant in this window" />} cols={[
            { key: 'e', label: 'Error', render: (e: any) => <div className="min-w-0"><span className="mono text-[#ff9b9b]">{e.class}</span> <span className="text-ink2 truncate">{e.message}</span></div> },
            { key: 'n', label: 'Events', num: true, sort: (e: any) => e.n, render: (e: any) => num(e.n) },
            { key: 'u', label: 'Users', num: true, sort: (e: any) => e.users, render: (e: any) => num(e.users) },
            { key: 'l', label: 'Last seen', num: true, sort: (e: any) => e.last, render: (e: any) => <Ago ts={e.last} className="text-ink2" /> },
          ]} />
      </Card>
    </div>
  );
}
