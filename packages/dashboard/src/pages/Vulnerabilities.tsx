// 0.33.2: the Vulnerabilities tab of Security: packages the apps run with, right now, that have a known vulnerability.
// One row is one package to upgrade. The check calls OSV.dev, so it is asked for here before it is made.
import { useState, useLayoutEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Ban, ChevronDown, ChevronRight, Copy, ExternalLink, PackageSearch, RefreshCw, RotateCcw, Settings2, ShieldAlert, ShieldCheck, TicketPlus, X } from 'lucide-react';
import { api, useApi } from '../lib/api';
import { ChangedBy } from '../components/Activity';
import { FixWithAi } from '../components/FixWithAi';
import { Can } from '../lib/auth';
import { useWin, useLinkQS } from '../lib/ctx';
import { num } from '../lib/format';
import { Ago, Card, CopyButton, Empty, ErrorBox, Field, HoverTip, Modal, Seg, Spinner, StateTag } from '../components/ui';

type Severity = 'critical' | 'high' | 'moderate' | 'low' | 'unknown';
interface Finding { id: string; cve: string | null; severity: Severity; cwe?: string[]; cvss?: number; exploit?: 'attacked' | 'poc'; summary: string; url: string; published: number | null; fixed: string | null; fixedIn: string[]; versions: string[]; status: 'open' | 'ignored'; firstSeen: number | null }
interface Pkg {
  id: string; name: string; kind: 'npm' | 'node' | 'pypi' | 'maven' | 'nuget' | 'go'; severity: Severity; status: 'open' | 'ignored'; versions: string[]; targets: Array<{ version: string; upgrade: string | null }>; major: boolean; malicious: boolean; unfixed: number;
  findings: Finding[]; apps: Array<{ service: string; env: string | null; instances: number; via: string[]; from: 'loaded' | 'installed'; version: string; path: string[] }>; firstSeen: number | null; issueId: number | null; advice: string; command: string | null; fixPrompt: string | null;
}
interface Blind { service: string; why: 'old-sdk' | 'otel' | 'imports' | 'not-yet' | 'no-sbom'; version?: string }
interface Upload { service: string; version: string | null; code: string; prompt: string }
interface View {
  check: { on: boolean; demo: boolean; mode: 'ask' | 'on' | 'off'; exclude: string[]; ok: number | null; error: string | null; packages: number; checking: boolean; host: string };
  packages: Pkg[]; open: number; apps: number; loaded: number; installed: number; blind: Blind[]; upload: Upload | null;
}

const LEVELS: Severity[] = ['critical', 'high', 'moderate', 'low', 'unknown'];
const LOOK: Record<Severity, { letter: string; label: string; color: string }> = {
  critical: { letter: 'C', label: 'Critical', color: '#ff5c6c' }, high: { letter: 'H', label: 'High', color: '#ec835a' }, moderate: { letter: 'M', label: 'Moderate', color: '#e5b03c' },
  low: { letter: 'L', label: 'Low', color: '#8f93b8' }, unknown: { letter: '?', label: 'Not rated', color: '#82829a' },
};
const tint = (c: string, on = true) => (on ? { color: c, background: `color-mix(in srgb, ${c} 15%, transparent)`, borderColor: `color-mix(in srgb, ${c} 45%, transparent)` } : { color: 'var(--color-mute)', background: 'transparent', borderColor: 'var(--color-line)' });

/** The severity as a letter; its name for screen readers and on hover, so it is never color alone. */
function Letter({ s, size = 20 }: { s: Severity; size?: number }) {
  const l = LOOK[s];
  return <span role="img" aria-label={l.label} title={l.label} className="inline-flex items-center justify-center shrink-0 rounded-[5px] border font-bold leading-none" style={{ width: size, height: size, fontSize: Math.round(size * 0.55), ...tint(l.color) }}>{l.letter}</span>;
}
const tally = (fs: Array<{ severity: Severity }>) => LEVELS.map((s) => [s, fs.filter((f) => f.severity === s).length] as const);


const title = (p: Pkg) => (p.kind === 'node' ? 'Node.js' : p.name);
/** npm is what most rows are: only the others say their language. */
const LANGUAGE: Partial<Record<Pkg['kind'], string>> = { pypi: 'Python', maven: 'Java', nuget: '.NET', go: 'Go' };
const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

/** Asked once, before anything is sent: what is checked, what leaves the server, and one button. */
export function TurnOnCheck({ view, onDone, onDismiss }: { view: Pick<View, 'check' | 'loaded' | 'apps'>; onDone: () => void; onDismiss?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const on = async () => {
    setBusy(true); setError(null);
    try { await api('/api/vulnerabilities/settings', { method: 'PUT', json: { on: true } }); onDone(); } catch (e) { setError(e as Error); } finally { setBusy(false); }
  };
  return (
    <Card>
      <div className="flex items-start gap-3.5">
        <PackageSearch size={20} className="shrink-0 mt-0.5 text-brand" />
        <div className="flex-1 min-w-0 flex flex-col gap-2.5 text-[13px] leading-relaxed">
          <div className="text-[14px] font-semibold text-ink">Check the packages your apps run with for known vulnerabilities</div>
          <div className="text-ink2">
            {view.loaded > 0 ? <>Your {view.apps === 1 ? 'app has' : `${view.apps} apps have`} <b className="text-ink">{plural(view.loaded, 'package')}</b> running right now. </> : null}
            This looks at what really runs, not at what a lockfile lists, and says what to upgrade and to which version. The Node.js version is checked too.
          </div>
          <div className="text-ink2">
            To do it, this server will call <span className="mono text-ink">{view.check.host}</span> with package names and versions, and read Node.js's public advisory list on GitHub. Nothing about your apps, users or traffic is sent, and private packages are left out. It is the only thing Obzerver looks up on the internet by itself.
          </div>
          {error && <ErrorBox error={error} />}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Can perm="settings.manage" fallback={<span className="text-mute">An admin of this project can turn it on.</span>}>
              <button className="btn btn-primary" disabled={busy} onClick={on}>{busy ? <RefreshCw size={13} className="animate-spin" /> : <ShieldCheck size={13} />}{busy ? 'Checking…' : 'Turn on'}</button>
            </Can>
            {onDismiss && <button className="btn btn-ghost" onClick={onDismiss}>Not now</button>}
          </div>
        </div>
      </div>
    </Card>
  );
}

const WHY: Record<Blind['why'], string> = {
  'old-sdk': 'needs @obzerver/node 0.33.2 or later',
  otel: 'reports over OpenTelemetry, which doesn\'t say which packages it uses: send its SBOM from CI',
  'no-sbom': 'runs a version whose SBOM wasn\'t sent',
  imports: 'runs a Node.js version older than 22.15, where some packages loaded with import don\'t show',
  'not-yet': 'hasn\'t reported its packages yet (a few seconds after it starts, unless they are turned off in the SDK)',
};

export function Vulnerabilities() {
  const win = useWin();
  const [sp, setSp] = useSearchParams();
  const [status, setStatus] = useState<'open' | 'ignored' | ''>('open');
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set([sp.get('package')].filter((x): x is string => !!x)));
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const [how, setHow] = useState(false);
  const { data, error, reload } = useApi<View>(`/api/vulnerabilities${win.q({})}`, [win.tick]);
  // The address keeps the last one opened, so a link (from an alert, an issue) opens it.
  const toggle = (name: string) => {
    const on = !open.has(name);
    setOpen((o) => { const n = new Set(o); if (on) n.add(name); else n.delete(name); return n; });
    setSp((cur) => { const n = new URLSearchParams(cur); if (on) n.set('package', name); else if (n.get('package') === name) n.delete('package'); return n; }, { replace: true });
  };
  const changed = () => { reload(); win.refresh(); };
  const check = async () => { setBusy(true); try { await api('/api/vulnerabilities/check', { method: 'POST' }); } finally { setBusy(false); changed(); } };
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const c = data.check;
  if (!c.on) {
    return c.mode === 'off'
      ? <Card><Empty title="The check is turned off on this server" icon={<Ban size={20} />}>It is started with <span className="mono">OBZERVER_VULNERABILITIES=off</span>, so it calls nothing on the internet. Remove that to let each project decide.</Empty></Card>
      : <TurnOnCheck view={data} onDone={changed} />;
  }
  const rows = data.packages.filter((p) => !status || p.status === status);
  const fixes = rows.flatMap((p) => p.findings.filter((f) => f.status === 'open'));
  const fixable = fixes.filter((f) => f.fixedIn.length).length;
  const groups = tally(rows).filter(([, n]) => n);
  // Nothing in view can say what it loads (Python, .NET, Go): never a green "none found" for those.
  const otelOnly = !data.apps && data.blind.length > 0 && data.blind.every((b) => b.why === 'otel' || b.why === 'no-sbom');
  // Said on the page, not only in the footer: these can be checked, and it takes one step in CI.
  const unsent = data.blind.filter((b) => b.why === 'otel' || b.why === 'no-sbom');
  return (
    <>
      {c.error && (
        <div className="rounded-xl border px-4 py-3 flex items-start gap-3" style={{ borderColor: '#5b4517', background: 'rgba(250,178,25,.08)' }}>
          <ShieldAlert size={18} className="shrink-0 mt-0.5 text-warn" />
          <div className="text-[13px] leading-relaxed flex-1">
            <b className="text-ink">The latest check didn't go through.</b> <span className="text-ink2">{c.error}. {c.ok ? <>What is below is from <Ago ts={c.ok} />.</> : 'Nothing has been checked yet, so an empty list doesn\'t mean there is nothing.'} It is tried again every 10 minutes. If this server has no way out to the internet, set <span className="mono">OBZERVER_OSV_URL</span> to a mirror, or turn the check off.</span>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-x-4 gap-y-2.5 flex-wrap">
        <h2 className="text-[13px] font-normal text-ink2 leading-6">
          {status === 'open' ? <><b className="text-[20px] font-semibold text-ink tabular-nums mr-1.5">{num(rows.length)}</b>{rows.length === 1 ? 'package' : 'packages'} to upgrade{fixable > 0 && <>, {rows.length === 1 ? 'which fixes' : 'which fix'} {fixable < fixes.length ? `${num(fixable)} of ${plural(fixes.length, 'vulnerability', 'vulnerabilities')}` : plural(fixable, 'vulnerability', 'vulnerabilities')}</>}</>
            : <><b className="text-[20px] font-semibold text-ink tabular-nums mr-1.5">{num(rows.length)}</b>{rows.length === 1 ? 'package' : 'packages'}{status === 'ignored' ? ' ignored' : ', ignored ones included'}</>}
        </h2>
        <div className="flex items-center gap-2 flex-wrap">
          {c.demo && <HoverTip underline="hover" tip="These packages and their advisories come with the demo: nothing was looked up. To check your own apps, turn the check off and on again in its settings."><StateTag kind="neutral">demo data</StateTag></HoverTip>}
          {c.ok && !c.demo && <span className="text-mute text-[12px]">Checked <Ago ts={c.ok} /></span>}
          <Seg value={status} onChange={setStatus} options={[{ id: 'open', label: 'To upgrade' }, { id: 'ignored', label: 'Ignored' }, { id: '', label: 'All' }]} />
          <Can perm="data.triage">{!c.demo && <button className="btn h-[30px]" disabled={busy || c.checking} onClick={check}><RefreshCw size={12} className={busy || c.checking ? 'animate-spin' : ''} />Check now</button>}</Can>
          <Can perm="settings.manage"><button className="btn btn-ghost h-[30px] px-2" aria-label="Settings of the check" title="Settings of the check" onClick={() => setSettings(true)}><Settings2 size={14} /></button></Can>
        </div>
      </div>

      {unsent.length > 0 && data.upload && !(otelOnly && !rows.length) && (
        <div className="rounded-xl border border-line px-4 py-2.5 flex items-center gap-x-3 gap-y-2 flex-wrap text-[13px]">
          <PackageSearch size={15} className="shrink-0 text-mute" />
          <span className="flex-1 min-w-[220px] text-ink2"><b className="font-semibold text-ink">{unsent.slice(0, 3).map((b) => (b.version ? `${b.service} ${b.version}` : b.service)).join(', ')}{unsent.length > 3 ? ` and ${unsent.length - 3} more` : ''}</b> {unsent.length === 1 ? 'isn\'t' : 'aren\'t'} checked: we don't know which packages {unsent.length === 1 ? 'it uses' : 'they use'}.</span>
          <button className="btn h-7" onClick={() => setHow(true)}>How to check {unsent.length === 1 ? 'it' : 'them'}</button>
        </div>
      )}
      {rows.length ? groups.map(([s], i) => <Section key={`${status}${s}`} labels={i === 0} severity={s} rows={rows.filter((p) => p.severity === s)} open={open} toggle={toggle} onChanged={changed} />)
        : <Card>{(c.ok && data.apps > 0) || status === 'ignored' ? (
              <Empty title={status === 'ignored' ? 'Nothing is ignored' : data.blind.length ? 'No known vulnerabilities in the apps we can check' : 'No known vulnerabilities'} icon={<ShieldCheck size={20} className="text-[#3fb68b]" />}>
                {status === 'ignored' ? 'Vulnerabilities you decide not to act on are kept here.' : <>None of the {plural(data.loaded, 'package')} in {plural(data.apps, 'app')} has one. New ones are published every day: everything is checked again every 6 hours.{data.blind.length > 0 && ` Not${data.blind.every((b) => b.why === 'imports') ? ' fully' : ''} checked: ${data.blind.map((b) => b.service).join(', ')}.`}</>}
              </Empty>
            ) : <Empty title={data.loaded ? 'Not checked yet' : otelOnly ? `We can't check ${data.blind.length === 1 ? data.blind[0].service : 'these apps'} yet` : 'No packages reported yet'} icon={<PackageSearch size={20} />}>{otelOnly ? <>OpenTelemetry doesn't say which packages an app uses. Your build can: it sends {data.blind.length === 1 ? 'its' : 'their'} SBOM, a list of what is inside.<span className="flex justify-center mt-3.5"><button className="btn btn-primary" onClick={() => setHow(true)}>How to check {data.blind.length === 1 ? 'it' : 'them'}</button></span></> : data.loaded ? 'The first check hasn\'t gone through.' : 'Node.js apps report what they load a few seconds after they start (@obzerver/node 0.33.2 or later). For other languages, CI sends an SBOM.'}</Empty>}</Card>}

      <div className="text-mute text-[12px] flex flex-wrap gap-x-2 gap-y-1">
        <span>{plural(data.loaded, 'package')} in {plural(data.apps, 'app')}{data.installed > 0 && <>, <HoverTip tip="From the SBOM of the version that runs: installed, and maybe never loaded. The others were seen being loaded."><span className="text-ink2">{num(data.installed)} from SBOMs</span></HoverTip></>}</span><span aria-hidden>·</span>
        {data.blind.length > 0 && <><HoverTip tip={<span className="flex flex-col gap-1">{data.blind.map((b) => <span key={b.service}><b>{b.service}</b>{b.version ? ` ${b.version}` : ''} {WHY[b.why]}.</span>)}</span>}><span className="text-ink2">{plural(data.blind.length, 'app')} not {data.blind.every((b) => b.why === 'imports') ? 'fully ' : ''}covered</span></HoverTip><span aria-hidden>·</span></>}
        <HoverTip tip="A row goes away by itself when no running instance loads the old version. Whether your code reaches the vulnerable part isn't known: read the advisory. Packages bundled into your build, as Next.js and esbuild do, don't show."><span className="text-ink2">How to read this</span></HoverTip>
      </div>
      {how && data.upload && <SendSbom u={data.upload} onClose={() => setHow(false)} />}
      {settings && <CheckSettings check={c} onClose={() => setSettings(false)} onChanged={changed} />}
    </>
  );
}

function Apps({ p }: { p: Pkg }) {
  const names = [...new Set(p.apps.map((a) => a.service))];
  return <span>{names.slice(0, 2).join(', ')}{names.length > 2 && <HoverTip tip={names.slice(2).join(', ')}><span className="text-ink2"> +{names.length - 2}</span></HoverTip>}</span>;
}

const PAGE = 25;
const COLS = 'grid-cols-[14px_minmax(0,1fr)_auto] @3xl:grid-cols-[14px_minmax(130px,170px)_186px_minmax(0,1fr)_170px_64px]';
/** What to do first within a severity: malicious, then a public exploit, then the higher score. */
const urgency = (p: Pkg) => { const f = p.findings.filter((x) => x.status === 'open'); return (p.malicious ? 1000 : 0) + (f.some((x) => x.exploit === 'attacked') ? 200 : f.some((x) => x.exploit) ? 100 : 0) + Math.max(0, ...f.map((x) => x.cvss ?? 0)); };

/** One severity: its packages, a line each, opening in place. */
function Section({ severity, labels, rows, open, toggle, onChanged }: { severity: Severity; labels: boolean; rows: Pkg[]; open: ReadonlySet<string>; toggle: (name: string) => void; onChanged: () => void }) {
  const [n, setN] = useState(PAGE);
  const sorted = [...rows].sort((a, b) => Number(a.status === 'ignored') - Number(b.status === 'ignored') || urgency(b) - urgency(a));
  // One opened by a link is shown even past the first page.
  const count = Math.max(n, sorted.reduce((m, p, i) => (open.has(p.id) ? Math.max(m, i + 1) : m), 0));
  return (
    <section className="@container flex flex-col gap-2" aria-label={LOOK[severity].label}>
      <div className={`grid items-baseline gap-x-3.5 px-4 ${COLS}`}>
        <h3 className="col-span-2 @3xl:col-span-4 -ml-3.5 flex items-center gap-2 text-[13px] font-semibold leading-5"><span className="w-2 h-2 rounded-full" style={{ background: LOOK[severity].color }} />{LOOK[severity].label}<span className="text-mute font-normal tabular-nums">{rows.length}</span></h3>
        {/* Said once, over the first group: the columns are the same in every one. */}
        {labels && <><span className="hidden @3xl:block text-right text-[11.5px] text-mute">Runs in</span><span className="hidden @3xl:block text-right text-[11.5px] text-mute">Found</span></>}
      </div>
      <div className="card overflow-hidden">
        {sorted.slice(0, count).map((p) => <Row key={p.id} p={p} open={open.has(p.id)} onToggle={() => toggle(p.id)} onChanged={onChanged} />)}
        {rows.length > count && <button className="w-full h-10 text-[12.5px] text-ink2 hover:text-ink hover:bg-[#1a1a23] cursor-pointer" onClick={() => setN(count + PAGE)}>Show {Math.min(PAGE, rows.length - count)} more</button>}
      </div>
    </section>
  );
}

/** How many of each severity, only those there are: a row of zeros says nothing. */
function Counts({ findings }: { findings: Finding[] }) {
  return (
    <span className="flex gap-1">
      {tally(findings).filter(([, n]) => n).map(([s, n]) => (
        <span key={s} title={`${n} ${LOOK[s].label.toLowerCase()}`} className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded-[4px] border text-[11px] leading-none tabular-nums" style={tint(LOOK[s].color)}><b>{n}</b>{LOOK[s].letter}</span>
      ))}
    </span>
  );
}

/** From what to what, a line for each version running. */
function Jump({ p }: { p: Pkg }) {
  return (
    <span className="flex flex-col">
      {p.targets.map((t) => (
        <span key={t.version} className="flex flex-wrap items-baseline leading-5 *:whitespace-nowrap">
          <span><span className="mono text-ink2">{t.version}</span><span className="text-mute mx-1.5">→</span></span>
          {p.malicious ? <span style={{ color: LOOK.critical.color }}>remove</span> : t.upgrade ? <span className="mono font-medium" style={{ color: '#5fc9a3' }}>{t.upgrade}</span> : <span className="text-mute">no fix yet</span>}
          {t.upgrade && !p.malicious && t.upgrade.split('.')[0] !== t.version.split('.')[0] && <span className="text-mute text-[11.5px] ml-1.5" title="A new major version: it may need changes in your code">major</span>}
        </span>
      ))}
    </span>
  );
}

/** What it is about, in two lines at most. "exploit" comes right after the text, or ends the second line when the text is cut. */
function About({ text, exploit }: { text?: string; exploit: string | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !exploit) return;
    // Measured with the label after the text: when that doesn't fit in two lines, the label floats at the end of the second.
    const fit = () => { el.removeAttribute('data-cut'); if (el.scrollHeight > el.clientHeight + 1) el.setAttribute('data-cut', ''); };
    fit();
    const seen = new ResizeObserver(fit);
    seen.observe(el);
    return () => seen.disconnect();
  }, [text, exploit]);
  const label = exploit && <span className="whitespace-nowrap text-[11.5px] leading-none" style={{ color: exploit === 'exploit' ? LOOK.moderate.color : LOOK.critical.color }} title={exploit === 'exploit' ? 'Code that uses this vulnerability is public' : 'Attacks that use this vulnerability were reported'}>{exploit}</span>;
  return (
    <span ref={ref} className="group/about line-clamp-2 break-words text-ink2 text-[12.5px] leading-5">
      {label && <><span className="hidden group-data-cut/about:block float-right h-5 w-0" /><span className="hidden group-data-cut/about:block float-right clear-right ml-2 h-5">{label}</span></>}
      {text}
      {label && <span className="ml-2 group-data-cut/about:hidden">{label}</span>}
    </span>
  );
}

function Row({ p, open, onToggle, onChanged }: { p: Pkg; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const id = `pkg-${p.id.replace(/[^\w-]/g, '_')}`;
  const list = p.findings.filter((f) => f.status === p.status);
  const exploit = list.some((f) => f.exploit === 'attacked') ? 'used in attacks' : list.some((f) => f.exploit) ? 'exploit' : null;
  // Everything on the row sits on the first line's baseline, whatever its font and size.
  return (
    <div className={`border-b border-line last:border-b-0 ${open ? 'bg-[#15151c]' : ''} ${p.status === 'ignored' ? 'opacity-60' : ''}`}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle}
        className={`w-full text-left grid items-baseline ${COLS} gap-x-3.5 gap-y-1 px-4 py-3 cursor-pointer hover:bg-[#1a1a23] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand text-[13px] leading-5`}>
        <ChevronRight size={14} className={`text-mute self-start mt-[3px] transition-transform ${open ? 'rotate-90' : ''}`} />
        <span className="min-w-0"><span className="block font-semibold truncate" title={title(p)}>{title(p)}</span><span className="flex items-center gap-2 mt-1"><Counts findings={list} />{LANGUAGE[p.kind] && <span className="text-[11px] leading-[18px] text-mute whitespace-nowrap">{LANGUAGE[p.kind]}</span>}</span></span>
        <span className="@3xl:hidden text-[12px] text-mute whitespace-nowrap"><Ago ts={p.firstSeen} /></span>
        <span className="col-start-2 col-span-2 @3xl:col-start-auto @3xl:col-span-1"><Jump p={p} /></span>
        <span className="col-start-2 col-span-2 @3xl:col-start-auto @3xl:col-span-1 min-w-0"><About text={list[0]?.summary} exploit={exploit} /></span>
        <span className="hidden @3xl:block text-right text-[12.5px] text-ink2 truncate"><Apps p={p} /></span>
        <span className="hidden @3xl:block text-right text-[12.5px] text-mute whitespace-nowrap"><Ago ts={p.firstSeen} /></span>
      </button>
      {open && <div id={id} className="pl-[44px] pr-4 pb-3 pt-1"><Detail p={p} onChanged={onChanged} /></div>}
    </div>
  );
}

const Head = ({ children }: { children: string }) => <div className="text-[11px] uppercase tracking-[.04em] text-mute mb-1.5">{children}</div>;

function Detail({ p, onChanged }: { p: Pkg; onChanged: () => void }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const set = async (status: 'open' | 'ignored', advisories?: string[]) => { await api('/api/vulnerabilities/status', { method: 'POST', json: { name: p.id, status, ...(advisories ? { advisories } : {}) } }); onChanged(); };
  const issue = async () => { setBusy(true); try { const r = await api<{ id: number }>('/api/vulnerabilities/issue', { method: 'POST', json: { name: p.id } }); onChanged(); nav(link(`/issues/${r.id}`)); } finally { setBusy(false); } };
  const openOnes = p.findings.filter((f) => f.status === 'open').length;
  const list = all ? p.findings : p.findings.slice(0, 5);
  return (
    <div className="flex flex-col gap-4 text-[12.5px]">
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex-1 min-w-[240px] text-ink text-[13px] leading-relaxed">{p.advice}</div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {p.fixPrompt && <FixWithAi prompt={p.fixPrompt} small />}
            {p.issueId ? <button className="btn h-7" onClick={() => nav(link(`/issues/${p.issueId}`))}><ExternalLink size={12} />Issue #{p.issueId}</button>
              : <Can perm="data.triage"><button className="btn h-7" disabled={busy} onClick={issue}><TicketPlus size={13} />Open an issue</button></Can>}
            <Can perm="data.triage">
              {p.status === 'open'
                ? <button className="btn btn-ghost h-7" title="They don't touch you. The next vulnerability in this package shows up again." onClick={() => set('ignored')}><Ban size={13} />Ignore{openOnes > 1 ? ` all ${openOnes}` : ''}</button>
                : <button className="btn btn-ghost h-7" onClick={() => set('open')}><RotateCcw size={13} />Reopen</button>}
            </Can>
          </div>
        </div>
        {p.command && <div className="flex items-center gap-2"><div className="code flex-1 min-w-0 !py-1.5">{p.command}</div><CopyButton text={p.command} className="btn h-7" icon={<Copy size={12} />} /></div>}
        <ChangedBy key={p.status} target={`vulnerability:${p.id}`} />
      </div>

      <div>
        <Head>{p.kind === 'node' || p.apps.every((a) => a.path.length < 2 && !a.via.length) ? 'Running in' : 'Introduced through'}</Head>
        <div className="flex flex-col gap-1.5">
          {p.apps.slice(0, 10).map((a) => (
            <div key={`${a.service}${a.env}${a.version}`} className="flex items-baseline gap-x-1.5 gap-y-1 flex-wrap leading-5">
              <span className="font-medium">{a.service}</span>
              {(a.path.length ? a.path : [a.version]).map((x, i, xs) => <span key={x} className="inline-flex items-baseline gap-1.5"><ChevronRight size={12} className="text-mute self-center" /><span className="mono" style={{ color: i === xs.length - 1 ? LOOK[p.severity].color : 'var(--color-ink2)' }}>{x}</span></span>)}
              <span className="text-mute ml-1">{[a.env, plural(a.instances, 'instance')].filter(Boolean).join(' · ')}{a.from === 'installed' && <> · <HoverTip tip="From the SBOM of the version that runs. It is installed there; whether the app loads it isn't known."><span>installed</span></HoverTip></>}</span>
            </div>
          ))}
          {p.apps.length > 10 && <span className="text-mute">and {p.apps.length - 10} more</span>}
        </div>
      </div>

      <div>
        <Head>{plural(p.findings.length, 'vulnerability', 'vulnerabilities')}</Head>
        <div className="flex flex-col">
          {list.map((f) => <Vulnerability key={f.id} f={f} only={p.findings.length === 1} onSet={(status) => set(status, [f.id])} />)}
          {p.findings.length > list.length && <button className="btn btn-ghost h-8 self-start mt-1" onClick={() => setAll(true)}>Show all {p.findings.length}</button>}
        </div>
      </div>
    </div>
  );
}

function Vulnerability({ f, only, onSet }: { f: Finding; only: boolean; onSet: (s: 'open' | 'ignored') => void }) {
  const dot = <span className="text-line2">|</span>;
  const facts = [
    <a key="id" className="link inline-flex items-center gap-1" href={f.url} target="_blank" rel="noreferrer">{f.cve ?? (f.id.startsWith('node-eol') ? 'Release schedule' : f.id)}<ExternalLink size={10} /></a>,
    ...(f.cwe ?? []).slice(0, 2).map((c) => <a key={c} className="hover:text-ink hover:underline" href={`https://cwe.mitre.org/data/definitions/${c.slice(4)}.html`} target="_blank" rel="noreferrer">{c}</a>),
    ...(f.cvss != null ? [<span key="cvss">CVSS <b style={{ color: LOOK[f.severity].color }}>{f.cvss.toFixed(1)}</b></span>] : []),
    ...(f.exploit ? [<span key="x" style={{ color: f.exploit === 'attacked' ? LOOK.critical.color : LOOK.moderate.color }}>{f.exploit === 'attacked' ? 'Used in attacks' : 'Exploit published'}</span>] : []),
    ...(f.published ? [<span key="p">{new Date(f.published).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}</span>] : []),
  ];
  return (
    <div className={`border-t border-line py-2.5 flex items-start gap-3 ${f.status === 'ignored' ? 'opacity-55' : ''}`}>
      <Letter s={f.severity} />
      <div className="flex-1 min-w-0">
        <div className="text-[13px] leading-5 text-ink">{f.summary}</div>
        <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap text-[11.5px] leading-[18px] text-ink2 mt-0.5">{facts.map((x, i) => <span key={i} className="inline-flex items-center gap-2">{i > 0 && dot}{x}</span>)}</div>
        <div className="@3xl:hidden text-[12px] mt-1"><FixedIn f={f} /></div>
      </div>
      <div className="hidden @3xl:block text-[12px] leading-5 whitespace-nowrap"><FixedIn f={f} /></div>
      {!only && <Can perm="data.triage"><button type="button" className="shrink-0 w-[46px] text-right text-[12px] leading-5 text-ink2 hover:text-ink cursor-pointer" onClick={() => onSet(f.status === 'open' ? 'ignored' : 'open')}>{f.status === 'open' ? 'Ignore' : 'Reopen'}</button></Can>}
    </div>
  );
}
const FixedIn = ({ f }: { f: Finding }) => (f.fixedIn.length ? <span><span className="text-mute">Fixed in </span><span className="mono" style={{ color: '#5fc9a3' }}>{f.fixedIn.join(', ')}</span></span> : <span className="text-mute">No fix yet</span>);

/** One step in CI, for apps whose SDK doesn't say what they use. */
function SendSbom({ u, onClose }: { u: Upload; onClose: () => void }) {
  return (
    <Modal open wide onClose={onClose} title={`Check what ${u.service} is built with`}>
      <div className="flex flex-col gap-3.5 text-[13px] leading-relaxed">
        <p className="text-ink2">Its OpenTelemetry SDK doesn't say which packages it uses, but your build can. An <b className="text-ink">SBOM</b> is a list of everything in an app or its image; <a className="link" href="https://github.com/anchore/syft" target="_blank" rel="noreferrer">Syft</a> writes one for Python, Java, .NET and Go. Add this to CI, and each version is checked while it runs.</p>
        <pre className="code !whitespace-pre-wrap break-words">{u.code}</pre>
        <ul className="text-ink2 list-disc pl-5 flex flex-col gap-1">
          <li><span className="mono text-ink">$VERSION</span> is what the app reports as <span className="mono">service.version</span>{u.version ? <>. Now it reports <span className="mono text-ink">{u.version}</span></> : <>: set <span className="mono">OTEL_RESOURCE_ATTRIBUTES=service.version=…</span> where it starts</>}.</li>
          <li><span className="mono text-ink">$OBZERVER_KEY</span> is an ingest key, the kind your app already uses.</li>
          <li>Trivy, docker buildx and the CycloneDX plugins work too: any CycloneDX or SPDX file, as JSON.</li>
        </ul>
        <div className="flex items-center gap-2 flex-wrap"><FixWithAi prompt={u.prompt} small /><CopyButton text={u.code} className="btn h-7" label="Copy the commands" icon={<Copy size={12} />} /><a className="btn h-7" href="https://github.com/Obzerver-io/obzerver/blob/main/docs/security.md#python-java-net-and-go" target="_blank" rel="noreferrer"><ExternalLink size={12} />Guide</a></div>
      </div>
    </Modal>
  );
}

function CheckSettings({ check, onClose, onChanged }: { check: View['check']; onClose: () => void; onChanged: () => void }) {
  const [names, setNames] = useState(check.exclude.join('\n'));
  const [error, setError] = useState<Error | null>(null);
  const save = async (json: object) => { setError(null); try { await api('/api/vulnerabilities/settings', { method: 'PUT', json }); onChanged(); onClose(); } catch (e) { setError(e as Error); } };
  return (
    <Modal open onClose={onClose} title="The check for known vulnerabilities">
      <div className="flex flex-col gap-4 text-[13px]">
        <Field label="Never send these package names" hint="One per line; @acme/* for a whole scope. Packages marked private, or published to a registry of your own, are already left out by the SDK. An SBOM doesn't always say which ones are: list yours here.">
          <textarea className="input mono w-full min-h-[96px] py-2" value={names} onChange={(e) => setNames(e.target.value)} placeholder={'@acme/*\ninternal-lib'} spellCheck={false} />
        </Field>
        {error && <ErrorBox error={error} />}
        <div className="flex items-center gap-2">
          <button className="btn btn-primary" onClick={() => save({ exclude: names.split('\n') })}>Save</button>
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <span className="flex-1" />
          {check.mode === 'ask' ? <button className="btn" onClick={() => save({ on: false })}><X size={13} />Turn the check off</button>
            : <span className="text-mute text-[12px]">Turned on by OBZERVER_VULNERABILITIES on the server</span>}
        </div>
      </div>
    </Modal>
  );
}

/** The same question once more where a new install starts: the Setup page, when an app reports. "Not now" is for good. */
export function SetupCheckQuestion() {
  const KEY = 'obz:vuln-asked';
  const [gone, setGone] = useState(() => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } });
  const { data } = useApi<View>(gone ? null : '/api/vulnerabilities', []);
  const done = () => { setGone(true); try { localStorage.setItem(KEY, '1'); } catch { /* asked again next time */ } };
  if (gone || !data || data.check.on || data.check.mode !== 'ask' || !data.apps) return null;
  return <TurnOnCheck view={data} onDone={done} onDismiss={done} />;
}
