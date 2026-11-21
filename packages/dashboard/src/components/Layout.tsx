import { AskPanel } from './AskPanel';
import { ProjectSwitcher } from './ProjectSwitcher';
import { RangePicker } from './RangePicker';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { LayoutDashboard, Activity, Workflow, GitBranch, Network, Bug, ScrollText, Boxes, Database, Users, Cpu, Gauge, Rocket, Bell, ClipboardList, Settings, Plug, RefreshCw, Search, Target, Radio, Sparkles, ShieldAlert, HeartPulse, LineChart, Smile, SlidersHorizontal, ArrowRight } from 'lucide-react';
import { RANGES, useWin, useLinkQS } from '../lib/ctx';
import { useMode, type Mode } from '../lib/mode';
import { Spinner } from './ui';
import { EnvPicker, useAppsInEnv } from './EnvPicker';
import { useEffect, useState } from 'react';

const NAV = [
  { items: [{ to: '/', label: 'Overview', Icon: LayoutDashboard, end: true }] },
  { title: 'Activity', items: [
    { to: '/requests', label: 'Requests', Icon: Activity },
    { to: '/jobs', label: 'Jobs', Icon: Workflow },
    { to: '/traces', label: 'Traces', Icon: GitBranch },
    { to: '/map', label: 'Service map', Icon: Network },
  ] },
  { title: 'Diagnose', items: [
    { to: '/errors', label: 'Errors', Icon: Bug },
    { to: '/secrets', label: 'Secrets in logs', Icon: ShieldAlert, badge: 'secrets' },
    { to: '/logs', label: 'Logs', Icon: ScrollText },
    { to: '/services', label: 'Services', Icon: Boxes },
    { to: '/queries', label: 'Queries', Icon: Database },
    { to: '/users', label: 'Users', Icon: Users },
  ] },
  { title: 'Runtime', items: [
    { to: '/profiler', label: 'Profiler', Icon: Cpu },
    { to: '/metrics', label: 'Custom metrics', Icon: Gauge },
    { to: '/releases', label: 'Releases', Icon: Rocket },
  ] },
  { title: 'Respond', items: [
    { to: '/alerts', label: 'Alerts', Icon: Bell, badge: 'alerts' },
    { to: '/slos', label: 'SLOs', Icon: Target },
    { to: '/status-pages', label: 'Status pages', Icon: Radio },
    { to: '/issues', label: 'Issues', Icon: ClipboardList, badge: 'issues' },
  ] },
];

/** Simple mode: a handful of places, named for what people want to know. */
const SIMPLE_NAV = [
  { to: '/', label: 'Home', hint: 'Is my app healthy?', Icon: HeartPulse, end: true },
  { to: '/alerts', label: 'Alerts', hint: 'What broke, and who gets told', Icon: Bell, badge: 'simpleAlerts' },
  { to: '/releases', label: 'Releases', hint: 'Did my last deploy make things better or worse?', Icon: Rocket },
  { to: '/metrics', label: 'Metrics', hint: 'Traffic, speed, errors, server', Icon: LineChart },
  { to: '/logs', label: 'Logs', hint: 'What your app printed', Icon: ScrollText },
  { to: '/settings', label: 'Settings', hint: 'Connect your app', Icon: Settings },
];

/** Friendlier names for the time ranges Simple mode offers. */
const SIMPLE_RANGES = [{ id: '1h', label: 'Last hour' }, { id: '24h', label: 'Today' }, { id: '7d', label: '7 days' }];

/** The Simple / Advanced switch: the most visible control in the top bar. */
export function ModeToggle({ compact }: { compact?: boolean }) {
  const { mode, setMode } = useMode();
  const opt = (m: Mode, label: string, Icon: typeof Smile, title: string) => (
    <button type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)} title={title}>
      <Icon size={13} />{!compact && label}
    </button>
  );
  return (
    <div className="mode-toggle" role="radiogroup" aria-label="Dashboard mode">
      {opt('simple', 'Simple', Smile, 'Simple mode: is my app healthy, what broke, what changed, what to do')}
      {opt('advanced', 'Advanced', SlidersHorizontal, 'Advanced mode: every request, trace, query and runtime detail')}
    </div>
  );
}

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs><filter id="glow"><feGaussianBlur stdDeviation="1.2" result="b" /><feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge></filter></defs>
      <rect width="32" height="32" rx="8" fill="#17171f" />
      <path d="M4 18h6l3-9 5 15 3-6h7" fill="none" stroke="#ff3d7f" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" filter="url(#glow)" />
    </svg>
  );
}

export function Layout() {
  const { mode } = useMode();
  if (!mode) return <div className="h-full flex items-center justify-center"><Spinner /></div>;
  return mode === 'simple' ? <SimpleLayout /> : <AdvancedLayout />;
}

/** The Ask Obzeri panel's open state, its shortcut, and "ask this" requests from anywhere in the app. */
function useAsk() {
  const [askOpen, setAskOpen] = useState(() => { try { return sessionStorage.getItem('obz.ask.open') === '1'; } catch { return false; } });
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => { try { sessionStorage.setItem('obz.ask.open', askOpen ? '1' : '0'); } catch { /* blocked */ } }, [askOpen]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); setAskOpen((o) => !o); }
      else if (e.key === 'Escape') setAskOpen(false);
    };
    const onAsk = (e: Event) => { const q = (e as CustomEvent<{ question?: string }>).detail?.question; setAskOpen(true); if (q) setPending(q); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('obz:ask', onAsk);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('obz:ask', onAsk); };
  }, []);
  return { askOpen, setAskOpen, pending, clearPending: () => setPending(null) };
}

function SimpleLayout() {
  const win = useWin();
  const apps = useAppsInEnv();
  const link = useLinkQS();
  const { setMode } = useMode();
  const { askOpen, setAskOpen, pending, clearPending } = useAsk();
  const badge = (win.meta?.unreadAlerts || 0) + (win.meta?.openSecrets || 0);
  return (
    <div className="flex h-full simple">
      <aside className="w-[220px] shrink-0 border-r border-line flex flex-col bg-[#0e0e14]">
        <div className="h-[56px] flex items-center gap-2.5 px-4 border-b border-line">
          <Logo size={24} />
          <div className="font-semibold tracking-tight text-[15px]">Obzerver</div>
        </div>
        <ProjectSwitcher />
        <nav className="flex-1 overflow-y-auto px-2.5 py-3 flex flex-col gap-1">
          {SIMPLE_NAV.map((it) => (
            <NavLink key={it.to} to={link(it.to)} end={it.end} title={it.hint}
              className={({ isActive }) => `flex items-center gap-3 h-[40px] px-3 rounded-lg text-[14px] ${isActive ? 'bg-[#1f1f2a] text-ink font-medium' : 'text-ink2 hover:bg-[#16161e] hover:text-ink'}`}>
              {({ isActive }) => (<>
                <it.Icon size={17} style={{ color: isActive ? '#ff3d7f' : undefined }} />
                <span className="flex-1">{it.label}</span>
                {it.badge && badge > 0 && <span className="text-[10.5px] font-semibold px-1.5 rounded-full bg-[#d03b3b] text-white">{badge}</span>}
              </>)}
            </NavLink>
          ))}
          <button className="mt-2 flex items-center gap-3 h-[40px] px-3 rounded-lg text-[14px] text-ink2 hover:text-ink ask-nav" onClick={() => setAskOpen(true)}>
            <Sparkles size={17} className="text-brand" /><span className="flex-1 text-left">Ask Obzeri</span><span className="kbd">⌘I</span>
          </button>
        </nav>
        <div className="p-3 border-t border-line">
          <button className="w-full text-left rounded-lg border border-line hover:border-line2 bg-[#121219] px-3 py-2.5 group" onClick={() => setMode('advanced')}>
            <div className="text-[12.5px] font-medium flex items-center gap-1.5">Need every detail? <ArrowRight size={13} className="text-mute group-hover:text-ink transition-transform group-hover:translate-x-0.5" /></div>
            <div className="text-[11.5px] text-mute mt-0.5 leading-snug">Advanced mode has traces, queries, the profiler, releases and more.</div>
          </button>
        </div>
      </aside>
      <div className="flex-1 min-w-0 flex flex-col transition-[margin] duration-150" style={{ marginRight: askOpen ? 480 : 0 }}>
        <header className="h-[56px] shrink-0 border-b border-line flex items-center gap-3 px-5 bg-[#0e0e14]">
          <ModeToggle />
          <div className="flex-1" />
          <EnvPicker tall />
          {(apps.length > 1 || win.service) && (
            <select className="select h-8" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="App">
              <option value="">All apps</option>
              {apps.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
            </select>
          )}
          {askOpen ? (
            <select className="select h-8" value={SIMPLE_RANGES.some((r) => r.id === win.range) ? win.range : ''} onChange={(e) => e.target.value && win.setRange(e.target.value)} aria-label="Time range">
              {!SIMPLE_RANGES.some((r) => r.id === win.range) && <option value="">{win.range === 'custom' ? 'Custom' : win.range}</option>}
              {SIMPLE_RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
          ) : (
            <div className="seg seg-lg">
              {SIMPLE_RANGES.map((r) => <button key={r.id} className={win.range === r.id ? 'on' : ''} onClick={() => win.setRange(r.id)}>{r.label}</button>)}
            </div>
          )}
          <button className={`btn ask-btn h-8 ${askOpen ? 'on px-2' : ''}`} onClick={() => setAskOpen((o) => !o)} title="Ask Obzeri (⌘I / Ctrl+I)" aria-label="Ask Obzeri" aria-pressed={askOpen}>
            <Sparkles size={14} className="text-brand" />{!askOpen && 'Ask Obzeri'}
          </button>
          <button className="btn btn-ghost h-8 px-2" onClick={win.refresh} title="Refresh"><RefreshCw size={14} /></button>
        </header>
        <main className="flex-1 overflow-y-auto">
          <div className="max-w-[1240px] mx-auto px-6 py-6"><Outlet /></div>
        </main>
        <AskPanel open={askOpen} onClose={() => setAskOpen(false)} pending={pending} onPending={clearPending} simple />
      </div>
    </div>
  );
}

function AdvancedLayout() {
  const win = useWin();
  const apps = useAppsInEnv();
  const link = useLinkQS();
  const nav = useNavigate();
  const [traceQ, setTraceQ] = useState('');
  const { askOpen, setAskOpen, pending, clearPending } = useAsk();
  const badges: Record<string, number> = { alerts: win.meta?.unreadAlerts || 0, issues: win.meta?.openIssues || 0, secrets: win.meta?.openSecrets || 0 };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); document.getElementById('global-search')?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="flex h-full">
      <aside className="w-[214px] shrink-0 border-r border-line flex flex-col bg-[#0e0e14]">
        <div className="h-[52px] flex items-center gap-2.5 px-4 border-b border-line">
          <Logo />
          <div className="leading-tight">
            <div className="font-semibold tracking-tight text-[14px]">Obzerver</div>
            <div className="text-[10.5px] text-mute">Express · Fastify{win.meta?.version ? ` · v${win.meta.version}` : ''}</div>
          </div>
        </div>
        <ProjectSwitcher />
        <nav className="flex-1 overflow-y-auto px-2 py-3 flex flex-col gap-4">
          {NAV.map((g, i) => (
            <div key={i}>
              {g.title && <div className="px-2 pb-1 text-[10.5px] uppercase tracking-wider text-mute font-medium">{g.title}</div>}
              {g.items.map((it: any) => (
                <NavLink key={it.to} to={link(it.to)} end={it.end}
                  className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e] hover:text-ink'}`}>
                  {({ isActive }) => (<>
                    <it.Icon size={15} style={{ color: isActive ? '#ff3d7f' : undefined }} />
                    <span className="flex-1">{it.label}</span>
                    {it.badge && badges[it.badge] > 0 && <span className="text-[10px] font-semibold px-1.5 rounded-full" style={{ background: it.badge === 'alerts' || it.badge === 'secrets' ? '#d03b3b' : '#2a2a36', color: '#fff' }}>{badges[it.badge]}</span>}
                  </>)}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="px-2 py-2 border-t border-line flex flex-col gap-0.5">
          <NavLink to={link('/integrations')} className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e]'}`}>
            <Plug size={15} /> Integrations
          </NavLink>
          <NavLink to={link('/settings')} className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e]'}`}>
            <Settings size={15} /> Setup & settings
          </NavLink>
        </div>
      </aside>
      <div className="flex-1 min-w-0 flex flex-col transition-[margin] duration-150" style={{ marginRight: askOpen ? 480 : 0 }}>
        {/* Two rows: search and actions on top, then what the page shows (environment, app, time). */}
        <header className="shrink-0 border-b border-line bg-[#0e0e14]">
          <div className="h-[52px] flex items-center gap-3 px-5">
            <ModeToggle />
            <form className="relative flex-1 min-w-[200px] max-w-[560px]" onSubmit={(e) => { e.preventDefault(); const q = traceQ.trim(); if (!q) return; nav(link(/^[0-9a-f]{32}$/i.test(q) ? `/traces/${q.toLowerCase()}` : `/traces?q=${encodeURIComponent(q)}`)); setTraceQ(''); }}>
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
              <input id="global-search" className="input pl-8 pr-7 w-full" placeholder="Trace id, path, user, error…" value={traceQ} onChange={(e) => setTraceQ(e.target.value)} />
              <span className="kbd absolute right-2 top-1/2 -translate-y-1/2">/</span>
            </form>
            <div className="flex-1" />
            {/* With the panel open the bar is narrower: the button keeps only its icon (the panel says what it is). */}
            <button className={`btn ask-btn ${askOpen ? 'on px-2' : ''}`} onClick={() => setAskOpen((o) => !o)} title="Ask Obzeri (⌘I / Ctrl+I)" aria-label="Ask Obzeri" aria-pressed={askOpen}>
              <Sparkles size={13} className="text-brand" />{!askOpen && 'Ask Obzeri'}
            </button>
            <button className="btn" onClick={() => win.setLive(!win.live)} title="Auto-refresh every 30s">
              <span className={`w-1.5 h-1.5 rounded-full ${win.live && win.range !== 'custom' ? 'live-dot' : ''}`} style={{ background: win.live && win.range !== 'custom' ? '#0ca30c' : '#55556a' }} />
              {win.live && win.range !== 'custom' ? 'Live' : 'Paused'}
            </button>
            <button className="btn px-2" onClick={win.refresh} title="Refresh"><RefreshCw size={13} /></button>
          </div>
          <div className="h-[42px] flex items-center gap-2.5 px-5 border-t border-[#1b1b24] bg-[#0c0c11]">
            <span className="text-[11px] uppercase tracking-wider text-mute font-semibold mr-1">Showing</span>
            <EnvPicker />
            <select className="select" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="Application">
              <option value="">All applications</option>
              {apps.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
            </select>
            <div className="flex-1" />
            {askOpen ? (
              // Narrow bar while the assistant is open: the same ranges as a compact list.
              <select className="select w-[74px]" value={win.range === 'custom' ? '' : win.range} onChange={(e) => e.target.value && win.setRange(e.target.value)} aria-label="Time range">
                {win.range === 'custom' && <option value="">custom</option>}
                {RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            ) : (
              <div className="seg">
                {RANGES.map((r) => <button key={r.id} className={win.range === r.id ? 'on' : ''} onClick={() => win.setRange(r.id)}>{r.label}</button>)}
              </div>
            )}
            <RangePicker />
          </div>
        </header>
        <main className="flex-1 overflow-y-auto">
          <div className="max-w-[1500px] mx-auto px-5 py-5"><Outlet /></div>
        </main>
        <AskPanel open={askOpen} onClose={() => setAskOpen(false)} pending={pending} onPending={clearPending} />
      </div>
    </div>
  );
}
