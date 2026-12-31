import { useEffect, useState } from 'react';
import { Bell, BellRing, CircleCheck, Mail, Slack, MonitorSmartphone, Send, ExternalLink, ShieldAlert, ChevronRight } from 'lucide-react';
import { api, useApi } from '../../lib/api';
import { Can, RoleNote } from '../../lib/auth';
import { useWin } from '../../lib/ctx';
import { useOpenAdvanced } from '../../lib/mode';
import { Spinner, ErrorBox } from '../../components/ui';
import { AllGood, Question, agoText } from './shared';
import { useNavigate } from 'react-router-dom';
import { useLinkQS } from '../../lib/ctx';
import { Input } from '../../components/form';

interface Preset { id: string; label: string; description: string; enabled: boolean; firing: boolean; lastFired: number | null }
interface SimpleAlerts {
  presets: Preset[]; channels: { email: string; slack: string }; emailReady: boolean;
  firing: Array<{ id: number; name: string; since: number | null }>;
  events: Array<{ id: number; ts: number; state: string; rule: string; type: string; message: string }>;
}

export default function SimpleAlerts() {
  const win = useWin();
  const { data, error, setData } = useApi<SimpleAlerts>('/api/simple/alerts', [win.tick]);
  // Seeing this page counts as reading the alerts (clears the badge).
  useEffect(() => { api('/api/alerts/events/read', { method: 'POST' }).then(() => win.refresh()).catch(() => {}); }, []); // eslint-disable-line
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const save = async (body: object) => setData(await api<SimpleAlerts>('/api/simple/alerts', { method: 'PUT', json: body }));
  return (
    <div className="@container flex flex-col gap-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-tight flex items-center gap-2.5"><Bell size={22} className="text-brand" />Alerts</h1>
        <p className="text-ink2 mt-1 text-[14px]">Hear about problems before your users tell you.</p>
      </div>
      <RightNow firing={data.firing} />
      <div className="grid grid-cols-1 @4xl:grid-cols-5 gap-5 items-start">
        <div className="@4xl:col-span-3 flex flex-col gap-5">
          <Question title="Tell me when…">
            <div className="flex flex-col divide-y divide-[#1f1f29]">
              {data.presets.map((p) => <PresetRow key={p.id} p={p} onChange={(on) => save({ presets: { [p.id]: on } })} />)}
            </div>
          </Question>
          <Recent events={data.events} />
        </div>
        <div className="@4xl:col-span-2">
          <Channels data={data} onSave={(channels) => save({ channels })} />
        </div>
      </div>
    </div>
  );
}

function RightNow({ firing }: { firing: SimpleAlerts['firing'] }) {
  const win = useWin();
  const nav = useNavigate();
  const link = useLinkQS();
  const openAdvanced = useOpenAdvanced();
  const secrets = win.meta?.openSecrets || 0;
  const attacks = win.meta?.openAttacks || 0;
  const holes = win.meta?.openVulnerabilities || 0;
  if (!firing.length && !secrets && !attacks && !holes) return <AllGood title="All quiet right now">No alert is firing. The switches below decide what wakes you up.</AllGood>;
  return (
    <section className="card tone-bad p-5 flex flex-col gap-2" style={{ borderColor: 'var(--tone-line)', background: 'linear-gradient(135deg, var(--tone-bg), transparent 60%), var(--color-panel)' }}>
      <div className="flex items-center gap-2 font-semibold text-[15px]"><BellRing size={17} style={{ color: 'var(--tone)' }} />Happening right now</div>
      {attacks > 0 && (
        <button className="flex items-center gap-3 text-left rounded-lg px-2 py-2 hover:bg-[#1c1c25]" onClick={() => nav(link('/security'))}>
          <ShieldAlert size={16} style={{ color: 'var(--tone)' }} />
          <span className="flex-1 text-[13.5px]">{attacks === 1 ? 'Someone is attacking your app' : `${attacks} attacks on your app need a look`}</span>
          <ChevronRight size={15} className="text-mute" />
        </button>
      )}
      {holes > 0 && (
        <button className="flex items-center gap-3 text-left rounded-lg px-2 py-2 hover:bg-[#1c1c25]" onClick={() => nav(link('/security?tab=vulnerabilities'))}>
          <ShieldAlert size={16} style={{ color: 'var(--tone)' }} />
          <span className="flex-1 text-[13.5px]">{holes === 1 ? 'A package you use has' : `${holes} packages you use have`} a known security hole</span>
          <ChevronRight size={15} className="text-mute" />
        </button>
      )}
      {secrets > 0 && (
        <button className="flex items-center gap-3 text-left rounded-lg px-2 py-2 hover:bg-[#1c1c25]" onClick={() => nav(link('/security?tab=secrets'))}>
          <ShieldAlert size={16} style={{ color: 'var(--tone)' }} />
          <span className="flex-1 text-[13.5px]">{secrets === 1 ? 'A secret is' : `${secrets} secrets are`} being written to your logs</span>
          <ChevronRight size={15} className="text-mute" />
        </button>
      )}
      {firing.map((f) => (
        <button key={f.id} className="flex items-center gap-3 text-left rounded-lg px-2 py-2 hover:bg-[#1c1c25]" onClick={() => openAdvanced(`/alerts?rule=${f.id}`)}>
          <Bell size={16} style={{ color: 'var(--tone)' }} />
          <span className="flex-1 text-[13.5px]">{f.name}</span>
          {f.since && <span className="text-mute text-[12px]">since {agoText(f.since)}</span>}
          <ChevronRight size={15} className="text-mute" />
        </button>
      ))}
    </section>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className="relative w-[42px] h-[24px] rounded-full shrink-0 transition-colors" style={{ background: on ? 'linear-gradient(120deg, #ff3d7f, #a855f7)' : '#2c2c38' }}>
      <span className="absolute top-[3px] w-[18px] h-[18px] rounded-full bg-white shadow transition-[left]" style={{ left: on ? 21 : 3 }} />
    </button>
  );
}

function PresetRow({ p, onChange }: { p: Preset; onChange: (on: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-medium text-[14px]">{p.label}</span>
          {p.firing && <span className="tone-bad text-[10.5px] font-semibold px-1.5 py-px rounded-full" style={{ color: 'var(--tone)', background: 'var(--tone-bg)' }}>FIRING</span>}
        </div>
        <div className="text-mute text-[12.5px] mt-0.5">{p.description}{p.lastFired ? ` · last time ${agoText(p.lastFired)}` : ''}</div>
      </div>
      <Toggle on={p.enabled} label={p.label} onChange={async (v) => { setBusy(true); try { await onChange(v); } finally { setBusy(false); } }} />
      {busy && <span className="sr-only">saving</span>}
    </div>
  );
}

function Channels({ data, onSave }: { data: SimpleAlerts; onSave: (c: { email: string; slack: string }) => Promise<void> }) {
  const openAdvanced = useOpenAdvanced();
  const [email, setEmail] = useState(data.channels.email);
  const [slack, setSlack] = useState(data.channels.slack);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const dirty = email !== data.channels.email || slack !== data.channels.slack;
  const any = !!(data.channels.email || data.channels.slack);
  return (
    <Question title="Where should we tell you?">
      <div className="flex items-center gap-3 text-[13px]"><MonitorSmartphone size={16} className="text-mute" /><span className="flex-1">In this dashboard</span><span className="text-mute text-[12px]">always on</span></div>
      <form className="flex flex-col gap-3.5" onSubmit={async (e) => {
        e.preventDefault();
        try { await onSave({ email, slack }); setMsg({ ok: true, text: 'Saved.' }); } catch (err) { setMsg({ ok: false, text: (err as Error).message }); }
      }}>
        <label className="flex flex-col gap-1.5">
          <span className="flex items-center gap-2 text-[13px]"><Mail size={15} className="text-mute" />Email</span>
          <Input className="input h-9" type="text" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} disabled={!data.emailReady && !email} />
          {!data.emailReady && <span className="text-[11.5px] text-mute">Email needs a mail server first. <button type="button" className="link" onClick={() => openAdvanced('/integrations/email')}>Set one up</button></span>}
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="flex items-center gap-2 text-[13px]"><Slack size={15} className="text-mute" />Slack</span>
          <Input className="input h-9" type="url" placeholder="https://hooks.slack.com/services/…" value={slack} onChange={(e) => setSlack(e.target.value)} />
          <a className="text-[11.5px] link inline-flex items-center gap-1 self-start" href="https://api.slack.com/messaging/webhooks" target="_blank" rel="noreferrer">How to get a Slack webhook<ExternalLink size={11} /></a>
        </label>
        <div className="flex items-center gap-2">
          <Can perm="alerts.manage" fallback={<RoleNote perm="alerts.manage" what="changing alerts" />}><button className="btn btn-primary h-9" disabled={!dirty}>Save</button></Can>
          <button type="button" className="btn h-9" disabled={!any || dirty} title={dirty ? 'Save first' : undefined} onClick={async () => {
            setMsg(null);
            try {
              const r = await api<{ deliveries: Array<{ type: string; ok: boolean; error?: string }> }>('/api/simple/alerts/test', { method: 'POST' });
              const bad = r.deliveries.filter((d) => d.type !== 'inapp' && !d.ok);
              setMsg(bad.length ? { ok: false, text: `Could not reach ${bad.map((d) => `${d.type}${d.error ? ` (${d.error})` : ''}`).join(', ')}` } : { ok: true, text: 'Test sent. Check your inbox or Slack.' });
            } catch (err) { setMsg({ ok: false, text: (err as Error).message }); }
          }}><Send size={13} />Send a test</button>
        </div>
        {msg && <div className={`text-[12.5px] flex items-center gap-1.5 ${msg.ok ? 'text-[#5ad17a]' : 'text-[#ff8a8a]'}`}>{msg.ok && <CircleCheck size={13} />}{msg.text}</div>}
      </form>
      <div className="text-[11.5px] text-mute border-t border-line pt-3">Webhooks, Discord, per-route rules and quiet hours are in <button className="link" onClick={() => openAdvanced('/alerts')}>Advanced → Alerts</button>.</div>
    </Question>
  );
}

function Recent({ events }: { events: SimpleAlerts['events'] }) {
  const [all, setAll] = useState(false);
  const shown = all ? events : events.slice(0, 8);
  return (
    <Question title="Recent alerts" n={events.length}>
      {events.length === 0 ? <div className="text-ink2 text-[13px]">Nothing has fired yet.</div> : (
        <div className="flex flex-col gap-1">
          {shown.map((e) => {
            const tone = e.state === 'firing' ? 'bad' : 'good';
            return (
              <div key={e.id} className={`tone-${tone} flex items-start gap-3 px-1 py-2`}>
                <span className="w-2 h-2 rounded-full mt-[7px] shrink-0" style={{ background: 'var(--tone)' }} />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px]"><span className="font-medium">{e.rule}</span> <span className="text-mute">· {e.state === 'firing' ? 'went off' : 'back to normal'} {agoText(e.ts)}</span></div>
                  <div className="text-ink2 text-[12px] mt-0.5 break-words">{e.message}</div>
                </div>
              </div>
            );
          })}
          {events.length > 8 && <button className="btn btn-ghost self-start" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show ${events.length - 8} more`}</button>}
        </div>
      )}
    </Question>
  );
}
