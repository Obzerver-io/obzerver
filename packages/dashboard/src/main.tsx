// JetBrains Mono, served with the dashboard: every viewer sees the same code font, with no request to an outside font host.
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles.css';
import { Fragment, StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { WindowProvider } from './lib/ctx';
import { ModeProvider, useMode } from './lib/mode';
import { Layout, Logo, Wordmark } from './components/Layout';
import { api } from './lib/api';
import { Spinner } from './components/ui';
import Overview from './pages/Overview';
import Anomalies from './pages/Anomalies';
import Operations from './pages/Operations';
import Operation from './pages/Operation';
import Execution from './pages/Execution';
import Traces from './pages/Traces';
import LlmCalls from './pages/LlmCalls';
import Errors from './pages/Errors';
import Secrets from './pages/Secrets';
import ErrorGroup from './pages/ErrorGroup';
import Logs from './pages/Logs';
import UsagePage from './pages/Usage';
import { FeatureGate } from './components/Plan';
import Services from './pages/Services';
import Integrations from './pages/Integrations';
import Projects from './pages/Projects';
import Queries from './pages/Queries';
import SqlServer from './pages/SqlServer';
import QueryDetail from './pages/QueryDetail';
import OutboundDetail from './pages/OutboundDetail';
import UsersPage from './pages/Users';
import UserDetail from './pages/UserDetail';
import UserSessions from './pages/UserSessions';
import Tenant from './pages/Tenant';
import Profiler from './pages/Profiler';
import Metrics from './pages/Metrics';
import Releases from './pages/Releases';
import ServiceMap from './pages/ServiceMap';
import Alerts from './pages/Alerts';
import Issues from './pages/Issues';
import IssueDetail from './pages/IssueDetail';
import SettingsPage from './pages/Settings';
import SetupPage from './pages/Setup';
import Slos from './pages/Slos';
import StatusPages from './pages/StatusPages';
import SimpleHome from './pages/simple/Home';
import SimpleAlerts from './pages/simple/Alerts';
import SimpleMetrics from './pages/simple/Metrics';
import SimpleLogs from './pages/simple/Logs';
import SimpleSettings from './pages/simple/Settings';
import SimpleReleases from './pages/simple/Releases';
import { Input } from './components/form';
import { Toaster, ConfirmHost } from './components/feedback';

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
    <div className="h-full overflow-y-auto flex flex-col items-center justify-center gap-10 px-6 py-10">
      {/* The brand banner (docs/brand/obzerver-banner.png) at half size, drawn live so it stays sharp. */}
      <div className="flex flex-col items-center gap-6 text-center">
        <div className="flex items-center gap-[18px] max-[480px]:scale-[0.72]"><Logo size={88} /><Wordmark size={64} /></div>
        <p className="m-0 text-[15px] text-[#a3a3b8]">Know your app is healthy. Zero-config observability for Express and Fastify.</p>
      </div>
      <form className="card p-5 w-full max-w-[340px] flex flex-col gap-3" onSubmit={async (e) => {
        e.preventDefault();
        try { await api('/api/auth/login', { method: 'POST', json: { password: pw } }); onDone(); } catch (e) { setErr((e as Error).message || 'Wrong password'); }
      }}>
        <label className="text-[12.5px] text-ink2" htmlFor="obz-password">Dashboard password</label>
        <Input id="obz-password" type="password" autoFocus className="input h-9" placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {err && <div className="text-[#ff8a8a] text-[12px]">{err}</div>}
        <button className="btn btn-primary justify-center h-9">Sign in</button>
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
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "") || undefined}>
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
            <Route path="llm" element={<LlmCalls />} />
            <Route path="llm/:tab" element={<LlmCalls />} />
            <Route path="traces/:traceId" element={<TraceRedirect />} />
            <Route path="map" element={<ServiceMap />} />
            <Route path="anomalies" element={<Anomalies />} />
            <Route path="errors" element={<Errors />} />
            <Route path="secrets" element={<Secrets />} />
            <Route path="errors/:fp" element={<ErrorGroup />} />
            <Route path="logs" element={<FeatureGate feature="logs"><ByMode simple={<SimpleLogs />} advanced={<Logs />} /></FeatureGate>} />
            <Route path="services" element={<Services />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="projects" element={<Projects />} />
            <Route path="integrations/:id" element={<Integrations />} />
            <Route path="functions" element={<Navigate to={`/services${window.location.search}`} replace />} />
            <Route path="queries" element={<Queries />} />
            <Route path="queries/:id" element={<QueryDetail />} />
            <Route path="sqlserver" element={<SqlServer />} />
            <Route path="sqlserver/:tab" element={<SqlServer />} />
            <Route path="outbound/:id" element={<OutboundDetail />} />
            <Route path="users" element={<UsersPage />} />
            <Route path="users/:id" element={<UserDetail />} />
            <Route path="users/:id/sessions" element={<UserSessions />} />
            <Route path="tenants/:id" element={<Tenant />} />
            <Route path="profiler" element={<Profiler />} />
            <Route path="metrics" element={<ByMode simple={<SimpleMetrics />} advanced={<Metrics />} />} />
            <Route path="releases" element={<ByMode simple={<SimpleReleases />} advanced={<Releases />} />} />
            <Route path="alerts" element={<FeatureGate feature="alerts"><ByMode simple={<SimpleAlerts />} advanced={<Alerts />} /></FeatureGate>} />
            <Route path="slos" element={<FeatureGate feature="slos"><Slos /></FeatureGate>} />
            <Route path="usage" element={<UsagePage />} />
            <Route path="status-pages" element={<StatusPages />} />
            <Route path="issues" element={<Issues />} />
            <Route path="issues/:id" element={<IssueDetail />} />
            <Route path="setup" element={<SetupPage />} />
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

createRoot(document.getElementById('root')!).render(<StrictMode><App /><Toaster /><ConfirmHost /></StrictMode>);
