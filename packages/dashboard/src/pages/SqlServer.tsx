// The SQL Server screen (0.22.0): what the SQL Server collector sees. Who blocks whom right now, blocking over the
// window (each episode with the sessions it held up), and what the server waits on, with every session tied to the
// app and request that sent its statement.
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Server, Lock, Swords, Download, Lightbulb, Hourglass, Pencil, Plus, Trash2, PlugZap, CornerDownRight, ArrowRight, CircleAlert, CircleCheck, Activity } from 'lucide-react';
import { api, useApi, currentProject } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { ms, num, pct } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, DataTable, Empty, StateTag, Stat, Ago, HoverTip, Modal, Field, CopyButton, ShareBar } from '../components/ui';
import { ChartCard, TimeChart, type SeriesDef } from '../components/charts';
import { Input, Select } from '../components/form';
import { confirm, toast } from '../components/feedback';
import { PlusTag } from '../components/PlusTag';

// ---------------------------------------------------------------- types (as the API sends them)

interface Info { version: string | null; edition: string | null; serverName: string | null; login: string | null; cpus: number | null; startedAt: number | null; writeAccess: string[] }
interface ServerView {
  id: string; name: string; host: string; port: number; user: string; database: string | null; encrypt: boolean; trustServerCertificate: boolean;
  intervalS: number; waitsS: number; minWaitMs: number; enabled: boolean; source: 'ui' | 'env'; demo: boolean; hasPassword: boolean;
  status: { ok: boolean; error: string | null; checkedAt: number; lastOk: number | null; info: Info | null } | null;
  product: string; liveTs: number | null; state: 'ok' | 'error' | 'stale' | 'paused' | 'starting';
}
interface Link {
  service: string; instance: string | null; note: string | null; sameStatement: boolean;
  execution: { id: number; operation: string; kind: string; spanName: string; statement: string | null; start: number; duration: number } | null;
}
interface Node {
  session: number; status: string | null; command: string | null; waitType: string | null; waitMs: number | null; waitResource: string | null;
  database: string | null; login: string | null; host: string | null; program: string | null; pid: number | null; openTran: number; idle: boolean;
  statement: string | null; name: string | null; reqStart: number | null; lastStart: number | null; lastEnd: number | null; link: Link | null; children: Node[];
}
interface Chain { head: Node; blocked: number; maxWaitMs: number; waitTypes: Record<string, number>; cycle: boolean }
interface Live { server: string | null; ts: number | null; stale: boolean; intervalS: number; chains: Chain[]; blockedNow: number; maxWaitMs: number; help: Record<string, string> }
interface Episode {
  id: number; server: string; start: number; firstPoll: number; lastSeen: number; end: number | null; ongoing: boolean; durationMs: number; polls: number;
  head: { session: number; login: string | null; host: string | null; program: string | null; database: string | null; status: string | null; idle: boolean; openTran: number; waitType: string | null; statement: string | null; name: string | null; link: Link | null };
  blockedMax: number; victims: number; waitMaxMs: number; waitTotalMs: number; waitTypes: Record<string, number>;
}
interface Victim { session: number; blockedBy: number; statement: string | null; waitType: string | null; maxWaitMs: number; host: string | null; program: string | null; reqStart: number | null; link: Link | null }
interface EpisodeDetail extends Episode { peak: Chain | null; victimList: Victim[]; help: Record<string, string> }
type Cat = 'lock' | 'io' | 'cpu' | 'memory' | 'latch' | 'network' | 'parallelism' | 'other';
interface Waits {
  server: string | null; bucketMs: number; series: Array<{ t: number } & Partial<Record<Cat, number | null>>>;
  categories: Array<{ category: Cat; label: string; waitMs: number; share: number; prevWaitMs: number | null }>;
  types: Array<{ type: string; category: Cat; help: string | null; waitMs: number; signalMs: number; tasks: number; share: number; avgMs: number | null; signalShare: number; prevWaitMs: number | null }>;
  signalShare: number; totalWaitMs: number; coveredMs: number;
}
interface Summary { deadlocks: number; blockedNow: number; maxWaitNowMs: number; episodes: number; blockedTimeMs: number; worstWaitMs: number; topCategory: { category: Cat; label: string; share: number } | null }

const CAT_COLOR: Record<Cat, string> = { lock: '#d03b3b', io: '#3987e5', cpu: '#c98500', memory: '#9085e9', latch: '#d55181', network: '#199e70', parallelism: '#6fc8e8', other: '#82829a' };
const CAT_LABEL: Record<Cat, string> = { lock: 'Locks', io: 'Disk I/O', cpu: 'CPU', memory: 'Memory', latch: 'Latches', network: 'Network (client)', parallelism: 'Parallelism', other: 'Other' };

/** A duration in words for things that last seconds to hours. */
const dur = (v: number | null | undefined) => (v == null ? '—' : v < 1000 ? ms(v) : v < 90000 ? `${(v / 1000).toFixed(v < 10000 ? 1 : 0)} s` : v < 5400000 ? `${Math.round(v / 60000)} min` : `${(v / 3600000).toFixed(1)} h`);

// ---------------------------------------------------------------- page

export default function SqlServer() {
  // 0.28.1: SQL Server monitoring is part of Obzerver Plus.
  const meta = useWin().meta;
  if (meta && !meta.plus?.features.includes('sqlserver')) return <PlusOnly />;
  return <SqlServerPage />;
}

function PlusOnly() {
  return (
    <Card title="SQL Server" sub="part of Obzerver Plus">
      <div className="text-[12.5px] text-ink2">Blocking, deadlocks and wait stats, read with a read-only login and tied to the requests that sent each statement, come with Obzerver Plus: Settings → Plus. The queries your apps send to SQL Server are traced in Free, under Queries.</div>
    </Card>
  );
}

function SqlServerPage() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const servers = useApi<ServerView[]>('/api/sqlserver/servers', [win.tick]);
  const [editing, setEditing] = useState<ServerView | 'new' | null>(null);
  const list = servers.data ?? [];
  const sel = list.find((s) => s.id === sp.get('server')) ?? list[0] ?? null;
  const pick = (id: string) => { const n = new URLSearchParams(sp); n.set('server', id); n.delete('episode'); setSp(n, { replace: true }); };
  const header = (
    <PageHeader icon={<Server size={18} className="text-brand" />} title={<span className="inline-flex items-center gap-2">SQL Server<PlusTag /></span>}
      sub="Blocking and wait stats from SQL Server itself, read with a read-only login, each session tied to the request that sent its statement."
      right={list.length > 0 && (
        <div className="flex items-center gap-2">
          {list.length > 1 && (
            <Select value={sel?.id ?? ''} onChange={(e) => pick(e.target.value)} aria-label="Server" className="w-[220px]">
              {list.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          )}
          {sel && sel.source === 'ui' && !sel.demo && <button type="button" className="btn" onClick={() => setEditing(sel)}><Pencil size={13} />Edit</button>}
          <button type="button" className="btn" onClick={() => setEditing('new')}><Plus size={13} />Add server</button>
        </div>
      )} />
  );
  const done = () => { setEditing(null); servers.reload(); };
  return (
    <div className="flex flex-col gap-4">
      {header}
      {servers.error ? <ErrorBox error={servers.error} /> : !servers.data ? <Spinner /> : !sel ? <Setup onSaved={done} /> : <ServerScreen s={sel} />}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing === 'new' ? 'Add a SQL Server' : `Edit ${editing?.name ?? ''}`} wide>
        {editing && <ServerForm current={editing === 'new' ? null : editing} onSaved={done} />}
      </Modal>
    </div>
  );
}

function ServerScreen({ s }: { s: ServerView }) {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const q = win.q({ server: s.id });
  const sum = useApi<Summary>(`/api/sqlserver/summary${q}`, [win.tick]);
  const live = useApi<Live>(`/api/sqlserver/live?server=${encodeURIComponent(s.id)}`, [win.tick]);
  const eps = useApi<Episode[]>(`/api/sqlserver/blocking${q}`, [win.tick]);
  const waits = useApi<Waits>(`/api/sqlserver/waits${q}`, [win.tick]);
  const dls = useApi<DeadlockList>(`/api/sqlserver/deadlocks${q}`, [win.tick]);
  const episode = Number(sp.get('episode')) || null;
  const deadlockId = Number(sp.get('deadlock')) || null;
  // Tabs (0.22.2): the tab is in the path; an old ?deadlock= or ?episode= link lands on its tab.
  const params = useParams();
  const nav = useNavigate();
  const linkQS = useLinkQS();
  const tab: Tab = TABS.includes(params.tab as Tab) ? params.tab as Tab : deadlockId ? 'deadlocks' : 'blocking';
  const go = (t: Tab) => { if (t !== tab) nav(linkQS(`/sqlserver/${t}${sp.get('server') ? `?server=${encodeURIComponent(sp.get('server')!)}` : ''}`)); };
  const openDl = (id: number | null) => { const n = new URLSearchParams(sp); if (id) n.set('deadlock', String(id)); else n.delete('deadlock'); setSp(n, { replace: true }); };
  const open = (id: number | null) => { const n = new URLSearchParams(sp); if (id) n.set('episode', String(id)); else n.delete('episode'); setSp(n, { replace: true }); };
  // Live: poll as often as the collector does while the page is open.
  useEffect(() => {
    const t = setInterval(() => { void live.reload(); }, Math.max(5, s.intervalS) * 1000);
    return () => clearInterval(t);
  }, [s.id, s.intervalS, live.reload]);
  const d = sum.data;
  return (
    <>
      <div className="flex flex-wrap gap-2 -mt-3" role="tablist" aria-label="SQL Server">
        {([['blocking', 'Blocking', Lock, d?.blockedNow || null], ['deadlocks', 'Deadlocks', Swords, d?.deadlocks || null], ['waits', 'Waits', Hourglass, null]] as const).map(([k, label, Icon, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => go(k)}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
            {n != null && <span className={`text-[11px] font-medium px-1.5 rounded-full tabular-nums ${tab === k ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute group-hover:bg-[#2a2a37] group-hover:text-ink2'}`}>{n}</span>}
          </button>
        ))}
      </div>
      <StatusStrip s={s} />
      <div className="grid grid-cols-2 @3xl:grid-cols-6 gap-3">
        <Stat onClick={() => go('blocking')} label="Blocked now" value={d ? num(d.blockedNow) : '—'} color={d?.blockedNow ? '#ff8a8a' : undefined} sub={d?.blockedNow ? `longest waiting ${dur(d.maxWaitNowMs)}` : 'no session waiting on another'} />
        <Stat onClick={() => go('blocking')} label="Blocking episodes" value={d ? num(d.episodes) : '—'} sub="in this window" />
        <Stat onClick={() => go('blocking')} label="Time held up" value={d ? dur(d.blockedTimeMs) : '—'} sub="sum of the blocked sessions' waits" />
        <Stat onClick={() => go('blocking')} label="Longest wait" value={d ? dur(d.worstWaitMs) : '—'} sub="one session, in one episode" />
        <Stat onClick={() => go('deadlocks')} label="Deadlocks" value={d ? num(d.deadlocks) : '—'} color={d?.deadlocks ? '#ff8a8a' : undefined} sub={d?.deadlocks ? 'each ended one request with an error' : 'none in this window'} />
        <Stat onClick={() => go('waits')} label="Waited on most" value={d?.topCategory ? d.topCategory.label : '—'} color={d?.topCategory ? CAT_COLOR[d.topCategory.category] : undefined}
          sub={d?.topCategory ? `${pct(d.topCategory.share, 0)} of all waiting` : 'no wait stats yet'} />
      </div>
      {tab === 'blocking' && <>
        <LiveCard live={live} s={s} onEpisode={open} />
        <HistoryCard eps={eps} selected={episode} onSelect={open} />
        {episode != null && <EpisodeCard id={episode} onClose={() => open(null)} />}
      </>}
      {tab === 'deadlocks' && <>
        <DeadlocksCard list={dls} selected={deadlockId} onSelect={openDl} />
        {deadlockId != null && <DeadlockCard id={deadlockId} onSelect={openDl} />}
      </>}
      {tab === 'waits' && <WaitsCard waits={waits} />}
    </>
  );
}

type Tab = 'blocking' | 'deadlocks' | 'waits';
const TABS: Tab[] = ['blocking', 'deadlocks', 'waits'];

// ---------------------------------------------------------------- status

function StatusStrip({ s }: { s: ServerView }) {
  const info = s.status?.info;
  const tag = { ok: <StateTag kind="good">collecting</StateTag>, error: <StateTag kind="crit">can't collect</StateTag>, stale: <StateTag kind="warn">no recent poll</StateTag>, paused: <StateTag kind="neutral">paused</StateTag>, starting: <StateTag kind="neutral">connecting…</StateTag> }[s.state];
  return (
    <Card pad={false}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-3 text-[12.5px]">
        <span className="inline-flex items-center gap-2 font-medium text-ink">{s.name}{tag}</span>
        {info?.version && <span className="pill" title={info.edition ?? undefined}>{s.product} <span className="mono text-ink">{info.version}</span></span>}
        {info?.edition && <span className="text-mute">{info.edition.replace(/ \(64-bit\)$/, '')}{info.cpus ? ` · ${info.cpus} CPUs` : ''}</span>}
        <span className="mono text-ink2">{s.host}{s.port !== 1433 ? `,${s.port}` : ''}</span>
        <span className="text-mute">as <span className="mono text-ink2">{info?.login ?? s.user}</span></span>
        <span className="text-mute">polled every {s.intervalS} s</span>
        {s.demo && <StateTag kind="neutral">demo data</StateTag>}
        {s.source === 'env' && <HoverTip tip="Set by OBZERVER_MSSQL: change it there."><StateTag kind="neutral">from the environment</StateTag></HoverTip>}
        <span className="ml-auto text-mute">{s.liveTs ? <>last poll <Ago ts={s.liveTs} /></> : null}</span>
      </div>
      {s.state === 'error' && s.status?.error && (
        <div className="flex items-start gap-2 px-3.5 py-2.5 border-t border-line text-[12.5px]" style={{ color: '#ff8a8a' }}>
          <CircleAlert size={14} className="mt-0.5 shrink-0" /><span>{s.status.error}{s.status.lastOk ? <span className="text-mute"> Last successful poll <Ago ts={s.status.lastOk} />.</span> : null}</span>
        </div>
      )}
      {!!info?.writeAccess?.length && (
        <div className="flex items-start gap-2 px-3.5 py-2.5 border-t border-line text-[12.5px] text-ink2">
          <CircleAlert size={14} className="mt-0.5 shrink-0" style={{ color: '#fab219' }} />
          <span>The login <span className="mono">{info.login}</span> can change data ({info.writeAccess.join(', ')}). The collector only reads, but a login with just VIEW SERVER STATE is safer.</span>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- sessions and their requests

/** Where a session's statement came from: the request (open it), or at least the app instance. */
function SessionLink({ link }: { link: Link | null }) {
  const nav = useNavigate();
  const qs = useLinkQS();
  if (!link) return <span className="text-mute text-[11.5px]">no app sending to this project</span>;
  if (link.execution) {
    const e = link.execution;
    return (
      <button type="button" className="inline-flex items-center gap-1.5 text-[12px] hover:underline underline-offset-2 text-ink min-w-0" onClick={() => nav(qs(`/executions/${e.id}`))}
        title={`${link.service} on ${link.instance ?? '?'}: ${e.spanName}, ${ms(e.duration)}`}>
        <span className="text-ink2 shrink-0">{link.service}</span><span className="mono truncate">{e.operation}</span><ArrowRight size={12} className="shrink-0 text-mute" />
      </button>
    );
  }
  return (
    <HoverTip tip={link.note ?? ''} underline="hover">
      <span className="text-[12px] text-ink2">{link.service} <span className="mono text-mute">{link.instance}</span></span>
    </HoverTip>
  );
}

function WaitTag({ type, help }: { type: string | null; help?: string }) {
  if (!type) return null;
  const tag = <span className="pill mono whitespace-nowrap" style={/^LCK_/.test(type) ? { color: '#ff9b9b' } : undefined}>{type}</span>;
  return help ? <HoverTip tip={help} underline="hover">{tag}</HoverTip> : tag;
}

/** One session in a chain: the head blocker, or a session waiting on the one above it. */
function NodeRow({ n, depth, help, now }: { n: Node; depth: number; help: Record<string, string>; now: number }) {
  const head = depth === 0;
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-3.5 py-2.5 border-t border-line first:border-t-0 text-[12.5px]" style={{ paddingLeft: 14 + depth * 22 }}>
        <div className="flex items-center gap-2 min-w-0">
          {head ? <Lock size={13} className="shrink-0" style={{ color: '#ffb38a' }} /> : <CornerDownRight size={13} className="shrink-0 text-mute" />}
          <span className="pill mono shrink-0" title="Session ID (SPID)">{n.session}</span>
          {head && n.idle && <StateTag kind="serious">idle, transaction open</StateTag>}
          {head && !n.idle && <StateTag kind="warn">{n.status ?? 'running'}{n.waitType ? `, waiting on ${n.waitType}` : ''}</StateTag>}
          {!head && <WaitTag type={n.waitType} help={help[n.waitType ?? '']} />}
          {!head && <span className="tabular-nums whitespace-nowrap shrink-0" style={{ color: (n.waitMs ?? 0) >= 5000 ? '#ff8a8a' : undefined }}>waiting {dur(n.waitMs)}</span>}
          <span className="mono text-ink2 truncate" title={n.statement ?? undefined}>{n.statement ?? <span className="text-mute">(no statement)</span>}</span>
        </div>
        <div className="flex items-center justify-end gap-3 min-w-0"><SessionLink link={n.link} /></div>
        <div className="col-span-2 text-mute text-[11.5px] flex flex-wrap gap-x-3" style={{ paddingLeft: 21 }}>
          {head && n.idle && n.lastEnd && <span>its last request ended <Ago ts={n.lastEnd} /> ({dur(now - n.lastEnd)} holding locks with nothing running)</span>}
          {head && !n.idle && n.reqStart && <span>running for {dur(now - n.reqStart)}</span>}
          {n.database && <span>database <span className="mono">{n.database}</span></span>}
          {n.host && <span>from <span className="mono">{n.host}</span>{n.pid ? <span className="mono">:{n.pid}</span> : null}</span>}
          {n.program && <span>{n.program}</span>}
          {n.waitResource && !head && <span className="mono">{n.waitResource}</span>}
        </div>
      </div>
      {n.children.map((c) => <NodeRow key={c.session} n={c} depth={depth + 1} help={help} now={now} />)}
    </>
  );
}

function LiveCard({ live, s, onEpisode }: { live: { data: Live | null; error: Error | null }; s: ServerView; onEpisode: (id: number) => void }) {
  const l = live.data;
  void onEpisode;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Activity size={14} className="text-mute" />Blocking now</span>}
      sub={l?.ts ? <>who waits on whom, as of the poll <Ago ts={l.ts} /></> : 'who waits on whom, as of the latest poll'}>
      {live.error ? <ErrorBox error={live.error} /> : !l ? <Spinner /> : l.stale || !l.ts ? (
        <div className="px-3.5 py-4 text-mute text-[12.5px]">{s.state === 'paused' ? 'Collection is paused for this server.' : 'No recent poll: see the status above.'}</div>
      ) : !l.chains.length ? (
        <div className="px-3.5 py-4 text-[12.5px] inline-flex items-center gap-2 text-ink2"><CircleCheck size={14} style={{ color: '#5fd38a' }} />No session is waiting on another one.</div>
      ) : (
        <div className="flex flex-col">
          {l.chains.map((c) => (
            <div key={c.head.session} className="border-t border-line first:border-t-0">
              <div className="flex flex-wrap items-center gap-2 px-3.5 pt-2.5 text-[12px] text-mute">
                <span className="text-ink font-medium">Session {c.head.session} is holding up {c.blocked} {c.blocked === 1 ? 'session' : 'sessions'}</span>
                <span>longest waiting {dur(c.maxWaitMs)}</span>
                {c.cycle && <StateTag kind="crit">circular: a deadlock SQL Server will end</StateTag>}
              </div>
              <NodeRow n={c.head} depth={0} help={l.help} now={l.ts!} />
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- history

function HistoryCard({ eps, selected, onSelect }: { eps: { data: Episode[] | null; error: Error | null }; selected: number | null; onSelect: (id: number | null) => void }) {
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Hourglass size={14} className="text-mute" />Blocking history</span>}
      sub="Episodes where a session held others up for a second or more. Click one for every session it held up.">
      {eps.error ? <ErrorBox error={eps.error} /> : !eps.data ? <Spinner /> : (
        <DataTable rows={eps.data} initialSort="start" rowKey={(r: Episode) => r.id} paged noun="episodes"
          onRow={(r: Episode) => onSelect(selected === r.id ? null : r.id)}
          empty={<Empty title="No blocking in this window">Blocking shows here once a session waits a second or more on another one.</Empty>}
          cols={[
            { key: 'start', label: 'Began', sort: (r: Episode) => r.start, render: (r: Episode) => (
              <span className="inline-flex items-center gap-2 whitespace-nowrap" style={selected === r.id ? { color: 'var(--color-brand)' } : undefined}>
                <Ago ts={r.start} />{r.ongoing && <StateTag kind="crit">ongoing</StateTag>}
              </span>
            ) },
            { key: 'head', label: 'Held up by', render: (r: Episode) => (
              <div className="max-w-[460px] flex flex-col gap-0.5">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="pill mono shrink-0">{r.head.session}</span>
                  {r.head.idle && r.head.openTran > 0 && <StateTag kind="serious">idle, transaction open</StateTag>}
                  <span className="mono text-[12px] truncate" title={r.head.statement ?? undefined}>{r.head.statement ?? '—'}</span>
                </div>
                <div className="pl-0.5" onClick={(e) => e.stopPropagation()}><SessionLink link={r.head.link} /></div>
              </div>
            ) },
            { key: 'dur', label: 'Lasted', num: true, sort: (r: Episode) => r.durationMs, render: (r: Episode) => <HoverTip tip={`Seen in ${r.polls} ${r.polls === 1 ? 'poll' : 'polls'}; it ended before the next one.`} underline="hover">{dur(r.durationMs)}</HoverTip> },
            { key: 'n', label: 'Sessions held', num: true, sort: (r: Episode) => r.victims, render: (r: Episode) => <span>{num(r.victims)}{r.blockedMax !== r.victims ? <span className="text-mute text-[11px]"> · {r.blockedMax} at once</span> : null}</span> },
            { key: 'max', label: 'Longest wait', num: true, sort: (r: Episode) => r.waitMaxMs, render: (r: Episode) => <span style={{ color: r.waitMaxMs >= 10000 ? '#ff8a8a' : undefined }}>{dur(r.waitMaxMs)}</span> },
            { key: 'total', label: 'Time held up', num: true, sort: (r: Episode) => r.waitTotalMs, render: (r: Episode) => <span className="whitespace-nowrap">{dur(r.waitTotalMs)}</span> },
            { key: 'w', label: 'Waits', render: (r: Episode) => <div className="flex flex-wrap gap-1 max-w-[180px]">{Object.keys(r.waitTypes).map((t) => <WaitTag key={t} type={t} />)}</div> },
          ]} />
      )}
    </Card>
  );
}

function EpisodeCard({ id, onClose }: { id: number; onClose: () => void }) {
  const e = useApi<EpisodeDetail>(`/api/sqlserver/blocking/${id}`, [id]);
  const d = e.data;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Lock size={14} className="text-mute" />Episode: session {d?.head.session ?? '…'} {d?.ongoing ? 'is holding' : 'held'} up {d?.victims ?? '…'} {d?.victims === 1 ? 'session' : 'sessions'}</span>}
      sub={d ? <>began <Ago ts={d.start} />, lasted {dur(d.durationMs)}{d.head.database ? <> in <span className="mono">{d.head.database}</span></> : null}</> : null}
      right={<button type="button" className="btn btn-ghost h-7" onClick={onClose}>Close</button>}>
      {e.error ? <ErrorBox error={e.error} /> : !d ? <Spinner /> : (
        <div className="flex flex-col">
          {d.head.idle && d.head.openTran > 0 && (
            <div className="px-3.5 py-2.5 text-[12.5px] text-ink2 border-b border-line">
              The head blocker was <b className="text-ink">idle with a transaction open</b>: its request had finished, but it hadn't committed or rolled back, so its locks stayed.
              {d.head.link?.execution ? <> That request was <span className="mono">{d.head.link.execution.operation}</span> in {d.head.link.service}: look for a path that returns before committing (an exception, a timeout), or work done inside the transaction that could happen after it.</> : null}
            </div>
          )}
          {d.peak && (
            <>
              <div className="px-3.5 pt-2.5 text-[11.5px] uppercase tracking-wide text-mute">At its worst ({d.peak.blocked} waiting at once)</div>
              <NodeRow n={d.peak.head} depth={0} help={d.help} now={d.lastSeen} />
            </>
          )}
          <div className="px-3.5 pt-3 pb-1 text-[11.5px] uppercase tracking-wide text-mute border-t border-line">Every session it held up</div>
          <DataTable rows={d.victimList} initialSort="w" rowKey={(v: Victim) => `${v.session}:${v.reqStart}`}
            cols={[
              { key: 's', label: 'Session', sort: (v: Victim) => v.session, render: (v: Victim) => <span className="pill mono">{v.session}</span> },
              { key: 'st', label: 'Statement', render: (v: Victim) => <span className="mono text-[12px] truncate block max-w-[440px]" title={v.statement ?? undefined}>{v.statement ?? '—'}</span> },
              { key: 'on', label: 'Waited on', sort: (v: Victim) => v.blockedBy, render: (v: Victim) => <span className="mono text-ink2">{v.blockedBy}</span> },
              { key: 'wt', label: 'Wait', render: (v: Victim) => <WaitTag type={v.waitType} help={d.help[v.waitType ?? '']} /> },
              { key: 'w', label: 'Waited', num: true, sort: (v: Victim) => v.maxWaitMs, render: (v: Victim) => <HoverTip tip="The longest wait a poll saw: at least this long." underline="hover">{dur(v.maxWaitMs)}</HoverTip> },
              { key: 'r', label: 'Request', render: (v: Victim) => <SessionLink link={v.link} /> },
            ]} />
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- waits

function WaitsCard({ waits }: { waits: { data: Waits | null; error: Error | null } }) {
  const w = waits.data;
  const cats = (w?.categories ?? []).map((c) => c.category);
  const series: SeriesDef[] = cats.map((c) => ({ key: c, label: CAT_LABEL[c], color: CAT_COLOR[c], type: 'area', stack: 'w' }));
  const max = Math.max(1, ...(w?.types ?? []).map((t) => t.waitMs));
  const change = (cur: number, prev: number | null) => {
    if (prev == null) return null;
    if (!prev) return cur > 0 ? <span style={{ color: '#ffb38a' }}>new</span> : null;
    const r = cur / prev;
    if (r > 0.8 && r < 1.25) return <span className="text-mute">about the same</span>;
    return <span style={{ color: r > 1 ? '#ffb38a' : '#5fd38a' }}>{r > 1 ? `${r.toFixed(r >= 10 ? 0 : 1)}× more` : `${Math.round((1 - r) * 100)}% less`}</span>;
  };
  return (
    <>
      <ChartCard title="What SQL Server waits on" sub="tasks waiting, on average (1 = one task waiting the whole time); signal waits (waiting for a CPU) count as CPU" series={series}>
        {waits.error ? <ErrorBox error={waits.error} /> : !w ? <Spinner /> : !w.coveredMs ? (
          <Empty title="No wait stats yet">The collector samples wait stats every minute; the first change shows after the second sample.</Empty>
        ) : (
          <TimeChart data={w.series} series={series} height={200} fmt={(v) => v.toFixed(v < 10 ? 2 : 1)} />
        )}
      </ChartCard>
      {w && w.coveredMs > 0 && (
        <Card pad={false} title="Wait types" sub={<>the time waited in this window, against the same length of time before it{w.signalShare >= 25 ? <> · <span style={{ color: '#ffb38a' }}>{pct(w.signalShare, 0)} of all waiting was for a CPU: CPU pressure</span></> : null}</>}>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 px-3.5 py-2.5 border-b border-line text-[12.5px]">
            {w.categories.map((c) => (
              <span key={c.category} className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: CAT_COLOR[c.category] }} />
                <span className="text-ink">{c.label}</span><span className="text-mute tabular-nums">{pct(c.share, 0)}</span>
                <span className="text-[11.5px]">{change(c.waitMs, c.prevWaitMs)}</span>
              </span>
            ))}
          </div>
          <DataTable rows={w.types} initialSort="wait" rowKey={(t: Waits['types'][number]) => t.type} paged noun="wait types"
            cols={[
              { key: 'type', label: 'Wait type', sort: (t: Waits['types'][number]) => t.type, render: (t: Waits['types'][number]) => (
                <div className="flex flex-col gap-0.5 max-w-[520px]">
                  <span className="inline-flex items-center gap-2"><span className="inline-block w-2 h-2 rounded-sm" style={{ background: CAT_COLOR[t.category] }} /><span className="mono">{t.type}</span></span>
                  {t.help && <span className="text-mute text-[11.5px]">{t.help}</span>}
                </div>
              ) },
              { key: 'cat', label: 'Kind', sort: (t: Waits['types'][number]) => t.category, render: (t: Waits['types'][number]) => <span className="text-ink2 whitespace-nowrap">{CAT_LABEL[t.category]}</span> },
              { key: 'wait', label: 'Time waited', num: true, sort: (t: Waits['types'][number]) => t.waitMs, render: (t: Waits['types'][number]) => <span className="inline-flex items-center gap-2 justify-end whitespace-nowrap"><ShareBar value={t.waitMs} max={max} color={CAT_COLOR[t.category]} w={60} />{dur(t.waitMs)}</span> },
              { key: 'share', label: 'Share', num: true, sort: (t: Waits['types'][number]) => t.share, render: (t: Waits['types'][number]) => pct(t.share, 1) },
              { key: 'n', label: 'Waits', num: true, sort: (t: Waits['types'][number]) => t.tasks, render: (t: Waits['types'][number]) => num(t.tasks) },
              { key: 'avg', label: 'Avg wait', num: true, sort: (t: Waits['types'][number]) => t.avgMs ?? 0, render: (t: Waits['types'][number]) => (t.avgMs == null ? '—' : ms(t.avgMs)) },
              { key: 'sig', label: 'For a CPU', num: true, sort: (t: Waits['types'][number]) => t.signalShare, render: (t: Waits['types'][number]) => <HoverTip tip="Signal wait: the resource was ready and the task waited for a CPU to run on." underline="hover">{pct(t.signalShare, 0)}</HoverTip> },
              { key: 'chg', label: 'vs before', num: true, sort: (t: Waits['types'][number]) => (t.prevWaitMs ? t.waitMs / t.prevWaitMs : t.waitMs ? 1e9 : 0), render: (t: Waits['types'][number]) => change(t.waitMs, t.prevWaitMs) ?? <span className="text-mute">—</span> },
            ]} />
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------- setup

const LOGIN_SQL = `-- On the SQL Server, as an administrator: a login that can read the server's DMVs and nothing else.
CREATE LOGIN obzerver WITH PASSWORD = 'choose-a-strong-password', CHECK_POLICY = ON;
GRANT VIEW SERVER STATE TO obzerver;
-- SQL Server 2022 and later can grant less instead:
-- GRANT VIEW SERVER PERFORMANCE STATE TO obzerver;`;

function Setup({ onSaved }: { onSaved: () => void }) {
  return (
    <div className="grid grid-cols-1 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4">
      <Card title="Collect from a SQL Server">
        <div className="flex flex-col gap-3 text-[12.5px] text-ink2">
          <p>The apps' traces show each query from the app's side. The collector shows the server's: which session is holding up which, what it was running, and what SQL Server spends its time waiting on. It reads SQL Server's dynamic management views every 15 seconds and changes nothing.</p>
          <p>Each session leads to the request that sent its statement: the Node SDK (0.22.0 and later) records the session ID of every SQL Server query; .NET apps can add it as <span className="mono">obzerver.mssql.session_id</span> (see the docs).</p>
          <div>
            <div className="flex items-center justify-between mb-1.5"><span className="text-ink font-medium">1. Create a read-only login</span><CopyButton text={LOGIN_SQL} /></div>
            <pre className="mono text-[11.5px] bg-[#101016] border border-line rounded-md p-3 overflow-x-auto whitespace-pre">{LOGIN_SQL}</pre>
          </div>
          <div className="text-ink font-medium">2. Add the server (here, or with <span className="mono">OBZERVER_MSSQL</span>)</div>
          <div className="text-mute">SQL Server 2016 or later, and Azure SQL Managed Instance. The Obzerver server must reach it on its port (1433 by default).</div>
        </div>
      </Card>
      <Card title="Add a SQL Server"><ServerForm current={null} onSaved={onSaved} /></Card>
    </div>
  );
}

interface TestResult { ok: boolean; error: string | null; product: string | null; info: Info | null; warnings: string[] }

function ServerForm({ current, onSaved }: { current: ServerView | null; onSaved: () => void }) {
  const [f, setF] = useState({
    name: current?.name ?? '', host: current?.host ?? '', port: String(current?.port ?? 1433), user: current?.user ?? 'obzerver', password: '',
    database: current?.database ?? '', encrypt: current?.encrypt ?? true, trustServerCertificate: current?.trustServerCertificate ?? false,
    intervalS: String(current?.intervalS ?? 15), enabled: current?.enabled ?? true, connectionString: '',
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const set = (k: keyof typeof f) => (v: string | boolean) => setF((x) => ({ ...x, [k]: v }));
  const body = () => ({
    ...(f.connectionString.trim() ? { connectionString: f.connectionString.trim() } : {}),
    name: f.name || undefined, host: f.host || undefined, port: Number(f.port) || undefined, user: f.user || undefined, password: f.password || undefined,
    database: f.database || null, encrypt: f.encrypt, trustServerCertificate: f.trustServerCertificate, intervalS: Number(f.intervalS) || undefined, enabled: f.enabled,
  });
  const test = async () => {
    setBusy(true); setResult(null);
    try { setResult(await api<TestResult>('/api/sqlserver/test', { method: 'POST', json: { ...body(), id: current?.id } })); }
    catch (e) { setResult({ ok: false, error: (e as Error).message, product: null, info: null, warnings: [] }); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    try {
      const s = await api<ServerView>(current ? `/api/sqlserver/servers/${current.id}` : '/api/sqlserver/servers', { method: current ? 'PUT' : 'POST', json: body() });
      toast.success(current ? `Saved ${s.name}` : `Collecting from ${s.name}`, { description: current ? undefined : 'The first poll runs now; wait stats need two samples, a minute apart.' });
      onSaved();
    } catch (e) { toast.error('Not saved', { description: (e as Error).message }); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!current || !await confirm(`Stop collecting from ${current.name} and delete its blocking history and wait stats?`, { danger: true, confirmLabel: 'Delete' })) return;
    await api(`/api/sqlserver/servers/${current.id}`, { method: 'DELETE' });
    toast.success(`Removed ${current.name}`);
    onSaved();
  };
  const check = (k: 'encrypt' | 'trustServerCertificate' | 'enabled', label: ReactNode) => (
    <label className="inline-flex items-center gap-2 text-[13px] cursor-pointer"><input type="checkbox" checked={f[k]} onChange={(e) => set(k)(e.target.checked)} />{label}</label>
  );
  return (
    <div className="flex flex-col gap-3">
      {!current && (
        <Field label="Connection string (optional)" hint={<>An <span className="mono">mssql://login:password@host:1433/database</span> URL, or the ADO.NET form (<span className="mono">Server=…;User Id=…;Password=…</span>). It fills in the fields it has.</>}>
          <Input className="input mono w-full" type="password" autoComplete="off" placeholder="Server=sql01,1433;User Id=obzerver;Password=…;TrustServerCertificate=True" value={f.connectionString} onChange={(e) => set('connectionString')(e.target.value)} />
        </Field>
      )}
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_1fr_110px] gap-3">
        <Field label="Name"><Input className="input w-full" placeholder="sql-prod-1" value={f.name} onChange={(e) => set('name')(e.target.value)} /></Field>
        <Field label="Host"><Input className="input mono w-full" placeholder="sql01.internal" value={f.host} onChange={(e) => set('host')(e.target.value)} /></Field>
        <Field label="Port"><Input className="input mono w-full" inputMode="numeric" value={f.port} onChange={(e) => set('port')(e.target.value)} /></Field>
      </div>
      <div className="grid grid-cols-1 @lg:grid-cols-[1fr_1fr_1fr] gap-3">
        <Field label="Login"><Input className="input mono w-full" autoComplete="off" value={f.user} onChange={(e) => set('user')(e.target.value)} /></Field>
        <Field label="Password" hint={current?.hasPassword ? 'Leave empty to keep the stored one.' : undefined}>
          <Input className="input mono w-full" type="password" autoComplete="new-password" placeholder={current?.hasPassword ? '••••••••' : ''} value={f.password} onChange={(e) => set('password')(e.target.value)} />
        </Field>
        <Field label="Database (optional)" hint="Only where the login connects; the DMVs cover the whole server."><Input className="input mono w-full" placeholder="master" value={f.database} onChange={(e) => set('database')(e.target.value)} /></Field>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        {check('encrypt', 'Encrypt the connection')}
        {check('trustServerCertificate', <HoverTip tip="Accept the server's certificate without checking it: common for self-hosted and Docker servers with a self-signed one." underline="hover">Trust server certificate</HoverTip>)}
        {current && check('enabled', 'Collecting')}
        <span className="inline-flex items-center gap-2 text-[13px]">Poll blocking every
          <Select value={f.intervalS} onChange={(e) => set('intervalS')(e.target.value)} className="w-[90px]" aria-label="Poll interval">
            {['5', '10', '15', '30', '60'].map((s) => <option key={s} value={s}>{s} s</option>)}
          </Select>
        </span>
      </div>
      {result && (
        <div className="rounded-md border px-3 py-2.5 text-[12.5px] flex flex-col gap-1" style={{ borderColor: result.ok ? '#1f5f3a' : '#6b2a2a', background: result.ok ? 'rgba(31,95,58,.12)' : 'rgba(107,42,42,.14)' }}>
          {result.ok ? (
            <span className="inline-flex items-center gap-2 text-ink"><CircleCheck size={14} style={{ color: '#5fd38a' }} />Connected: {result.product} <span className="mono">{result.info?.version}</span>{result.info?.edition ? `, ${result.info.edition}` : ''}, as <span className="mono">{result.info?.login}</span>, with VIEW SERVER STATE.</span>
          ) : <span className="inline-flex items-start gap-2" style={{ color: '#ff8a8a' }}><CircleAlert size={14} className="mt-0.5 shrink-0" />{result.error}</span>}
          {result.warnings.map((w) => <span key={w} className="text-ink2">{w}</span>)}
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" className="btn" disabled={busy} onClick={test}><PlugZap size={13} />Test connection</button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>{current ? 'Save' : 'Add and start collecting'}</button>
        {current && <button type="button" className="btn btn-ghost ml-auto" disabled={busy} onClick={remove}><Trash2 size={13} />Remove</button>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- deadlocks (0.22.2)

type Pattern = 'opposite-order' | 'read-then-update' | 'scan' | 'serializable' | 'parallelism' | 'other';
interface DeadlockGroup { signature: string; title: string; pattern: Pattern; patternTitle: string; count: number; first: number; last: number; lastId: number; statements: string[]; objects: string[]; victimStatement: string | null }
interface DeadlockList { server: string | null; total: number; groups: DeadlockGroup[] }
interface DlProcess {
  id: string; session: number | null; victim: boolean; statement: string | null; name: string | null; waitMode: string | null; waitResource: string | null; waitMs: number | null;
  isolation: string | null; database: string | null; login: string | null; host: string | null; program: string | null; pid: number | null; transactions: number | null; batchStart: number | null;
  holds: Array<{ resource: string; mode: string }>; wants: Array<{ resource: string; mode: string; convert: boolean }>; link: Link | null;
}
interface DlResource { id: string; kind: string; object: string | null; index: string | null; mode: string | null; label: string }
interface DeadlockDetail { here: string | null; id: number; server: string; ts: number; title: string; pattern: Pattern; help: { title: string; fix: string }; processes: DlProcess[]; resources: DlResource[]; others: Array<{ id: number; ts: number }> }

const LOCK_MODE: Record<string, string> = { S: 'shared (read)', U: 'update', X: 'exclusive (write)', IS: 'intent shared', IX: 'intent exclusive', SIX: 'shared + intent exclusive', 'Sch-S': 'schema stability', 'Sch-M': 'schema change', 'RangeS-S': 'range shared', 'RangeS-U': 'range update', 'RangeI-N': 'range insert', 'RangeX-X': 'range exclusive' };
const mode = (m: string | null | undefined) => (m ? <HoverTip tip={`${m}: ${LOCK_MODE[m] ?? 'lock mode'}`} underline="hover"><span className="mono">{m}</span></HoverTip> : null);

function DeadlocksCard({ list, selected, onSelect }: { list: { data: DeadlockList | null; error: Error | null }; selected: number | null; onSelect: (id: number | null) => void }) {
  const l = list.data;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Swords size={14} className="text-mute" />Deadlocks</span>}
      sub="Two transactions each waiting for the other: SQL Server ends one (error 1205). The same statements again are one row.">
      {list.error ? <ErrorBox error={list.error} /> : !l ? <Spinner /> : (
        <DataTable rows={l.groups} initialSort="last" rowKey={(g: DeadlockGroup) => g.signature} paged={l.groups.length > 20} noun="deadlocks"
          onRow={(g: DeadlockGroup) => onSelect(selected === g.lastId ? null : g.lastId)}
          empty={<Empty title="No deadlocks in this window">SQL Server records every deadlock (its system_health session); they show here as the collector reads them.</Empty>}
          cols={[
            { key: 'title', label: 'Between', render: (g: DeadlockGroup) => (
              <div className="flex flex-col gap-0.5 max-w-[520px]">
                <span className="mono text-[12.5px] text-ink" style={selected === g.lastId ? { color: 'var(--color-brand)' } : undefined}>{g.title}</span>
                <span className="text-mute text-[11.5px] truncate" title={g.statements.join('\n')}>{g.objects.join(', ') || g.statements[0]}</span>
              </div>
            ) },
            { key: 'pattern', label: 'Pattern', render: (g: DeadlockGroup) => <span className="text-ink2 text-[12px]">{g.patternTitle}</span> },
            { key: 'count', label: 'Times', num: true, sort: (g: DeadlockGroup) => g.count, render: (g: DeadlockGroup) => <span style={{ color: g.count > 1 ? '#ff8a8a' : undefined }}>{num(g.count)}</span> },
            { key: 'last', label: 'Last', num: true, sort: (g: DeadlockGroup) => g.last, render: (g: DeadlockGroup) => <span className="whitespace-nowrap"><Ago ts={g.last} /></span> },
          ]} />
      )}
    </Card>
  );
}

/** Who held what and wanted what: sessions on the left, the locked resources on the right. */
function DeadlockGraph({ d }: { d: DeadlockDetail }) {
  const ps = d.processes, rs = d.resources;
  const rowH = 74, h = Math.max(ps.length, rs.length) * rowH + 30, W = 760;
  const py = (i: number) => 30 + i * rowH + (Math.max(ps.length, rs.length) - ps.length) * rowH / 2;
  const ry = (i: number) => 30 + i * rowH + (Math.max(ps.length, rs.length) - rs.length) * rowH / 2;
  const PX = 20, PW = 250, RX = W - 290, RW = 270, BH = 46;
  const rIdx = new Map(rs.map((r, i) => [r.id, i]));
  return (
    <svg viewBox={`0 0 ${W} ${h}`} className="w-full max-w-[760px]" role="img" aria-label="Deadlock graph">
      <defs>
        <marker id="dl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#8a8aa0" /></marker>
        <marker id="dl-arrow-w" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#ffb38a" /></marker>
      </defs>
      {ps.flatMap((p, i) => [
        ...p.holds.map((hd, k) => { const j = rIdx.get(hd.resource); if (j == null) return null; const y1 = ry(j) + BH / 2 - 8, y2 = py(i) + BH / 2 - 8;
          return <g key={`h${i}${k}`}><path d={`M${RX},${y1} C${RX - 120},${y1} ${PX + PW + 120},${y2} ${PX + PW + 4},${y2}`} fill="none" stroke="#8a8aa0" strokeWidth="1.5" markerEnd="url(#dl-arrow)" />
            <text x={RX - 10} y={y1 - 6} fill="#9a9ab0" fontSize="11" textAnchor="end">held {hd.mode}</text></g>; }),
        ...p.wants.map((w, k) => { const j = rIdx.get(w.resource); if (j == null) return null; const y1 = py(i) + BH / 2 + 8, y2 = ry(j) + BH / 2 + 8;
          return <g key={`w${i}${k}`}><path d={`M${PX + PW},${y1} C${PX + PW + 120},${y1} ${RX - 120},${y2} ${RX - 4},${y2}`} fill="none" stroke="#ffb38a" strokeWidth="1.5" strokeDasharray="5 4" markerEnd="url(#dl-arrow-w)" />
            <text x={PX + PW + 10} y={y1 + 15} fill="#ffb38a" fontSize="11">wants {w.mode}{w.convert ? ' (convert)' : ''}</text></g>; }),
      ])}
      {ps.map((p, i) => (
        <g key={p.id}>
          <rect x={PX} y={py(i)} width={PW} height={BH} rx="8" fill={p.victim ? 'rgba(208,59,59,.16)' : '#17171f'} stroke={p.victim ? '#d03b3b' : '#33333f'} />
          <text x={PX + 12} y={py(i) + 19} fill="#e8e8f0" fontSize="12.5" fontWeight="600">Session {p.session ?? '?'}{p.victim ? '  ✕ victim' : ''}</text>
          <text x={PX + 12} y={py(i) + 36} fill="#9a9ab0" fontSize="11.5" fontFamily="ui-monospace, monospace">{(p.name ?? p.statement ?? '').slice(0, 34)}</text>
        </g>
      ))}
      {rs.map((r, i) => (
        <g key={r.id}>
          <rect x={RX} y={ry(i)} width={RW} height={BH} rx="4" fill="#14141b" stroke="#44445a" />
          <text x={RX + 12} y={ry(i) + 19} fill="#e8e8f0" fontSize="12.5">{r.label.slice(0, 36)}</text>
          <text x={RX + 12} y={ry(i) + 36} fill="#9a9ab0" fontSize="11">{r.kind === 'key' ? 'row lock' : `${r.kind} lock`}{r.object ? ` · database ${r.object.split('.')[0]}` : ''}</text>
        </g>
      ))}
    </svg>
  );
}

function DeadlockCard({ id, onSelect }: { id: number; onSelect: (id: number | null) => void }) {
  const r = useApi<DeadlockDetail>(`/api/sqlserver/deadlocks/${id}`, [id]);
  const d = r.data;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Swords size={14} className="text-mute" />Deadlock: <span className="mono">{d?.title ?? '…'}</span></span>}
      sub={d ? <><Ago ts={d.ts} />{d.others.length ? <>, and {d.others.length} other {d.others.length === 1 ? 'time' : 'times'} with the same statements</> : null}</> : null}
      right={<div className="flex items-center gap-2">
        {d && <a className="btn h-7" href={`/api/sqlserver/deadlocks/${d.id}/xdl?project=${encodeURIComponent(currentProject())}`} title="The report as SQL Server wrote it: SSMS opens .xdl files as a graph"><Download size={13} />.xdl</a>}
        <button type="button" className="btn btn-ghost h-7" onClick={() => onSelect(null)}>Close</button>
      </div>}>
      {r.error ? <ErrorBox error={r.error} /> : !d ? <Spinner /> : (
        <div className="flex flex-col">
          <div className="flex items-start gap-2.5 px-3.5 py-3 border-b border-line text-[12.5px]">
            <Lightbulb size={15} className="mt-0.5 shrink-0" style={{ color: '#fab219' }} />
            <div><div className="text-ink font-medium">{d.help.title}</div><div className="text-ink2 mt-0.5 leading-relaxed">{d.help.fix}</div>{d.here && <div className="text-ink mt-1">{d.here}</div>}</div>
          </div>
          <div className="px-3.5 py-3 border-b border-line overflow-x-auto"><DeadlockGraph d={d} /></div>
          <DataTable rows={d.processes} initialSort="victim" rowKey={(p: DlProcess) => p.id}
            cols={[
              { key: 'victim', label: 'Session', sort: (p: DlProcess) => (p.victim ? 0 : 1), render: (p: DlProcess) => (
                <span className="inline-flex items-center gap-2"><span className="pill mono">{p.session ?? '?'}</span>{p.victim ? <StateTag kind="crit">victim, rolled back</StateTag> : <StateTag kind="neutral">went on</StateTag>}</span>
              ) },
              { key: 'st', label: 'Statement', render: (p: DlProcess) => (
                <div className="flex flex-col gap-0.5 max-w-[320px]">
                  <span className="mono text-[12px] truncate" title={p.statement ?? undefined}>{p.statement ?? '—'}</span>
                  <span className="text-mute text-[11.5px]">{p.isolation ?? 'isolation unknown'}{p.waitMs != null ? `, waited ${dur(p.waitMs)}` : ''}</span>
                </div>
              ) },
              { key: 'locks', label: 'Held → wanted', render: (p: DlProcess) => {
                const lab = (rid: string) => d.resources.find((x) => x.id === rid)?.label ?? rid;
                return <div className="flex flex-col gap-0.5 text-[12px] whitespace-nowrap">
                  {p.holds.map((h) => <span key={`h${h.resource}`} className="text-ink2">held {mode(h.mode)} on {lab(h.resource)}</span>)}
                  {p.wants.map((w) => <span key={`w${w.resource}`} style={{ color: '#ffb38a' }}>wanted {mode(w.mode)} on {lab(w.resource)}</span>)}
                </div>;
              } },
              { key: 'req', label: 'Request', render: (p: DlProcess) => <SessionLink link={p.link} /> },
            ]} />
          {d.others.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2.5 border-t border-line text-[12px]">
              <span className="text-mute mr-1">Same deadlock:</span>
              {d.others.slice(0, 12).map((o) => <button key={o.id} type="button" className="pill hover:text-ink" onClick={() => onSelect(o.id)}><Ago ts={o.ts} /></button>)}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
