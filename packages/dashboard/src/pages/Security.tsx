import { useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Ban, KeyRound, LayoutDashboard, PackageSearch, Radar, RotateCcw, Shield, ShieldAlert, ShieldCheck, TextCursorInput } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ChangedBy } from '../components/Activity';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { num, time } from '../lib/format';
import { SecretLeaks } from './Secrets';
import { Vulnerabilities } from './Vulnerabilities';
import { Ago, Card, DataTable, Empty, ErrorBox, HoverTip, PageHeader, Seg, Spinner, Stat, StateTag, StatusBadge } from '../components/ui';

type Kind = 'signin' | 'scan' | 'injection';
interface Attack {
  id: number; kind: Kind; service: string; env: string | null; by: 'address' | 'account' | 'unknown'; actor: string | null; severity: 'info' | 'warning' | 'critical'; status: string;
  firstSeen: number; lastSeen: number; count: number; active: boolean; title: string; advice: string; unsure: boolean;
  detail: {
    accounts?: string[]; clients?: string[]; what?: Record<string, number>; paths?: Record<string, { n: number; status: number | null }>;
    gotIn?: { ts: number; account: string | null; traceId: string | null }; served?: Array<{ path: string; traceId: string | null }>;
    reached?: { error: string; statement: string | null; sample: string; where: string; traceId: string | null };
  };
}
interface Ev { id: number; ts: number; client: string | null; account: string | null; method: string | null; path: string | null; status: number | null; traceId: string | null; what: string | null; sample: string | null }
interface Summary { kinds: Record<Kind, { attacks: number; requests: number }>; attention: number }

const KINDS: Record<Kind, { label: string; Icon: typeof Shield; tile: string }> = {
  signin: { label: 'Sign-in attack', Icon: KeyRound, tile: 'Sign-in attacks' },
  scan: { label: 'Scanner', Icon: Radar, tile: 'Scanners' },
  injection: { label: 'Suspicious input', Icon: TextCursorInput, tile: 'Suspicious input' },
};
const exact = (t: number) => new Date(t).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' });

/** What came of it, in two or three words. */
function Outcome({ a }: { a: Attack }) {
  if (a.status !== 'open') return <StateTag kind={a.status === 'resolved' ? 'good' : 'neutral'}>{a.status === 'resolved' ? 'handled' : 'ignored'}</StateTag>;
  if (a.detail.gotIn) return <StateTag kind="crit">got in</StateTag>;
  if (a.detail.reached) return <StateTag kind="crit">reached the database</StateTag>;
  if (a.detail.served?.length) return <StateTag kind="crit">file served</StateTag>;
  if (a.kind === 'signin') return <StateTag kind="warn">{a.active ? 'under way' : a.unsure ? 'can\'t tell if anyone got in' : 'no one got in'}</StateTag>;
  return <span className="text-mute">nothing came of it</span>;
}

type Tab = 'overview' | 'secrets' | 'vulnerabilities';
const SUB: Record<Tab, string> = {
  overview: 'Attacks seen in the traffic your apps already report. Obzerver doesn\'t block anything: it shows who, what they tried, and whether it worked.',
  secrets: 'Passwords, tokens, keys and card numbers your code wrote to logs, errors or LLM prompts. Redacted before storage; each row is a place to fix.',
  vulnerabilities: 'Packages your running apps have loaded that have a known vulnerability, and the version that fixes each one.',
};

/** 0.33.1: everything about security in one place. Overview: attacks in the traffic. Secret leaks: secrets the apps write. Vulnerabilities (0.33.2): packages to upgrade. */
export default function Security() {
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const asked = sp.get('tab');
  const tab: Tab = asked === 'secrets' || asked === 'vulnerabilities' ? asked : 'overview';
  const go = (t: Tab) => { if (t !== tab) nav(link(t === 'overview' ? '/security' : `/security?tab=${t}`)); };
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Shield size={18} className="text-brand" />} title="Security"
        sub={SUB[tab]} />
      <div className="flex flex-wrap gap-2 -mt-1" role="tablist" aria-label="Security">
        {([['overview', 'Overview', LayoutDashboard, win.meta?.openAttacks || null], ['secrets', 'Secret leaks', ShieldAlert, win.meta?.openSecrets || null], ['vulnerabilities', 'Vulnerabilities', PackageSearch, win.meta?.openVulnerabilities || null]] as const).map(([k, label, Icon, n]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => go(k)}
            className={`group flex items-center gap-2 h-9 px-3 rounded-lg border text-[13px] font-semibold transition-colors ${tab === k ? 'border-brand/60 bg-[rgba(255,61,127,.08)] text-ink cursor-default' : 'border-line text-ink2 cursor-pointer hover:bg-[#1b1b25] hover:border-line2 hover:text-ink'}`}>
            <Icon size={14} className={tab === k ? 'text-brand' : 'text-mute'} />{label}
            {n != null && <span className="text-[11px] font-semibold px-1.5 rounded-full tabular-nums bg-[#d03b3b] text-white">{n}</span>}
          </button>
        ))}
      </div>
      {tab === 'secrets' ? <SecretLeaks /> : tab === 'vulnerabilities' ? <Vulnerabilities /> : <Attacks />}
    </div>
  );
}

function Attacks() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [kind, setKind] = useState<Kind | ''>('');
  const [status, setStatus] = useState<'open' | 'resolved' | 'ignored' | ''>('open');
  const { data, error, reload } = useApi<{ attacks: Attack[]; summary: Summary; unseen: string[] }>(`/api/attacks${win.q({ kind, status })}`, [win.tick, kind, status]);
  const id = sp.get('id');
  const select = (v: number | null) => setSp((cur) => { const n = new URLSearchParams(cur); if (v) n.set('id', String(v)); else n.delete('id'); return n; }, { replace: true });
  const s = data?.summary, unseen = data?.unseen ?? [];
  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {(Object.keys(KINDS) as Kind[]).map((k) => (
          <Stat key={k} label={KINDS[k].tile} value={s ? num(s.kinds[k].attacks) : '—'} sub={s ? `${num(s.kinds[k].requests)} request${s.kinds[k].requests === 1 ? '' : 's'}` : ' '} onClick={() => setKind(kind === k ? '' : k)} />
        ))}
      </div>

      {id && <Detail key={id} id={id} onClose={() => select(null)} onChanged={() => { reload(); win.refresh(); }} />}

      <Card pad={false} title={(
        <div className="flex items-center gap-2 flex-wrap">
          <Seg value={kind} onChange={setKind} options={[{ id: '', label: 'All' }, { id: 'signin', label: 'Sign-in' }, { id: 'scan', label: 'Scanners' }, { id: 'injection', label: 'Input' }]} />
          <Seg value={status} onChange={setStatus} options={[{ id: 'open', label: 'Open' }, { id: 'resolved', label: 'Handled' }, { id: 'ignored', label: 'Ignored' }, { id: '', label: 'Any status' }]} />
        </div>
      )}>
        <div className="pt-2">
          {error ? <ErrorBox error={error} /> : !data ? <Spinner /> : (
            <DataTable rows={data.attacks} rowKey={(a) => String(a.id)} onRow={(a) => select(a.id)} paged={data.attacks.length > 10} noun="attacks" resetKey={`${kind}${status}`}
              empty={<Empty title={unseen.length ? 'No attacks that we can see' : 'No attacks in this window'} icon={unseen.length ? <Shield size={20} /> : <ShieldCheck size={20} className="text-[#3fb68b]" />}>
                Ten failed sign-ins in ten minutes from one address or on one account, probes for private files like /.env, and input written to be run as SQL or script show up here.
              </Empty>}
              cols={[
                { key: 't', label: 'What happened', render: (a) => {
                  const { Icon, label } = KINDS[a.kind];
                  return (
                    <div className="flex items-start gap-2.5 min-w-0">
                      <Icon size={15} className="shrink-0 mt-0.5" style={{ color: a.status === 'open' && a.severity === 'critical' ? '#ff6b6b' : a.status === 'open' && a.severity === 'warning' ? 'var(--color-warn)' : 'var(--color-mute)' }} />
                      <div className="min-w-0"><div className={`truncate max-w-[640px] ${a.severity === 'info' ? 'text-ink2' : 'font-medium'}`}>{a.title}</div><div className="text-mute text-[11.5px]">{label} · {a.service}</div></div>
                    </div>
                  );
                } },
                { key: 'o', label: 'Outcome', render: (a) => <Outcome a={a} /> },
                { key: 'c', label: 'Requests', num: true, sort: (a) => a.count, render: (a) => num(a.count) },
                { key: 'f', label: 'First seen', sort: (a) => a.firstSeen, render: (a) => <Ago ts={a.firstSeen} className="text-ink2" /> },
                { key: 'l', label: 'Last seen', sort: (a) => a.lastSeen, render: (a) => <Ago ts={a.lastSeen} className="text-ink2" /> },
              ]} />
          )}
        </div>
      </Card>
      {unseen.length > 0 && <div className="text-ink2 text-[12.5px]">Password guessing can't be seen on <b className="font-semibold text-ink">{unseen.join(', ')}</b>: sign-ins there come without the caller's address (<code>client.address</code> in OpenTelemetry). In Python, set <code>OTEL_SEMCONV_STABILITY_OPT_IN=http</code>; <a className="link" href="https://github.com/Obzerver-io/obzerver/blob/main/docs/security.md#apps-on-opentelemetry" target="_blank" rel="noreferrer">how, also behind a proxy</a>.</div>}
      <div className="text-mute text-[12px]">Addresses are kept only for the requests listed here, and go when your raw data does. Accounts are shown as pseudonyms.</div>
    </>
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => <div className="min-w-0"><div className="text-mute">{label}</div><div className="mt-0.5">{children}</div></div>;

function Detail({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const { data: a, error, reload } = useApi<Attack & { events: Ev[] }>(`/api/attacks/${id}`, [id, win.tick]);
  const set = async (status: string) => { await api(`/api/attacks/${id}`, { method: 'POST', json: { status } }); reload(); onChanged(); };
  const trace = (traceId: string | null | undefined, label: string) => (traceId ? <button className="btn h-7" onClick={() => nav(link(`/traces/${traceId}`))}>{label}</button> : null);
  if (error) return <Card title="Attack" right={<button className="btn btn-ghost h-6" onClick={onClose}>Close</button>}><ErrorBox error={error} /></Card>;
  if (!a) return <Card title="Attack"><Spinner /></Card>;
  const d = a.detail;
  const bad = a.severity === 'critical';
  const paths = Object.entries(d.paths ?? {}).sort((x, y) => y[1].n - x[1].n);
  return (
    <Card title={<span className="inline-flex items-center gap-2">{a.title}</span>} right={<button className="btn btn-ghost h-6" onClick={onClose}>Close</button>}>
      <div className="flex flex-col gap-4 text-[12.5px]">
        <div className="rounded-lg border px-3 py-2.5 flex items-center gap-2.5" style={bad ? { borderColor: '#6b2330', background: 'rgba(208,59,59,.10)' } : { borderColor: 'var(--color-line)', background: '#101016' }}>
          <ShieldAlert size={16} className="shrink-0" style={{ color: bad ? '#ff6b6b' : 'var(--color-mute)' }} />
          <div className="flex-1 min-w-0"><b className="text-ink">What to do: </b><span className="text-ink2">{a.advice}</span></div>
          {trace(d.gotIn?.traceId ?? d.reached?.traceId ?? d.served?.at(-1)?.traceId, d.gotIn ? 'The sign-in' : 'The request')}
        </div>

        <div className="grid grid-cols-2 @lg:grid-cols-4 gap-4">
          <Fact label={a.by === 'account' ? 'Account' : 'Address'}><span className="mono">{a.actor ?? 'not known'}</span></Fact>
          <Fact label="App">{a.service}{a.env ? <span className="text-mute"> · {a.env}</span> : null}</Fact>
          <Fact label="Seen"><b>{num(a.count)}</b> request{a.count === 1 ? '' : 's'} <span className="text-ink2">· first <Ago ts={a.firstSeen} /> · last <Ago ts={a.lastSeen} /></span></Fact>
          <Fact label="Status">
            <div className="flex gap-1.5 flex-wrap items-center">
              <Can perm="data.triage">
                {a.status !== 'resolved' && <button className="btn h-7" onClick={() => set('resolved')}><ShieldCheck size={13} />Mark handled</button>}
                {a.status === 'open' && <HoverTip underline="hover" tip={a.actor ? 'No alerts about it from now on (your own security test, for example). It keeps counting.' : 'No alerts about it.'}><button className="btn btn-ghost h-7" onClick={() => set('ignored')}><Ban size={13} />Ignore</button></HoverTip>}
                {a.status !== 'open' && <button className="btn btn-ghost h-7" onClick={() => set('open')}><RotateCcw size={13} />Reopen</button>}
              </Can>
            </div>
            <ChangedBy key={a.status} target={`attack:${a.id}`} />
          </Fact>
        </div>

        {d.reached && (
          <div className="flex flex-col gap-1.5">
            <div className="text-mute">The query it broke</div>
            <pre className="mono text-[12px] whitespace-pre-wrap break-all rounded-md border border-line px-3 py-2" style={{ background: '#101016' }}>{d.reached.statement ? `${d.reached.statement}\n` : ''}<span style={{ color: '#ff9b9b' }}>{d.reached.error}</span></pre>
          </div>
        )}
        {a.kind === 'signin' && (d.accounts?.length ?? 0) > 0 && (
          <Fact label={`Accounts tried (${d.accounts!.length >= 100 ? '100+' : d.accounts!.length})`}>
            <div className="flex flex-wrap gap-1">{d.accounts!.slice(0, 24).map((x) => <span key={x} className="pill mono text-[11px]" style={d.gotIn?.account === x ? { color: '#ff9b9b', borderColor: '#6b2330' } : undefined}>{x}{d.gotIn?.account === x ? ' · got in' : ''}</span>)}{d.accounts!.length > 24 && <span className="text-mute self-center">and {d.accounts!.length - 24} more</span>}</div>
          </Fact>
        )}
        {a.kind === 'signin' && a.by === 'account' && (d.clients?.length ?? 0) > 0 && <Fact label="From"><span className="mono text-ink2">{d.clients!.slice(0, 20).join(', ')}{d.clients!.length > 20 ? ` and ${d.clients!.length - 20} more` : ''}</span></Fact>}
        {a.kind === 'scan' && paths.length > 0 && (
          <Fact label={`Asked for (${paths.length})`}>
            <div className="flex flex-wrap gap-x-4 gap-y-1">{paths.slice(0, 30).map(([p, x]) => <span key={p} className="inline-flex items-center gap-1.5"><StatusBadge status={x.status} /><span className="mono text-[12px]">{p}</span>{x.n > 1 && <span className="text-mute">×{x.n}</span>}</span>)}</div>
          </Fact>
        )}

        <div>
          <div className="text-mute mb-1">Requests{a.count > a.events.length ? ` (the latest ${a.events.length} kept, of ${num(a.count)})` : ''}</div>
          <DataTable rows={a.events} paged={a.events.length > 10} noun="requests" rowKey={(e) => String(e.id)} onRow={(e) => e.traceId && nav(link(`/traces/${e.traceId}`))} cols={[
            { key: 't', label: 'Time', render: (e) => <HoverTip tip={exact(e.ts)}>{time(e.ts, true)}</HoverTip> },
            { key: 'p', label: 'Request', render: (e) => <span className="mono text-[12px] truncate inline-block max-w-[320px] align-bottom">{e.method} {e.path}</span> },
            { key: 's', label: 'Status', render: (e) => <StatusBadge status={e.status} /> },
            ...(a.kind === 'signin' ? [{ key: 'a', label: 'Account', render: (e: Ev) => <span className="mono text-[11.5px] text-ink2">{e.account ?? '—'}</span> }]
              : [{ key: 'w', label: a.kind === 'scan' ? 'Looked for' : 'Looks like', render: (e: Ev) => <span className="text-ink2">{e.what ?? '—'}</span> }]),
            ...(a.kind === 'injection' ? [{ key: 'x', label: 'Value', render: (e: Ev) => <span className="mono text-[11.5px] text-ink2 truncate inline-block max-w-[420px] align-bottom">{e.sample || '—'}</span> }] : []),
            ...(a.by !== 'address' ? [{ key: 'c', label: 'Address', render: (e: Ev) => <span className="mono text-[11.5px] text-ink2">{e.client ?? '—'}</span> }] : []),
          ]} />
        </div>
      </div>
    </Card>
  );
}
