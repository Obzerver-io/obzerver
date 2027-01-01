import { useTrailSections } from '../lib/trail';
import { AskPanel, type AskRequest } from './AskPanel';
import { ProjectSwitcher } from './ProjectSwitcher';
import { RangePicker } from './RangePicker';
import { NavLink, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { Radar, LayoutDashboard, Activity, Workflow, GitBranch, Network, Bug, ScrollText, Boxes, Database, Users, Cpu, Gauge, Rocket, Bell, ClipboardList, Settings, Plug, RefreshCw, Search, Target, Radio, Sparkles, Shield, HeartPulse, LineChart, Smile, SlidersHorizontal, ArrowRight, Lock, ChartColumn, LogOut, Eye, Menu, X, Bot } from 'lucide-react';
import { RANGES, useWin, useLinkQS } from '../lib/ctx';
import { useMode, type Mode } from '../lib/mode';
import { Spinner } from './ui';
import { EnvPicker, useAppsInEnv } from './EnvPicker';
import { ScopePicker } from './Scope';
import { AppFrameworks, webFrameworkText } from './Frameworks';
import { UsageBanner, pctText } from './Plan';
import { useAuth, signOut, initials, useRole } from '../lib/auth';
import type { PlanFeature } from '../lib/ctx';
import { useEffect, useId, useState } from 'react';
import { Input, Select } from './form';
import { FEATURES, usedBy, available, isPlusFeature, type FeatureId } from '../features';
import { PlusTag } from './PlusTag';



const BASE_NAV: Array<{ title?: string; items: Array<{ to: string; label: string; Icon: any; end?: boolean; badge?: string; uses?: FeatureId }> }> = [
  { items: [{ to: '/', label: 'Overview', Icon: LayoutDashboard, end: true }] },
  { title: 'Activity', items: [
    { to: '/requests', label: 'Requests', Icon: Activity },
    { to: '/jobs', label: 'Jobs', Icon: Workflow },
    { to: '/traces', label: 'Traces', Icon: GitBranch },
    { to: '/map', label: 'Service map', Icon: Network },
  ] },
  { title: 'Diagnose', items: [
    { to: '/anomalies', label: 'Anomalies', Icon: Radar, badge: 'anomalies' },
    { to: '/errors', label: 'Errors', Icon: Bug },
    { to: '/security', label: 'Security', Icon: Shield, badge: 'security' },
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
    { to: '/issues', label: 'Issues', Icon: ClipboardList, badge: 'issues' },
    { to: '/slos', label: 'SLOs', Icon: Target },
    { to: '/status-pages', label: 'Status pages', Icon: Radio },
  ] },
];

/** The sidebar: the base groups with each feature's item placed after the one it names. */
const NAV = BASE_NAV.map((g) => ({
  ...g,
  items: g.items.flatMap((it) => [it, ...FEATURES.filter((f) => f.nav.group === g.title && f.nav.after === it.to).map((f) => ({ to: f.nav.to, label: f.nav.label, Icon: f.nav.Icon, uses: f.id }))]),
}));
/** Pages that need a plan feature: a lock shows in the sidebar when the plan doesn't include it. */
const FEATURE_OF: Record<string, PlanFeature> = { '/logs': 'logs', '/alerts': 'alerts', '/slos': 'slos' };
function useLocked(to: string): boolean {
  const { meta } = useWin();
  const f = FEATURE_OF[to];
  return !!(f && meta?.usage && !meta.usage.features[f]);
}
function NavLock({ to }: { to: string }) {
  return useLocked(to) ? <Lock size={12} className="text-mute" aria-label="Not in your plan" /> : null;
}
/** Badge counts, hidden on pages the plan doesn't include. */
function NavBadge({ to, n, red }: { to: string; n: number; red: boolean }) {
  if (useLocked(to) || !(n > 0)) return null;
  return <span className="text-[10px] font-semibold px-1.5 rounded-full" style={{ background: red ? '#d03b3b' : '#2a2a36', color: '#fff' }}>{n}</span>;
}

/** Simple mode: a handful of places, named for what people want to know. */
/** 0.28.3: phones and tablets (as NestJS Observe): below this width the sidebar is a drawer under a compact header. */
const NARROW = '(max-width: 1023px)';
export function useNarrow(): boolean {
  const [n, setN] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW);
    if (!mq) return;
    const on = () => setN(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return n;
}

/** The drawer's open state: closed on every navigation, on Escape, and when the screen gets wide again. */
function useDrawer(narrow: boolean) {
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => { setOpen(false); }, [loc.pathname, loc.search]);
  useEffect(() => { if (!narrow) setOpen(false); }, [narrow]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    // The page behind doesn't scroll while the drawer is open.
    document.documentElement.classList.add('drawer-open');
    return () => { window.removeEventListener('keydown', onKey); document.documentElement.classList.remove('drawer-open'); };
  }, [open]);
  return { open, setOpen, toggle: () => setOpen((o) => !o) };
}

/** The compact header's menu button (narrow screens only). */
function MenuButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn-ghost h-9 w-9 !px-0 justify-center narrow-only" onClick={onClick} aria-label={open ? 'Close the menu' : 'Open the menu'} aria-expanded={open} aria-controls="sidebar">
      {open ? <X size={18} /> : <Menu size={18} />}
    </button>
  );
}

const SIMPLE_NAV = [
  { to: '/', label: 'Home', hint: 'Is my app healthy?', Icon: HeartPulse, end: true },
  { to: '/alerts', label: 'Alerts', hint: 'What broke, and who gets told', Icon: Bell, badge: 'simpleAlerts' },
  { to: '/security', label: 'Security', hint: 'Is my app safe?', Icon: Shield },
  { to: '/releases', label: 'Releases', hint: 'Did my last deploy make things better or worse?', Icon: Rocket },
  { to: '/metrics', label: 'Metrics', hint: 'Traffic, speed, errors, server', Icon: LineChart },
  { to: '/llm', label: 'AI', hint: 'What your AI calls cost, and whether they work', Icon: Bot, uses: 'llm' as const },
  { to: '/logs', label: 'Logs', hint: 'What your app printed', Icon: ScrollText },
  { to: '/setup', label: 'Connect your app', hint: 'Node.js, Python, .NET, Java, Go, Next.js', Icon: Plug },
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

/** The Z-pulse mark: a heartbeat that draws the Z of obzerver, on the brand gradient. */
export function Logo({ size = 22 }: { size?: number }) {
  const id = `obz-tile-${useId().replace(/:/g, '')}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden className="shrink-0">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse"><stop offset="0" stopColor="#ff3d7f" /><stop offset="1" stopColor="#a855f7" /></linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill={`url(#${id})`} />
      <path d="M7 32 H14 L20 20 H44 L20 44 H44 L50 32 H57" fill="none" stroke="#fff" strokeWidth={size < 24 ? 5.6 : 4.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * "obzerver" with its pink z, drawn from the brand file's outlines (Space Grotesk 600, -0.04em), so it matches
 * docs/brand exactly: same colour, and every letter on one baseline. `size` is the font size it stands for.
 */
const WORD = {
  ob: 'M30.7 1.4L30.7 1.4Q23.3 1.4 17.4-1.7Q11.6-4.7 8.3-10.4Q4.9-16 4.9-23.9L4.9-23.9L4.9-25.5Q4.9-33.4 8.3-39.1Q11.6-44.8 17.4-47.8Q23.3-50.8 30.7-50.8L30.7-50.8Q38.1-50.8 43.9-47.8Q49.7-44.8 53.1-39.1Q56.4-33.4 56.4-25.5L56.4-25.5L56.4-23.9Q56.4-16 53.1-10.4Q49.7-4.7 43.9-1.7Q38.1 1.4 30.7 1.4ZM30.7-8.8L30.7-8.8Q37-8.8 41-12.9Q45-16.9 45-24.2L45-24.2L45-25.2Q45-32.5 41-36.6Q37-40.6 30.7-40.6L30.7-40.6Q24.4-40.6 20.4-36.6Q16.4-32.5 16.4-25.2L16.4-25.2L16.4-24.2Q16.4-16.9 20.4-12.9Q24.4-8.8 30.7-8.8ZM93.8 1.4L93.8 1.4Q86.8 1.4 83.0-1.1Q79.3-3.5 77.6-6.5L77.6-6.5L75.9-6.5L75.9 0L64.6 0L64.6-70L76.1-70L76.1-43.2L77.8-43.2Q78.9-45.2 80.8-46.9Q82.8-48.6 86.0-49.7Q89.1-50.8 93.8-50.8L93.8-50.8Q99.9-50.8 105-47.9Q110.1-44.9 113.2-39.2Q116.3-33.5 116.3-25.5L116.3-25.5L116.3-23.9Q116.3-15.9 113.2-10.2Q110.1-4.5 105.0-1.6Q99.8 1.4 93.8 1.4ZM90.4-8.6L90.4-8.6Q96.6-8.6 100.7-12.7Q104.8-16.7 104.8-24.2L104.8-24.2L104.8-25.2Q104.8-32.8 100.8-36.8Q96.7-40.8 90.4-40.8L90.4-40.8Q84.2-40.8 80.0-36.8Q75.9-32.8 75.9-25.2L75.9-25.2L75.9-24.2Q75.9-16.7 80.0-12.7Q84.2-8.6 90.4-8.6Z',
  z: 'M163 0L121.6 0L121.6-13.8L149.8-38.4L149.8-39.9L122.6-39.9L122.6-49.4L162.2-49.4L162.2-35.6L134-11L134-9.5L163-9.5L163 0Z',
  erver: 'M192.9 1.4L192.9 1.4Q185.5 1.4 179.8-1.8Q174.2-4.9 171.1-10.7Q167.9-16.4 167.9-24.1L167.9-24.1L167.9-25.3Q167.9-33.1 171-38.8Q174.1-44.5 179.7-47.7Q185.3-50.8 192.6-50.8L192.6-50.8Q199.8-50.8 205.2-47.7Q210.6-44.5 213.6-38.8Q216.6-33.1 216.6-25.5L216.6-25.5L216.6-21.4L179.5-21.4Q179.7-15.6 183.6-12.1Q187.5-8.6 193.2-8.6L193.2-8.6Q198.8-8.6 201.5-11.1Q204.2-13.5 205.6-16.6L205.6-16.6L215.1-11.7Q213.7-9 211.1-6.0Q208.4-2.9 204-0.8Q199.6 1.4 192.9 1.4ZM179.6-30.1L179.6-30.1L204.9-30.1Q204.5-35 201.2-37.9Q197.8-40.8 192.5-40.8L192.5-40.8Q187-40.8 183.7-37.9Q180.4-35 179.6-30.1ZM235.9 0L224.4 0L224.4-49.4L235.7-49.4L235.7-43.7L237.4-43.7Q238.5-46.8 241.1-48.2Q243.7-49.6 247.3-49.6L247.3-49.6L253.3-49.6L253.3-39.4L247.1-39.4Q242.1-39.4 239-36.8Q235.9-34.1 235.9-28.6L235.9-28.6L235.9 0ZM288.6 0L270.4 0L254.2-49.4L266.4-49.4L278.6-8.4L280.3-8.4L292.6-49.4L304.8-49.4L288.6 0ZM331.1 1.4L331.1 1.4Q323.7 1.4 318.1-1.8Q312.4-4.9 309.3-10.7Q306.1-16.4 306.1-24.1L306.1-24.1L306.1-25.3Q306.1-33.1 309.2-38.8Q312.3-44.5 317.9-47.7Q323.5-50.8 330.8-50.8L330.8-50.8Q338-50.8 343.4-47.7Q348.8-44.5 351.8-38.8Q354.8-33.1 354.8-25.5L354.8-25.5L354.8-21.4L317.7-21.4Q317.9-15.6 321.8-12.1Q325.7-8.6 331.4-8.6L331.4-8.6Q337-8.6 339.7-11.1Q342.4-13.5 343.8-16.6L343.8-16.6L353.3-11.7Q351.9-9 349.3-6.0Q346.6-2.9 342.2-0.8Q337.8 1.4 331.1 1.4ZM317.8-30.1L317.8-30.1L343.1-30.1Q342.7-35 339.3-37.9Q336-40.8 330.7-40.8L330.7-40.8Q325.2-40.8 321.9-37.9Q318.6-35 317.8-30.1ZM374.1 0L362.6 0L362.6-49.4L373.9-49.4L373.9-43.7L375.6-43.7Q376.7-46.8 379.3-48.2Q381.9-49.6 385.5-49.6L385.5-49.6L391.5-49.6L391.5-39.4L385.3-39.4Q380.3-39.4 377.2-36.8Q374.1-34.1 374.1-28.6L374.1-28.6L374.1 0Z',
};
export function Wordmark({ size = 15 }: { size?: number }) {
  // Snap to the pixel grid: whole-pixel x-height, baseline on a pixel row, whole-pixel box.
  // Otherwise the round tops of "erver" blur a pixel lower than the flat z at sidebar sizes.
  const xh = Math.max(1, Math.round((size * 0.73 * 49.4) / 73));
  const s = xh / 49.4; // px per font unit (x-height = 49.4 units)
  const asc = Math.ceil(71 * s); // px from top of box to baseline
  const desc = Math.ceil(1.5 * s); // room for the o/e overshoot below the baseline
  const h = asc + desc;
  const w = Math.ceil(397 * s);
  // Thin strokes at sidebar size read darker than the banner's big z, so small sizes get a lighter red.
  const z = size < 32 ? '#ff5c93' : '#ff3d7f';
  return (
    <svg height={h} width={w} viewBox={`-1 ${-asc / s} ${w / s} ${h / s}`} role="img" aria-label="Obzerver" className="shrink-0 block">
      <path d={WORD.ob} fill="#f4f4f8" />
      <path d={WORD.z} fill={z} />
      <path d={WORD.erver} fill="#f4f4f8" />
    </svg>
  );
}

/** The section a menu page belongs to, for the first breadcrumb (0.31.0): /llm/spend → "LLM calls". */
function sectionLabel(pathname: string, simple: boolean): string | null {
  if (pathname === '/') return simple ? 'Home' : 'Overview';
  const top = '/' + pathname.split('/')[1];
  const items = simple ? SIMPLE_NAV : NAV.flatMap((g) => g.items);
  const hit = items.find((it) => it.to === top);
  if (hit) return hit.label;
  const w = top.slice(1).replace(/-/g, ' ');
  return w ? w[0].toUpperCase() + w.slice(1) : null;
}

export function Layout() {
  const { mode } = useMode();
  useTrailSections((p) => sectionLabel(p, mode === 'simple'));
  if (!mode) return <div className="h-full flex items-center justify-center"><Spinner /></div>;
  return mode === 'simple' ? <SimpleLayout /> : <AdvancedLayout />;
}

/** The Ask Obzeri panel's open state, its shortcut, and "ask this" requests from anywhere in the app. */
function useAsk() {
  const [askOpen, setAskOpen] = useState(() => { try { return sessionStorage.getItem('obz.ask.open') === '1'; } catch { return false; } });
  const [pending, setPending] = useState<AskRequest | null>(null);
  useEffect(() => { try { sessionStorage.setItem('obz.ask.open', askOpen ? '1' : '0'); } catch { /* blocked */ } }, [askOpen]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); setAskOpen((o) => !o); }
      else if (e.key === 'Escape') setAskOpen(false);
    };
    const onAsk = (e: Event) => { const d = (e as CustomEvent<{ question?: string; title?: string }>).detail; setAskOpen(true); if (d?.question) setPending({ question: d.question, title: d.title }); };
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
  const narrow = useNarrow();
  const drawer = useDrawer(narrow);
  const badge = (win.meta?.unreadAlerts || 0) + (win.meta?.openSecrets || 0) + (win.meta?.openAttacks || 0) + (win.meta?.openVulnerabilities || 0);
  const here = useLocation().pathname;
  const ranges = narrow || askOpen;
  return (
    <div className="flex h-full simple">
      {drawer.open && <div className="drawer-overlay" onClick={() => drawer.setOpen(false)} aria-hidden />}
      <aside id="sidebar" className={`sidebar w-[220px] shrink-0 border-r border-line flex flex-col bg-[#0e0e14] ${drawer.open ? 'open' : ''}`}>
        {/* Same proportions as the brand banner: word at 0.73× the mark, gap 0.2×. */}
        <div className="h-[56px] flex items-center gap-1.5 px-4 border-b border-line">
          <Logo size={28} />
          {/* 1px top margin keeps the wordmark on whole pixels in the 55px header. */}
          <span className="mt-px"><Wordmark size={20} /></span>
        </div>
        <ProjectSwitcher />
        <nav className="flex-1 overflow-y-auto px-2.5 py-3 flex flex-col gap-1">
          {SIMPLE_NAV.filter((it) => !('uses' in it) || usedBy(win.meta?.uses, it.uses!) || here.startsWith(it.to)).map((it) => (
            <NavLink key={it.to} to={link(it.to)} end={it.end} title={it.hint}
              className={({ isActive }) => `flex items-center gap-3 h-[40px] px-3 rounded-lg text-[14px] ${isActive ? 'bg-[#1f1f2a] text-ink font-medium' : 'text-ink2 hover:bg-[#16161e] hover:text-ink'}`}>
              {({ isActive }) => (<>
                <it.Icon size={17} style={{ color: isActive ? '#ff3d7f' : undefined }} />
                <span className="flex-1">{it.label}</span>
                <NavLock to={it.to} />
                {it.badge && <NavBadge to={it.to} n={badge} red />}
              </>)}
            </NavLink>
          ))}
          <button className="mt-2 flex items-center gap-3 h-[40px] px-3 rounded-lg text-[14px] text-ink2 hover:text-ink ask-nav" onClick={() => setAskOpen(true)}>
            <Sparkles size={17} className="text-brand" /><span className="flex-1 text-left">Ask Obzeri</span><span className="kbd">⌘I</span>
          </button>
        </nav>
        <div className="p-3 border-t border-line">
          <NavLink to={link('/settings')} className={({ isActive }) => `narrow-only flex items-center gap-3 h-[40px] px-3 mb-2 rounded-lg text-[14px] ${isActive ? 'bg-[#1f1f2a] text-ink font-medium' : 'text-ink2'}`}>
            <Settings size={17} /><span className="flex-1">Settings</span>
          </NavLink>
          <button className="w-full text-left rounded-lg border border-line hover:border-line2 bg-[#121219] px-3 py-2.5 group" onClick={() => setMode('advanced')}>
            <div className="text-[12.5px] font-medium flex items-center gap-1.5">Need every detail? <ArrowRight size={13} className="text-mute group-hover:text-ink transition-transform group-hover:translate-x-0.5" /></div>
            <div className="text-[11.5px] text-mute mt-0.5 leading-snug">Advanced mode has traces, queries, the profiler, releases and more.</div>
          </button>
        </div>
      </aside>
      <div className="flex-1 min-w-0 flex flex-col transition-[margin] duration-150" style={{ marginRight: askOpen && !narrow ? 480 : 0 }}>
        <header className="h-[56px] shrink-0 border-b border-line flex items-center gap-3 px-5 bg-[#0e0e14] app-header">
          <span className="narrow-only shrink-0"><Logo size={26} /></span>
          <ModeToggle compact={narrow} />
          <div className="flex-1" />
          <div className="filters contents">
          <EnvPicker tall />
          {(apps.length > 1 || win.service) && (
            <Select className="select h-8" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="App">
              <option value="">All apps</option>
              {apps.map((s) => <option key={s.id} value={s.id}>{s.id}{webFrameworkText(s.frameworks) ? ` · ${webFrameworkText(s.frameworks)}` : ''}</option>)}
            </Select>
          )}
          {win.service && <AppFrameworks app={win.service} web />}
          {ranges ? (
            <Select className="select h-8" value={SIMPLE_RANGES.some((r) => r.id === win.range) ? win.range : ''} onChange={(e) => e.target.value && win.setRange(e.target.value)} aria-label="Time range">
              {!SIMPLE_RANGES.some((r) => r.id === win.range) && <option value="">{win.range === 'custom' ? 'Custom' : win.range}</option>}
              {SIMPLE_RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </Select>
          ) : (
            <div className="seg seg-lg">
              {SIMPLE_RANGES.map((r) => <button key={r.id} className={win.range === r.id ? 'on' : ''} onClick={() => win.setRange(r.id)}>{r.label}</button>)}
            </div>
          )}
          </div>
          <span className="wide-only"><ConnectButton noApps={!win.meta?.services?.length} compact={askOpen} tall /></span>
          <button className={`btn ask-btn h-8 ${askOpen || narrow ? 'on px-2' : ''}`} onClick={() => setAskOpen((o) => !o)} title="Ask Obzeri (⌘I / Ctrl+I)" aria-label="Ask Obzeri" aria-pressed={askOpen}>
            <Sparkles size={14} className="text-brand" />{!askOpen && !narrow && 'Ask Obzeri'}
          </button>
          <button className="btn btn-ghost h-8 px-2 wide-only" onClick={win.refresh} title="Refresh"><RefreshCw size={14} /></button>
          <NavLink to={link('/settings')} className="btn btn-ghost h-8 px-2 wide-only" title="Settings" aria-label="Settings"><Settings size={14} /></NavLink>
          <MenuButton open={drawer.open} onClick={drawer.toggle} />
        </header>
        {/* Narrow screens: what the page shows, on a row of its own that scrolls sideways. */}
        {narrow && (
          <div className="filter-row">
            <EnvPicker tall />
            {(apps.length > 1 || win.service) && (
              <Select className="select h-8" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="App">
                <option value="">All apps</option>
                {apps.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
              </Select>
            )}
            <div className="seg seg-lg">
              {SIMPLE_RANGES.map((r) => <button key={r.id} className={win.range === r.id ? 'on' : ''} onClick={() => win.setRange(r.id)}>{r.label}</button>)}
            </div>
          </div>
        )}
        <UsageBanner />
        <ViewerBanner />
        <main className="flex-1 overflow-y-auto @container">
          <div className="max-w-[1240px] mx-auto px-6 pt-5 pb-6 page-pad"><Outlet /></div>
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
  const narrow = useNarrow();
  const drawer = useDrawer(narrow);
  const badges: Record<string, number> = { alerts: win.meta?.unreadAlerts || 0, issues: win.meta?.openIssues || 0, security: (win.meta?.openAttacks || 0) + (win.meta?.openVulnerabilities || 0) + (win.meta?.openSecrets || 0), anomalies: win.meta?.openAnomalies || 0 };
  // Features (LLM calls, SQL Server) appear once the project uses them, and while you are on their page.
  const here = useLocation().pathname;
  // 0.28.1: a Plus feature only when this server has it (Plus installed and licensed).
  const plusOk = (id?: FeatureId) => !id || available(win.meta, FEATURES.find((f) => f.id === id) ?? { id });
  const shown = (it: { to: string; uses?: FeatureId }) => !it.uses || (plusOk(it.uses) && (usedBy(win.meta?.uses, it.uses) || here.startsWith(it.to)));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); document.getElementById('global-search')?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="flex h-full">
      {drawer.open && <div className="drawer-overlay" onClick={() => drawer.setOpen(false)} aria-hidden />}
      <aside id="sidebar" className={`sidebar w-[214px] shrink-0 border-r border-line flex flex-col bg-[#0e0e14] ${drawer.open ? 'open' : ''}`}>
        <div className="h-[52px] flex items-center gap-2 px-4 border-b border-line">
          <Logo size={28} />
          <div className="flex flex-col gap-[5px]">
            <Wordmark size={18} />
            {/* One line: a pre-release's longer version takes the place of the frameworks. */}
            <div className="text-[10.5px] leading-[14px] text-mute whitespace-nowrap">
              {win.meta?.version?.includes('-') ? `v${win.meta.version}` : 'Express · Fastify'}{win.meta?.version && !win.meta.version.includes('-') ? <span data-version> · v{win.meta.version}</span> : null}
            </div>
          </div>
        </div>
        <ProjectSwitcher />
        <nav className="flex-1 overflow-y-auto px-2 py-3 flex flex-col gap-4">
          {NAV.map((g, i) => (
            <div key={i}>
              {g.title && <div className="px-2 pb-1 text-[10.5px] uppercase tracking-wider text-mute font-medium">{g.title}</div>}
              {g.items.filter((it: any) => shown(it)).map((it: any) => (
                <NavLink key={it.to} to={link(it.to)} end={it.end}
                  className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e] hover:text-ink'}`}>
                  {({ isActive }) => (<>
                    <it.Icon size={15} style={{ color: isActive ? '#ff3d7f' : undefined }} />
                    <span className="flex-1">{it.label}</span>
                    {isPlusFeature(it.uses) && <PlusTag />}
                    <NavLock to={it.to} />
                    {it.badge && <NavBadge to={it.to} n={badges[it.badge]} red={it.badge === 'alerts' || it.badge === 'security'} />}
                  </>)}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="px-2 py-2 border-t border-line flex flex-col gap-0.5">
          {/* Narrow screens: what the header has no room for. */}
          <div className="narrow-only flex items-center gap-2 pb-2 mb-1 border-b border-line">
            <ConnectButton noApps={!win.meta?.services?.length} compact={false} />
            <button className="btn" onClick={() => win.setLive(!win.live)} title="Auto-refresh every 30s">
              <span className={`w-1.5 h-1.5 rounded-full ${win.live && win.range !== 'custom' ? 'live-dot' : ''}`} style={{ background: win.live && win.range !== 'custom' ? '#0ca30c' : '#55556a' }} />
              {win.live && win.range !== 'custom' ? 'Live' : 'Paused'}
            </button>
          </div>
          <NavLink to={link('/integrations')} className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e]'}`}>
            <Plug size={15} /> Integrations
          </NavLink>
          <NavLink to={link('/usage')} className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e]'}`}>
            <ChartColumn size={15} /> <span className="flex-1">Usage</span><UsagePct />
          </NavLink>
          <NavLink to={link('/settings')} className={({ isActive }) => `flex items-center gap-2.5 h-[30px] px-2 rounded-md text-[12.8px] ${isActive ? 'bg-[#1d1d27] text-ink' : 'text-ink2 hover:bg-[#16161e]'}`}>
            <Settings size={15} /> Settings
          </NavLink>
          {/* 0.27.0: who is signed in. */}
          <AccountChip />
        </div>
      </aside>
      <div className="flex-1 min-w-0 flex flex-col transition-[margin] duration-150" style={{ marginRight: askOpen && !narrow ? 480 : 0 }}>
        {/* Two rows: search and actions on top, then what the page shows (environment, app, time). */}
        <header className="shrink-0 border-b border-line bg-[#0e0e14]">
          <div className="h-[52px] flex items-center gap-3 px-5 app-header">
            <span className="narrow-only shrink-0"><Logo size={26} /></span>
            <ModeToggle compact={narrow} />
            <form className="relative flex-1 min-w-0 sm:min-w-[200px] max-w-[560px]" onSubmit={(e) => { e.preventDefault(); const q = traceQ.trim(); if (!q) return; nav(link(/^[0-9a-f]{32}$/i.test(q) ? `/traces/${q.toLowerCase()}` : `/traces?q=${encodeURIComponent(q)}`)); setTraceQ(''); }}>
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
              <Input id="global-search" className="input pl-8 pr-7 w-full" placeholder="Trace id, path, user, error…" value={traceQ} onChange={(e) => setTraceQ(e.target.value)} />
              {!traceQ && !narrow && <span className="kbd absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none">/</span>}
            </form>
            <div className="flex-1 wide-only" />
            {/* With the panel open the bar is narrower: the button keeps only its icon (the panel says what it is). */}
            <span className="wide-only"><ConnectButton noApps={!win.meta?.services?.length} compact={askOpen} /></span>
            <button className={`btn ask-btn ${askOpen || narrow ? 'on px-2' : ''}`} onClick={() => setAskOpen((o) => !o)} title="Ask Obzeri (⌘I / Ctrl+I)" aria-label="Ask Obzeri" aria-pressed={askOpen}>
              <Sparkles size={13} className="text-brand" />{!askOpen && !narrow && 'Ask Obzeri'}
            </button>
            <button className="btn wide-only" onClick={() => win.setLive(!win.live)} title="Auto-refresh every 30s">
              <span className={`w-1.5 h-1.5 rounded-full ${win.live && win.range !== 'custom' ? 'live-dot' : ''}`} style={{ background: win.live && win.range !== 'custom' ? '#0ca30c' : '#55556a' }} />
              {win.live && win.range !== 'custom' ? 'Live' : 'Paused'}
            </button>
            <button className="btn px-2 wide-only" onClick={win.refresh} title="Refresh"><RefreshCw size={13} /></button>
            <MenuButton open={drawer.open} onClick={drawer.toggle} />
          </div>
          <div className="h-[42px] flex items-center gap-2.5 px-5 border-t border-[#1b1b24] bg-[#0c0c11] filter-row-adv">
            <span className="text-[11px] uppercase tracking-wider text-mute font-semibold mr-1 wide-only">Showing</span>
            <EnvPicker />
            <Select className="select" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="Application">
              <option value="">All applications</option>
              {apps.map((s) => <option key={s.id} value={s.id}>{s.id}{webFrameworkText(s.frameworks) ? ` · ${webFrameworkText(s.frameworks)}` : ''}</option>)}
            </Select>
            {win.service && <AppFrameworks app={win.service} />}
            <ScopePicker />
            <div className="flex-1 wide-only" />
            {askOpen || narrow ? (
              // Narrow bar while the assistant is open: the same ranges as a compact list.
              <Select className="select w-[74px]" value={win.range === 'custom' ? '' : win.range} onChange={(e) => e.target.value && win.setRange(e.target.value)} aria-label="Time range">
                {win.range === 'custom' && <option value="">custom</option>}
                {RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </Select>
            ) : (
              <div className="seg">
                {RANGES.map((r) => <button key={r.id} className={win.range === r.id ? 'on' : ''} onClick={() => win.setRange(r.id)}>{r.label}</button>)}
              </div>
            )}
            <RangePicker />
          </div>
        </header>
        <UsageBanner />
        <ViewerBanner />
        <main className="flex-1 overflow-y-auto @container">
          <div className="max-w-[1500px] mx-auto px-5 pt-4 pb-5 page-pad"><Outlet /></div>
        </main>
        <AskPanel open={askOpen} onClose={() => setAskOpen(false)} pending={pending} onPending={clearPending} />
      </div>
    </div>
  );
}

/** The month's share of the allowance next to Usage in the sidebar. */
function UsagePct() {
  const { meta } = useWin();
  const u = meta?.usage;
  if (!u || u.pct == null) return null;
  const c = u.pct >= 100 ? '#ec835a' : u.pct >= 80 ? '#fab219' : undefined;
  return <span className="text-[10.5px] tabular-nums text-mute" style={c ? { color: c } : undefined}>{pctText(u.pct)}</span>;
}

/**
 * Connect an app (0.22.1): beside Ask Obzeri. Filled while nothing reports yet (the first thing to do), a quiet outline
 * once apps are reporting; icon only while the Ask panel narrows the bar. Lit in brand red while you are on /setup (0.24.1).
 */
function ConnectButton({ noApps, compact, tall }: { noApps: boolean; compact: boolean; tall?: boolean }) {
  const link = useLinkQS();
  return (
    <NavLink to={link('/setup')} className={({ isActive }) => `btn ${noApps ? 'btn-primary' : ''} ${isActive ? 'btn-on' : ''} ${tall ? 'h-8' : ''} ${compact ? 'px-2' : ''}`} title="Connect an app" aria-label="Connect an app">
      <Plug size={13} />{!compact && 'Connect an app'}
    </NavLink>
  );
}

/** 0.27.0: the signed-in account at the bottom of the sidebar: your account page, and signing out. */
function AccountChip() {
  const { auth } = useAuth();
  const link = useLinkQS();
  const u = auth?.user;
  if (!u) return null;
  return (
    <div className="flex items-center gap-1 mt-1 pt-2 border-t border-line">
      <NavLink to={link('/account')} title="Your account" className={({ isActive }) => `flex-1 min-w-0 flex items-center gap-2.5 h-[34px] px-2 rounded-md ${isActive ? 'bg-[#1d1d27]' : 'hover:bg-[#16161e]'}`}>
        <span className="w-[22px] h-[22px] rounded-full grid place-items-center text-[10.5px] font-semibold bg-[rgba(255,61,127,.15)] text-brand shrink-0">{initials(u.name)}</span>
        <span className="min-w-0 flex flex-col leading-tight">
          <span className="text-[12.5px] text-ink truncate">{u.name}</span>
          <span className="text-[11px] text-mute truncate">{u.email}</span>
        </span>
      </NavLink>
      <button className="btn btn-ghost h-8 px-2 shrink-0" title="Sign out" aria-label="Sign out" onClick={signOut}><LogOut size={14} /></button>
    </div>
  );
}

/** 0.27.1: a viewer sees everything and changes nothing; say so once, at the top, instead of leaving buttons to fail. */
function ViewerBanner() {
  const role = useRole();
  if (role !== 'viewer') return null;
  return (
    <div className="flex items-center gap-2 px-5 h-8 text-[12px] border-b border-line bg-[#12121a] text-ink2">
      <Eye size={13} className="text-mute" />
      <span>You are a <b className="font-medium text-ink">viewer</b> in this project: you can see everything, and changes are off. An admin can change your role.</span>
    </div>
  );
}
