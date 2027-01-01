// JetBrains Mono, served with the dashboard: every viewer sees the same code font, with no request to an outside font host.
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './styles.css';
import { Fragment, StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { WindowProvider } from './lib/ctx';
import { ModeProvider, useMode } from './lib/mode';
import { Layout } from './components/Layout';
import { SignIn, FirstAccount, LinkPage } from './components/AuthPages';
import { AuthProvider, type AuthState } from './lib/auth';
import AccountPage from './pages/Account';
import { api } from './lib/api';
import { Spinner } from './components/ui';
import Overview from './pages/Overview';
import Anomalies from './pages/Anomalies';
import Operations from './pages/Operations';
import Operation from './pages/Operation';
import Execution from './pages/Execution';
import Traces from './pages/Traces';
import Errors from './pages/Errors';
import Security from './pages/Security';
import ErrorGroup from './pages/ErrorGroup';
import InvestigationPage from './pages/Investigation';
import ForecastInvestigationPage from './pages/ForecastInvestigation';
import Logs from './pages/Logs';
import UsagePage from './pages/Usage';
import { FeatureGate } from './components/Plan';
import Services from './pages/Services';
import Integrations from './pages/Integrations';
import Projects from './pages/Projects';
import Queries from './pages/Queries';
import { FEATURES } from './features';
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
import SimpleSecurity from './pages/simple/Security';
import SimpleReleases from './pages/simple/Releases';
import { Input } from './components/form';
import { Toaster, ConfirmHost } from './components/feedback';

/** The same address shows the plain-language page in Simple mode and the full page in Advanced. */
function ByMode({ simple, advanced }: { simple: ReactNode; advanced: ReactNode }) {
  const { mode } = useMode();
  return <>{mode === 'simple' ? simple : advanced}</>;
}

/** One attack, leak or package (from an alert, an issue, or Simple's own page) opens in full in either mode. */
function SecurityByMode() {
  const [sp] = useSearchParams();
  const one = sp.has('id') || sp.has('fp') || sp.has('package');
  return <ByMode simple={one ? <Security /> : <SimpleSecurity />} advanced={<Security />} />;
}

/** Secret leaks is a tab of Security since 0.33.1; links sent before that (alerts, issues) still open the right leak. */
function SecretsMoved() {
  const [sp] = useSearchParams();
  const to = new URLSearchParams(sp);
  to.set('tab', 'secrets');
  return <Navigate to={`/security?${to}`} replace />;
}

function TraceRedirect() {
  const { traceId } = useParams();
  const [id, setId] = useState<number | null | undefined>(undefined);
  useEffect(() => { api(`/api/traces/${traceId}`).then((d: any) => setId(d.execution.id)).catch(() => setId(null)); }, [traceId]);
  if (id === undefined) return <Spinner />;
  if (id === null) return <div className="text-mute py-10 text-center">Trace {traceId} not found.</div>;
  return <Navigate to={`/executions/${id}${window.location.search}`} replace />;
}

/** Switching project remounts every page, so nothing from the previous project lingers in state. */
function ProjectScope({ children }: { children: ReactNode }) {
  const [sp] = useSearchParams();
  return <Fragment key={sp.get('project') || 'default'}>{children}</Fragment>;
}

function App() {
  // 0.27.0: who is signed in. Invite and reset links open before (and without) signing in.
  const [auth, setAuth] = useState<AuthState | null | 'loading'>('loading');
  const check = () => api<AuthState>('/api/auth').then(setAuth).catch(() => setAuth(null));
  useEffect(() => {
    check();
    const h = () => setAuth((a) => (a && a !== 'loading' ? { ...a, ok: false } : a));
    window.addEventListener('obz:unauthorized', h);
    return () => window.removeEventListener('obz:unauthorized', h);
  }, []);
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const link = /^\/(invite|reset)\/([^/]+)\/?$/.exec(window.location.pathname.slice(base.length));
  if (link) return <LinkPage kind={link[1] as 'invite' | 'reset'} token={decodeURIComponent(link[2])} />;
  if (auth === 'loading') return <Spinner />;
  // A server that had a dashboard password and no account yet: whoever knows the password creates the owner.
  if (auth && auth.setup && auth.legacy) return <FirstAccount needsPassword={!auth.ok} onDone={check} />;
  if (auth && !auth.ok) return <SignIn accounts={!auth.setup} sso={auth.sso} onDone={check} />;
  return (
    <AuthProvider auth={auth} refresh={check}>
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
            {FEATURES.flatMap((f) => f.routes).map(({ path, Page }) => <Route key={path} path={path} element={<Page />} />)}
            <Route path="traces/:traceId" element={<TraceRedirect />} />
            <Route path="map" element={<ServiceMap />} />
            <Route path="anomalies" element={<Anomalies />} />
            <Route path="investigations/:id" element={<InvestigationPage />} />
            <Route path="forecasts/:id/investigate" element={<ForecastInvestigationPage />} />
            <Route path="errors" element={<Errors />} />
            <Route path="security" element={<SecurityByMode />} />
            <Route path="secrets" element={<SecretsMoved />} />
            <Route path="errors/:fp" element={<ErrorGroup />} />
            <Route path="logs" element={<FeatureGate feature="logs"><ByMode simple={<SimpleLogs />} advanced={<Logs />} /></FeatureGate>} />
            <Route path="services" element={<Services />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="projects" element={<Projects />} />
            <Route path="account" element={<AccountPage />} />
            <Route path="integrations/:id" element={<Integrations />} />
            <Route path="functions" element={<Navigate to={`/services${window.location.search}`} replace />} />
            <Route path="queries" element={<Queries />} />
            <Route path="queries/:id" element={<QueryDetail />} />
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
    </AuthProvider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /><Toaster /><ConfirmHost /></StrictMode>);
