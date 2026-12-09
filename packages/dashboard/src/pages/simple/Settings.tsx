import { TeamCard } from '../../components/TeamCard';
import { useNavigate } from 'react-router-dom';
import { Settings as SettingsIcon, Boxes, Sparkles, Smile, SlidersHorizontal, Lock, Clock, ChevronRight, CircleCheck, Plug } from 'lucide-react';
import { useApi } from '../../lib/api';
import { useWin, useLinkQS } from '../../lib/ctx';
import { useMode, useOpenAdvanced, type Mode } from '../../lib/mode';
import { Spinner, ErrorBox } from '../../components/ui';
import { Question, agoText } from './shared';
import { FrameworkBadges } from '../../components/Frameworks';
import { UsageBar, events, STATE_TEXT, pctText } from '../../components/Plan';

export default function SimpleSettings() {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const openAdvanced = useOpenAdvanced();
  const settings = useApi<any>('/api/settings');
  const ai = useApi<{ configured: boolean; provider?: string; model?: string }>('/api/settings/ai');
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!settings.data) return <Spinner />;
  const s = settings.data;
  const apps = win.meta?.services || [];
  return (
    <div className="@container flex flex-col gap-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-tight flex items-center gap-2.5"><SettingsIcon size={22} className="text-brand" />Settings</h1>
        <p className="text-ink2 mt-1 text-[14px]">Connect your app, choose how the dashboard looks, and turn on the assistant.</p>
      </div>
      {/* 0.27.0: who signs in. */}
      <TeamCard />
      <div className="grid grid-cols-1 @4xl:grid-cols-5 gap-5 items-start">
        <div className="@4xl:col-span-3 flex flex-col gap-5">
          <Question title="Your apps" n={apps.length}>
            {apps.length === 0 ? <div className="text-ink2 text-[13px]">No app has reported yet. Follow the steps below.</div> : (
              <div className="flex flex-col divide-y divide-[#1f1f29]">
                {apps.map((a) => {
                  const live = Date.now() - a.lastSeen < 15 * 60000;
                  const versions = (win.meta?.versions || []).filter((v) => v.service === a.id);
                  return (
                    <div key={a.id} className="flex items-center gap-3 py-3">
                      <Boxes size={17} className="text-mute shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-[14px]">{a.id}</div>
                        <FrameworkBadges frameworks={a.frameworks} className="mt-1" />
                        <div className="text-mute text-[12px] mt-1">{[versions.length ? `version ${versions[versions.length - 1].version}` : null, a.instances.length > 1 ? `${a.instances.length} instances` : null].filter(Boolean).join(' · ') || 'Node.js'}</div>
                      </div>
                      <span className={`tone-${live ? 'good' : 'neutral'} text-[12px] font-medium flex items-center gap-1.5`} style={{ color: 'var(--tone)' }}>
                        <span className={`w-2 h-2 rounded-full ${live ? 'live-dot' : ''}`} style={{ background: 'var(--tone)' }} />{live ? 'Reporting' : `Last heard ${agoText(a.lastSeen)}`}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </Question>
          <button className="card p-4 text-left flex items-center gap-3 hover:border-line2 group" onClick={() => nav(link('/setup'))}>
            <Plug size={17} className="text-brand" />
            <div className="flex-1"><div className="font-medium text-[13.5px]">Connect an app</div><div className="text-mute text-[12px]">Node.js, Python, .NET, Java, Go or Next.js: copy two settings and start it</div></div>
            <ChevronRight size={15} className="text-mute group-hover:translate-x-0.5 transition-transform" />
          </button>
        </div>
        <div className="@4xl:col-span-2 flex flex-col gap-5">
          <UsageCard />
          <ModeCard />
          <Question title="Ask Obzeri">
            {!ai.data ? <Spinner /> : ai.data.configured ? (
              <div className="tone-good flex items-center gap-2 text-[13px]"><CircleCheck size={16} style={{ color: 'var(--tone)' }} />Ready, using <b>{ai.data.model}</b></div>
            ) : (
              <>
                <div className="text-ink2 text-[13px] leading-relaxed">Ask questions about your app in plain words. Needs an AI model: Claude, any OpenAI-compatible API, or a local one through Ollama.</div>
                <button className="btn btn-primary h-9 self-start" onClick={() => nav(link('/integrations/ai'))}><Sparkles size={14} />Set up Ask Obzeri</button>
              </>
            )}
          </Question>
          <Question title="Privacy & data">
            <div className="flex items-start gap-3 text-[13px]"><Lock size={15} className="text-mute mt-0.5" /><div>{s.accounts ? 'Everyone signs in with their own account (the team is below).' : s.passwordProtected ? 'The dashboard is password protected.' : <>No password: anyone who can reach this address can open the dashboard. Set <span className="mono">OBZERVER_PASSWORD</span> to lock it.</>}</div></div>
            <div className="flex items-start gap-3 text-[13px]"><Clock size={15} className="text-mute mt-0.5" /><div>Details are kept for {s.retentionDays} days{s.history ? `, daily summaries for ${s.history.days} days` : ''}. Passwords and keys found in logs are hidden before saving.</div></div>
            <div className="flex items-start gap-3 text-[13px]"><SlidersHorizontal size={15} className="text-mute mt-0.5" /><div>Your app keys are stored as hashes and shown only once. Create, rotate or limit them to one environment in <button className="link" onClick={() => openAdvanced('/settings')}>Advanced → Settings</button>.</div></div>
          </Question>
          <button className="card p-4 text-left flex items-center gap-3 hover:border-line2 group" onClick={() => openAdvanced('/settings')}>
            <SlidersHorizontal size={17} className="text-mute" />
            <div className="flex-1"><div className="font-medium text-[13.5px]">All settings</div><div className="text-mute text-[12px]">Ingest keys, projects, email, MCP, ticket trackers, history</div></div>
            <ChevronRight size={15} className="text-mute group-hover:translate-x-0.5 transition-transform" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** The plan in plain words: how much of this month's events are used, and what happens next. */
function UsageCard() {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const u = win.meta?.usage;
  if (!u) return null;
  const left = u.included != null ? Math.max(0, u.included - u.used) : null;
  const plain: Record<string, string> = {
    unlimited: 'No monthly limit: everything your apps send is kept.',
    ok: `${events(left)} events left this month.`,
    paced: 'You sent a lot today, so most step-by-step timings pause until midnight (UTC). Errors and slow requests still keep theirs.',
    reduced: 'You used this month\'s events. Charts stay live, but most requests arrive without step-by-step timings.',
    refused: 'You used twice this month\'s events, so new data is turned away until the 1st.',
    overage: 'Past this month\'s events: extra ones are collected within your spending limits.',
    paused: 'Extra events are paused. Server errors and failed jobs are still collected.',
  };
  return (
    <Question title="Your plan" right={<span className="text-[12px] text-mute">{u.name}</span>}>
      {u.included != null && (
        <>
          <div className="flex items-baseline justify-between text-[13px]"><span><b className="text-[16px]">{events(u.used)}</b> of {events(u.included)} events used</span><span className="text-mute">{pctText(u.pct)}</span></div>
          <UsageBar used={u.used} included={u.included} />
        </>
      )}
      <div className={`text-[13px] leading-relaxed tone-${STATE_TEXT[u.state].tone}`}>{plain[u.state]}</div>
      <div className="text-[12px] text-mute leading-snug">An event is one request, background job, error, log line or step inside your code. Database calls are free.</div>
      <button className="btn h-9 self-start" onClick={() => nav(link('/usage'))}>Usage & plans</button>
    </Question>
  );
}

function ModeCard() {
  const { mode, setMode } = useMode();
  const opt = (m: Mode, Icon: typeof Smile, title: string, text: string) => (
    <button className={`text-left rounded-xl border px-3.5 py-3 flex gap-3 ${mode === m ? 'border-brand bg-[rgba(255,61,127,.06)]' : 'border-line hover:border-line2'}`} onClick={() => setMode(m)} aria-pressed={mode === m}>
      <Icon size={18} className={mode === m ? 'text-brand mt-0.5' : 'text-mute mt-0.5'} />
      <div><div className="font-medium text-[13.5px]">{title}</div><div className="text-mute text-[12px] mt-0.5 leading-snug">{text}</div></div>
    </button>
  );
  return (
    <Question title="Dashboard mode">
      {opt('simple', Smile, 'Simple', 'Is my app healthy, what broke, what changed, what to do. Plain words, no jargon.')}
      {opt('advanced', SlidersHorizontal, 'Advanced', 'Every request, trace, query, release and runtime detail, for digging deep.')}
      <div className="text-[11.5px] text-mute">Saved in this browser. Switch any time from the top bar.</div>
    </Question>
  );
}
