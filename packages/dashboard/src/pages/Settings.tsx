import { Settings as SettingsIcon, History, Plug } from 'lucide-react';
import { KeysCard } from '../components/Keys';
import { useApi, currentProject, serverOrigin } from '../lib/api';
import { bytes, time } from '../lib/format';
import { Card, Spinner, ErrorBox, PageHeader, Ago } from '../components/ui';
import { IntegrationsSummary } from './Integrations';
import { FEATURES, usedBy } from '../features';
import { useLinkQS, useWin } from '../lib/ctx';
import { Link } from 'react-router-dom';

/** Kept for older imports: connecting an app lives on the Setup page now. */
export { SetupSnippets } from './Setup';

import { RedactionCard } from '../components/RedactionCard';
import { TeamCard } from '../components/TeamCard';

export default function SettingsPage() {
  const link = useLinkQS();
  const uses = useWin().meta?.uses;
  const projects = useApi<Array<{ slug: string; name: string }>>('/api/projects');
  const project = projects.data?.find((p) => p.slug === currentProject());
  const { data, error, reload } = useApi<any>('/api/settings');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<SettingsIcon size={18} className="text-brand" />} title="Settings" sub={`Collector at ${serverOrigin(data.endpoint)} · data kept for ${data.retentionDays} days${data.passwordProtected ? ' · dashboard password protected' : ''}`}
        right={<Link to={link('/projects')} className="text-[12px] text-ink2 hover:text-ink">Settings for project <b className="text-ink">{project?.name ?? '…'}</b></Link>} />
      {/* 0.27.0: who signs in. */}
      <TeamCard />
      <KeysCard keys={data.keys} endpoint={serverOrigin(data.endpoint)} ingestRate={data.ingestRate} reload={reload} />
      <Link to={link('/setup')} className="-mt-2 self-start text-[12.5px] link inline-flex items-center gap-1.5"><Plug size={13} />How do I connect an app? Setup for Node.js, Python, .NET, Java, Go and Next.js →</Link>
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
      <IntegrationsSummary />
      {/* 0.25.4: the project's redaction rules, applied by the collector before storage. */}
      <RedactionCard />
      {/* LLM settings once the project makes LLM calls (0.23.3). */}
      {/* Features' settings, once the project uses them (0.24.0). */}
      {FEATURES.filter((f) => usedBy(uses, f.id)).flatMap((f) => f.settingsCards ?? []).map((C, i) => <C key={i} />)}
    </div>
  );
}
