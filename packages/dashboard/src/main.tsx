import './styles.css';
import { Fragment, StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { WindowProvider } from './lib/ctx';
import { ModeProvider, useMode } from './lib/mode';
import { Layout, Logo } from './components/Layout';
import { api } from './lib/api';
import { Spinner } from './components/ui';
import Overview from './pages/Overview';
import Operations from './pages/Operations';
import Operation from './pages/Operation';
import Execution from './pages/Execution';
import Traces from './pages/Traces';
import Errors from './pages/Errors';
import Secrets from './pages/Secrets';
import ErrorGroup from './pages/ErrorGroup';
import Logs from './pages/Logs';
import Services from './pages/Services';
import Integrations from './pages/Integrations';
import Projects from './pages/Projects';
import Queries from './pages/Queries';
import UsersPage from './pages/Users';
import UserDetail from './pages/UserDetail';
import Profiler from './pages/Profiler';
import Metrics from './pages/Metrics';
import Releases from './pages/Releases';
import ServiceMap from './pages/ServiceMap';
import Alerts from './pages/Alerts';
import Issues from './pages/Issues';
import IssueDetail from './pages/IssueDetail';
import SettingsPage from './pages/Settings';
import Slos from './pages/Slos';
import StatusPages from './pages/StatusPages';
import SimpleHome from './pages/simple/Home';
import SimpleAlerts from './pages/simple/Alerts';
import SimpleMetrics from './pages/simple/Metrics';
import SimpleLogs from './pages/simple/Logs';
import SimpleSettings from './pages/simple/Settings';
import SimpleReleases from './pages/simple/Releases';

/** The same address shows the plain-language page in Simple mode and the full page in Advanced. */
function ByMode({ simple, advanced }: { simple: ReactNode; advanced: ReactNode }) {
  const { mode } = useMode();
  return <>{mode === 'simple' ? simple : advanced}</>;
}

function TraceRedirect() {
  const { traceId } = useParams();
  const [id, setId] = useState<number | null | undefined>(undefined);
  useEffect(() => { api(`/api/traces/${traceId}`).then((d: any) => setId(d.execution.id)).catch(() => setId(null)); }, [traceId]);
  if (id === undefined) return <Spinner />;
  if (id === null) return <div className="text-mute py-10 text-center">Trace {traceId} not found.</div>;
  return <Navigate to={`/executions/${id}${window.location.search}`} replace />;
}

function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  return (
    <div className="h-full flex items-center justify-center">
      <form className="card p-6 w-[340px] flex flex-col gap-4" onSubmit={async (e) => {
        e.preventDefault();
        try { await api('/api/auth/login', { method: 'POST', json: { password: pw } }); onDone(); } catch (e) { setErr((e as Error).message || 'Wrong password'); }
      }}>
        <div className="flex items-center gap-2.5"><Logo size={28} /><div className="font-semibold text-[16px]">Obzerver</div></div>
        <input type="password" autoFocus className="input" placeholder="Dashboard password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {err && <div className="text-[#ff8a8a] text-[12px]">{err}</div>}
        <button className="btn btn-primary justify-center">Sign in</button>
      </form>
    </div>
  );
}

/** Switching project remounts every page, so nothing from the previous project lingers in state. */
function ProjectScope({ children }: { children: ReactNode }) {
  const [sp] = useSearchParams();
  return <Fragment key={sp.get('project') || 'default'}>{children}</Fragment>;
}

function App() {
  const [auth, setAuth] = useState<'loading' | 'ok' | 'login'>('loading');
  const check = () => api<{ required: boolean; ok: boolean }>('/api/auth').then((a) => setAuth(a.ok ? 'ok' : 'login')).catch(() => setAuth('ok'));
  useEffect(() => {
    check();
    const h = () => setAuth('login');
    window.addEventListener('obz:unauthorized', h);
    return () => window.removeEventListener('obz:unauthorized', h);
  }, []);
  if (auth === 'loading') return <Spinner />;
  if (auth === 'login') return <Login onDone={() => setAuth('ok')} />;
  return (
    <BrowserRouter>
      <ProjectScope>
      <WindowProvider>
      <ModeProvider>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<ByMode simple={<SimpleHome />} advanced={<Overview />} />} />
            <Route path="requests" element={<Operations kind="http" />} />
            <Route path="jobs" element={<Operations kind="job" />} />
            <Route path="operations/:kind/:service/:name" element={<Operation />} />
            <Route path="executions/:id" element={<Execution />} />
            <Route path="traces" element={<Traces />} />
            <Route path="traces/:traceId" element={<TraceRedirect />} />
            <Route path="map" element={<ServiceMap />} />
            <Route path="errors" element={<Errors />} />
            <Route path="secrets" element={<Secrets />} />
            <Route path="errors/:fp" element={<ErrorGroup />} />
            <Route path="logs" element={<ByMode simple={<SimpleLogs />} advanced={<Logs />} />} />
            <Route path="services" element={<Services />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="projects" element={<Projects />} />
            <Route path="integrations/:id" element={<Integrations />} />
            <Route path="functions" element={<Navigate to={`/services${window.location.search}`} replace />} />
            <Route path="queries" element={<Queries />} />
            <Route path="users" element={<UsersPage />} />
            <Route path="users/:id" element={<UserDetail />} />
            <Route path="profiler" element={<Profiler />} />
            <Route path="metrics" element={<ByMode simple={<SimpleMetrics />} advanced={<Metrics />} />} />
            <Route path="releases" element={<ByMode simple={<SimpleReleases />} advanced={<Releases />} />} />
            <Route path="alerts" element={<ByMode simple={<SimpleAlerts />} advanced={<Alerts />} />} />
            <Route path="slos" element={<Slos />} />
            <Route path="status-pages" element={<StatusPages />} />
            <Route path="issues" element={<Issues />} />
            <Route path="issues/:id" element={<IssueDetail />} />
            <Route path="settings" element={<ByMode simple={<SimpleSettings />} advanced={<SettingsPage />} />} />
            <Route path="*" element={<div className="text-mute py-10 text-center">Not found</div>} />
          </Route>
        </Routes>
      </ModeProvider>
      </WindowProvider>
      </ProjectScope>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
