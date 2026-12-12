import { Settings as SettingsIcon, History, Plug, Users, KeyRound, ShieldCheck, Blocks, LogIn, History as ActivityIcon, Gem, type LucideIcon } from 'lucide-react';
import { KeysCard } from '../components/Keys';
import { useApi, currentProject, serverOrigin } from '../lib/api';
import { bytes, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Ago } from '../components/ui';
import { IntegrationsSummary } from './Integrations';
import { FEATURES, usedBy } from '../features';
import { useLinkQS, useWin } from '../lib/ctx';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useEffect } from 'react';

/** Kept for older imports: connecting an app lives on the Setup page now. */
export { SetupSnippets } from './Setup';

import { RedactionCard } from '../components/RedactionCard';
import { TeamCard } from '../components/TeamCard';
import { SsoCard } from '../components/SsoCard';
import { ActivityCard } from '../components/Activity';
import { AuditLog } from '../components/AuditLog';
import { hasPlus } from '../lib/plus';
import { PlusCard } from '../components/PlusCard';
import { useAuth, useCan } from '../lib/auth';

// 0.27.1: one section at a time, in tabs (?tab=…), instead of every card on one long page.
type Tab = { id: string; label: string; Icon: LucideIcon; count?: number };

export default function SettingsPage() {
  const link = useLinkQS();
  const meta = useWin().meta;
  const uses = meta?.uses;
  const projects = useApi<Array<{ slug: string; name: string }>>('/api/projects');
  const project = projects.data?.find((p) => p.slug === currentProject());
  const { data, error, reload } = useApi<any>('/api/settings');
  const [sp, setSp] = useSearchParams();
  const { hash } = useLocation();
  const { auth } = useAuth();
  const can = useCan();
  const canSeeActivity = !!auth?.user && can('settings.manage', 'account');
  const features = FEATURES.filter((f) => usedBy(uses, f.id) && f.settingsCards?.length);
  const tabs: Tab[] = [
    { id: 'team', label: 'Team', Icon: Users },
    { id: 'sign-in', label: 'Sign-in', Icon: LogIn },
    { id: 'keys', label: 'API keys', Icon: KeyRound, count: data?.keys?.filter((k: any) => !k.revoked && !k.expired).length },
    { id: 'data', label: 'Data and privacy', Icon: ShieldCheck },
    { id: 'integrations', label: 'Integrations', Icon: Blocks },
    ...features.map((f) => ({ id: f.id, label: f.nav.label, Icon: f.nav.Icon })),
    // 0.27.4: who changed what (owners and admins, once there are accounts).
    ...(canSeeActivity ? [{ id: 'activity', label: hasPlus(meta, 'audit') ? 'Audit log' : 'Activity', Icon: ActivityIcon }] : []),
    // 0.28.0: Free or Plus, the limits and the license.
    { id: 'plus', label: 'Plus', Icon: Gem },
  ];
  // Old links to a card (#llm-prices, #team) open its tab.
  const fromHash = hash.startsWith('#llm') ? 'llm' : hash === '#team' ? 'team' : null;
  const tab = tabs.find((t) => t.id === (sp.get('tab') || fromHash))?.id ?? 'team';
  const open = (id: string) => { const n = new URLSearchParams(sp); if (id === 'team') n.delete('tab'); else n.set('tab', id); setSp(n, { replace: true }); };
  useEffect(() => { if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }); }, [hash, tab]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<SettingsIcon size={18} className="text-brand" />} title="Settings" sub={`Collector at ${serverOrigin(data.endpoint)} · data kept for ${data.retentionDays} days${data.accounts ? ' · sign-in with accounts' : data.passwordProtected ? ' · dashboard password protected' : ''}`}
        right={<Link to={link('/projects')} className="text-[12px] text-ink2 hover:text-ink">Settings for project <b className="text-ink">{project?.name ?? '…'}</b></Link>} />
      <div className="tab-strip flex gap-1 border-b border-line -mt-1" role="tablist" aria-label="Settings">
        {tabs.map(({ id, label, Icon, count }) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => open(id)}
            className={`flex items-center gap-2 h-10 px-3.5 -mb-px border-b-2 text-[13px] whitespace-nowrap shrink-0 font-medium transition-colors ${tab === id ? 'border-brand text-ink' : 'border-transparent text-ink2 hover:text-ink hover:border-line2'}`}>
            <Icon size={14} className={tab === id ? 'text-brand' : 'text-mute'} />{label}
            {count != null && count > 0 && <span className={`text-[11px] px-1.5 rounded-full tabular-nums ${tab === id ? 'bg-[rgba(255,61,127,.18)] text-ink' : 'bg-[#1d1d27] text-mute'}`}>{count}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="flex flex-col gap-4">
        {/* 0.27.0: who signs in; 0.27.1: their roles. */}
        {tab === 'team' && <TeamCard />}
        {/* 0.27.3: Google, Microsoft, GitHub, OIDC; joining by email domain. */}
        {tab === 'sign-in' && <SsoCard />}
        {tab === 'activity' && (hasPlus(meta, 'audit') ? <AuditLog /> : <ActivityCard />)}
        {tab === 'plus' && <PlusCard />}
        {tab === 'keys' && <>
          <KeysCard keys={data.keys} endpoint={serverOrigin(data.endpoint)} ingestRate={data.ingestRate} reload={reload} />
          <Link to={link('/setup')} className="-mt-2 self-start text-[12.5px] link inline-flex items-center gap-1.5"><Plug size={13} />How do I connect an app? Setup for Node.js, Python, .NET, Java, Go and Next.js →</Link>
        </>}
        {tab === 'data' && <>
          {/* 0.25.4: the project's redaction rules, applied by the collector before storage. */}
          <RedactionCard />
          {data.history && (
            <Card title={<span className="inline-flex items-center gap-2"><History size={14} />Long-term history</span>} sub="hourly roll-ups that outlive raw data; baselines and the assistant learn from them">
              <div className="grid grid-cols-2 @lg:grid-cols-4 gap-4 text-[12.5px]">
                <div><div className="text-mute">Kept for</div><div className="font-medium">{data.history.days} days</div><div className="text-mute text-[11.5px]">hourly for {data.history.hourlyDays} days, then daily</div></div>
                <div><div className="text-mute">Raw data</div><div className="font-medium">{data.retentionDays} days</div><div className="text-mute text-[11.5px]">traces, spans, logs</div></div>
                <div><div className="text-mute">Oldest</div><div className="font-medium">{data.history.oldest ? time(data.history.oldest, true) : 'nothing yet'}</div><div className="text-mute text-[11.5px]">{data.history.rolledUntil ? <>rolled up to <Ago ts={data.history.rolledUntil} /></> : 'first roll-up within minutes'}</div></div>
                <div><div className="text-mute">Size</div><div className="font-medium">{data.history.bytes != null ? bytes(data.history.bytes) : '—'}</div><div className="text-mute text-[11.5px]">{data.history.rows.toLocaleString()} rows · <span className="mono">OBZERVER_HISTORY_DAYS</span></div></div>
              </div>
            </Card>
          )}
        </>}
        {tab === 'integrations' && <IntegrationsSummary />}
        {/* Features' settings (LLM calls: prices, billing, content), once the project uses them. */}
        {features.filter((f) => f.id === tab).flatMap((f) => f.settingsCards ?? []).map((C, i) => <C key={i} />)}
      </div>
    </div>
  );
}
