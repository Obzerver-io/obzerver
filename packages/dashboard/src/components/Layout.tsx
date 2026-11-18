import { AskPanel } from './AskPanel';
import { ProjectSwitcher } from './ProjectSwitcher';
import { RangePicker } from './RangePicker';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { LayoutDashboard, Activity, Workflow, GitBranch, Network, Bug, ScrollText, Boxes, Database, Users, Cpu, Gauge, Rocket, Bell, ClipboardList, Settings, Plug, RefreshCw, X, Search, Target, Radio, Sparkles, ShieldAlert } from 'lucide-react';
import { RANGES, useWin, useLinkQS } from '../lib/ctx';
import { time } from '../lib/format';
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
  const win = useWin();
  const link = useLinkQS();
  const nav = useNavigate();
  const [traceQ, setTraceQ] = useState('');
  const [askOpen, setAskOpen] = useState(() => { try { return sessionStorage.getItem('obz.ask.open') === '1'; } catch { return false; } });
  useEffect(() => { try { sessionStorage.setItem('obz.ask.open', askOpen ? '1' : '0'); } catch { /* blocked */ } }, [askOpen]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); setAskOpen((o) => !o); }
      else if (e.key === 'Escape') setAskOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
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
        <header className="h-[52px] shrink-0 border-b border-line flex items-center gap-3 px-5 bg-[#0e0e14]">
          <form className="relative flex-1 min-w-[110px] max-w-[300px]" onSubmit={(e) => { e.preventDefault(); const q = traceQ.trim(); if (!q) return; nav(link(/^[0-9a-f]{32}$/i.test(q) ? `/traces/${q.toLowerCase()}` : `/traces?q=${encodeURIComponent(q)}`)); setTraceQ(''); }}>
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
            <input id="global-search" className="input pl-8 w-full" placeholder="Trace id, path, user, error…" value={traceQ} onChange={(e) => setTraceQ(e.target.value)} />
            <span className="kbd absolute right-2 top-1/2 -translate-y-1/2">/</span>
          </form>
          <div className="flex-1" />
          <select className="select" value={win.service} onChange={(e) => win.setService(e.target.value)} aria-label="Application">
            <option value="">All applications</option>
            {win.meta?.services.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
          </select>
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
          {/* With the panel open the bar is narrower: the button keeps only its icon (the panel says what it is). */}
          <button className={`btn ask-btn ${askOpen ? 'on px-2' : ''}`} onClick={() => setAskOpen((o) => !o)} title="Ask Obzeri (⌘I / Ctrl+I)" aria-label="Ask Obzeri" aria-pressed={askOpen}>
            <Sparkles size={13} className="text-brand" />{!askOpen && 'Ask Obzeri'}
          </button>
          <button className="btn" onClick={() => win.setLive(!win.live)} title="Auto-refresh every 30s">
            <span className={`w-1.5 h-1.5 rounded-full ${win.live && win.range !== 'custom' ? 'live-dot' : ''}`} style={{ background: win.live && win.range !== 'custom' ? '#0ca30c' : '#55556a' }} />
            {win.live && win.range !== 'custom' ? 'Live' : 'Paused'}
          </button>
          <button className="btn px-2" onClick={win.refresh} title="Refresh"><RefreshCw size={13} /></button>
        </header>
        <main className="flex-1 overflow-y-auto">
          <div className="max-w-[1500px] mx-auto px-5 py-5"><Outlet /></div>
        </main>
        <AskPanel open={askOpen} onClose={() => setAskOpen(false)} />
      </div>
    </div>
  );
}
