import { useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Plug, Mail, Send, ChevronRight, ArrowLeft, Plus, Sparkles, Gem, Check } from 'lucide-react';
import { api, useApi, serverOrigin } from '../lib/api';
import { useCan, RoleNote, useAuth } from '../lib/auth';
import { useLinkQS } from '../lib/ctx';
import { Card, Spinner, ErrorBox, PageHeader, CopyButton, Field, StateTag, DataTable, Empty } from '../components/ui';
import { useTrackers, type TrackerSettings, type Provider } from '../lib/trackers';
import { GithubForm, LinearForm, ClickupForm, TrelloForm, JiraForm, AzureForm, AutoCreateToggle, SyncExplainer, GithubWebhook, LinearWebhook } from './TrackerForms';
import { Combobox, Input } from '../components/form';
import { confirm } from '../components/feedback';
import { hasPlus, plusTier } from '../lib/plus';
import { PlusTag } from '../components/PlusTag';
import { useWin } from '../lib/ctx';

type Id = 'github' | 'linear' | 'clickup' | 'trello' | 'jira' | 'azure' | 'email' | 'slack' | 'webhook' | 'mcp' | 'ai';
type Kind = 'good' | 'neutral' | 'warn';
/** `plus`: part of Obzerver Plus (0.29.0: Jira, Azure DevOps). Shown on every server, locked without the license. */
interface Item { id: Id; name: string; mono: string; color: string; blurb: string; soon?: boolean; plus?: boolean }

const GROUPS: Array<{ title: string; sub: string; items: Item[] }> = [
  { title: 'Issue trackers', sub: 'turn issues into tickets; closing a ticket starts fix verification here', items: [
    { id: 'github', name: 'GitHub Issues', mono: 'GH', color: '#8b949e', blurb: 'Create GitHub issues with the error, stack and affected users. Status syncs both ways.' },
    { id: 'linear', name: 'Linear', mono: 'L', color: '#7c83f7', blurb: 'Create Linear tickets in a team. Done starts verification; a failed fix moves the ticket back.' },
    { id: 'clickup', name: 'ClickUp', mono: 'CU', color: '#7b68ee', blurb: 'Create ClickUp tasks in a list. A closed status starts verification; a failed fix moves the task back to open.' },
    { id: 'trello', name: 'Trello', mono: 'T', color: '#0c66e4', blurb: 'Create Trello cards on a board. Moving a card to your done list starts verification.' },
    { id: 'jira', name: 'Jira', mono: 'J', color: '#3b82f6', plus: true, blurb: 'Create Jira tickets in a project with the error, stack and affected users. Done starts verification; a failed fix moves the ticket back.' },
    { id: 'azure', name: 'Azure DevOps', mono: 'AZ', color: '#0078d4', plus: true, blurb: 'Create Bugs or Issues on Azure Boards with the same context. Closing one starts verification; a failed fix sets it back to New.' },
  ] },
  { title: 'Notifications', sub: 'where alert rules and SLO burn alerts send messages', items: [
    { id: 'email', name: 'Email', mono: '@', color: '#f59e0b', blurb: 'Send alerts through any SMTP server: Gmail, SES, Resend, Postmark, Mailgun.' },
    { id: 'slack', name: 'Slack', mono: 'S', color: '#e01e5a', blurb: 'Post alerts to a channel with an incoming webhook URL, set per alert rule.' },
    { id: 'webhook', name: 'Webhooks', mono: '{}', color: '#22c55e', blurb: 'POST alert events as JSON to any URL: PagerDuty, Opsgenie, n8n, your own service.' },
  ] },
  { title: 'AI', sub: 'ask questions in the dashboard, or let coding agents read the same telemetry', items: [
    { id: 'ai', name: 'Ask Obzeri', mono: '✦', color: '#a78bfa', blurb: 'Ask questions about this project in the dashboard. Answers come only from your telemetry, with evidence and links.' },
    { id: 'mcp', name: 'MCP server', mono: 'AI', color: '#ff3d7f', blurb: 'Claude Code, Cursor or any MCP client can investigate errors, traces, releases and SLOs.' },
  ] },
];
const ALL = GROUPS.flatMap((g) => g.items);

interface Ctx { settings: any; trackers: TrackerSettings | undefined; rules: any[] | undefined; ai: any; reload: () => void }

function useCtx(): Ctx & { error: Error | null } {
  const s = useApi<any>('/api/settings');
  const t = useTrackers();
  const a = useApi<{ rules: any[] }>('/api/alerts');
  const ai = useApi<any>('/api/settings/ai');
  return { settings: s.data, trackers: t.settings ?? undefined, rules: a.data?.rules, ai: ai.data, error: s.error, reload: () => { s.reload(); t.reload(); a.reload(); ai.reload(); } };
}

const rulesUsing = (rules: any[] | undefined, type: string) => (rules || []).filter((r) => (r.channels || []).some((c: any) => c.type === type));

function status(id: Id, c: Ctx): { kind: Kind; text: string } {
  switch (id) {
    case 'github': return c.trackers?.github ? { kind: 'good', text: `Connected · ${c.trackers.github.repo}` } : { kind: 'neutral', text: 'Not connected' };
    case 'linear': return c.trackers?.linear ? { kind: 'good', text: `Connected · ${c.trackers.linear.teamName || 'team'}` } : { kind: 'neutral', text: 'Not connected' };
    case 'clickup': return c.trackers?.clickup ? { kind: 'good', text: `Connected · ${c.trackers.clickup.listName || 'list'}` } : { kind: 'neutral', text: 'Not connected' };
    case 'trello': return c.trackers?.trello ? { kind: 'good', text: `Connected · ${c.trackers.trello.boardName || 'board'}` } : { kind: 'neutral', text: 'Not connected' };
    case 'jira': case 'azure': {
      if (c.trackers?.locked.includes(id)) return { kind: 'neutral', text: 'Needs Obzerver Plus' };
      if (id === 'jira') return c.trackers?.jira ? { kind: 'good', text: `Connected · ${c.trackers.jira.projectName || c.trackers.jira.project}` } : { kind: 'neutral', text: 'Not connected' };
      return c.trackers?.azure ? { kind: 'good', text: `Connected · ${c.trackers.azure.org}/${c.trackers.azure.project}` } : { kind: 'neutral', text: 'Not connected' };
    }
    case 'email': return c.settings?.email?.configured ? { kind: 'good', text: `Configured${c.settings.email.source === 'env' ? ' via env' : ''}` } : { kind: 'neutral', text: 'Not configured' };
    case 'slack': case 'webhook': {
      const n = rulesUsing(c.rules, id).length;
      return n ? { kind: 'good', text: `Used by ${n} alert rule${n === 1 ? '' : 's'}` } : { kind: 'neutral', text: 'Set up per alert rule' };
    }
    case 'ai': return c.ai?.configured ? { kind: 'good', text: `${PROVIDERS[c.ai.provider as AiProv]?.label ?? c.ai.provider} · ${c.ai.model}` } : { kind: 'neutral', text: 'Not set up' };
    case 'mcp': return c.settings?.mcp?.tokenPrefix ? { kind: 'good', text: 'Ready' } : { kind: 'neutral', text: 'No token' };
  }
}

/**
 * The integration's logo, if its file is in the dashboard's public/logos/ (<id>.svg, e.g. github.svg; use each
 * company's official asset), on a light tile so dark and colored logos both read. Otherwise its initials.
 */
const logos = new Map<string, Promise<boolean>>();
/** Whether a logo file is there (loaded once per page view, in the background). */
const hasLogo = (url: string) => {
  let p = logos.get(url);
  if (!p) {
    p = new Promise<boolean>((resolve) => { const img = new Image(); img.onload = () => resolve(img.naturalWidth > 0); img.onerror = () => resolve(false); img.src = url; });
    logos.set(url, p);
  }
  return p;
};

function Mono({ item, size = 36 }: { item: Item; size?: number }) {
  const url = `${import.meta.env.BASE_URL}logos/${item.id}.svg`;
  // Initials until the logo has loaded, so a missing file never shows an empty tile.
  const [logo, setLogo] = useState(false);
  useEffect(() => { let live = true; void hasLogo(url).then((ok) => { if (live) setLogo(ok); }); return () => { live = false; }; }, [url]);
  if (logo) {
    return (
      <span className="inline-flex items-center justify-center rounded-lg shrink-0 bg-white" style={{ width: size, height: size }}>
        <img src={url} alt="" width={size * 0.6} height={size * 0.6} className="object-contain" style={{ width: size * 0.6, height: size * 0.6 }} />
      </span>
    );
  }
  return (
    <span className="inline-flex items-center justify-center rounded-lg font-semibold shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.36, color: item.color, background: `${item.color}26` }}>{item.mono}</span>
  );
}

export default function Integrations() {
  const { id } = useParams();
  const ctx = useCtx();
  if (ctx.error) return <ErrorBox error={ctx.error} />;
  if (!ctx.settings || !ctx.trackers) return <Spinner />;
  const item = ALL.find((i) => i.id === id);
  if (id && item && !item.soon) return <Detail item={item} ctx={ctx} />;
  return <Catalog ctx={ctx} />;
}

function Catalog({ ctx }: { ctx: Ctx }) {
  const link = useLinkQS();
  return (
    <div className="flex flex-col gap-5">
      <PageHeader icon={<Plug size={18} className="text-brand" />} title="Integrations" sub="Connect Obzerver to the tools your team already uses." />
      {GROUPS.map((g) => (
        <section key={g.title} className="flex flex-col gap-2.5">
          <div><div className="text-[13px] font-semibold">{g.title}</div><div className="text-mute text-[12px]">{g.sub}</div></div>
          <div className="grid grid-cols-1 @lg:grid-cols-2 @5xl:grid-cols-3 gap-3">
            {g.items.map((i) => {
              const st = status(i.id, ctx);
              // 0.29.0: a Plus tracker without the license is shown dimmed, full strength on hover.
              const locked = i.plus && ctx.trackers?.locked.includes(i.id as Provider);
              const body = (
                <div className={`h-full rounded-xl border border-line bg-panel p-4 flex flex-col gap-3 ${i.soon ? 'opacity-60' : 'hover:border-line2 hover:bg-panel2 transition'} ${locked ? 'opacity-55 hover:opacity-100' : ''}`}>
                  <div className="flex items-center gap-3"><Mono item={i} /><div className="flex-1 min-w-0"><div className="font-medium inline-flex items-center gap-2">{i.name}{i.plus && <PlusTag />}</div></div>{!i.soon && <ChevronRight size={15} className="text-mute" />}</div>
                  <div className="text-ink2 text-[12.5px] flex-1">{i.blurb}</div>
                  <div><StateTag kind={st.kind}>{st.text}</StateTag></div>
                </div>
              );
              return i.soon ? <div key={i.id}>{body}</div> : <Link key={i.id} to={link(`/integrations/${i.id}`)}>{body}</Link>;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function Detail({ item, ctx }: { item: Item; ctx: Ctx }) {
  const link = useLinkQS();
  const st = status(item.id, ctx);
  // 0.27.1: integration settings take an admin (the server refuses otherwise); below that, they are shown read-only.
  // Email and the AI provider are one per server: they go by the account's role; trackers by the role in this project.
  const serverWide = item.id === 'email' || item.id === 'ai';
  const manage = useCan()('settings.manage', serverWide ? 'account' : undefined);
  const editable = item.id !== 'slack' && item.id !== 'webhook' && item.id !== 'mcp';
  return (
    <div className="flex flex-col gap-4 max-w-[1100px]">
      <Link to={link('/integrations')} className="text-mute hover:text-ink text-[12px] -mb-1 inline-flex items-center gap-1"><ArrowLeft size={12} />Integrations</Link>
      <div className="flex items-start gap-3.5">
        <Mono item={item} size={44} />
        <div className="flex-1">
          <div className="flex items-center gap-2.5 flex-wrap"><h1 className="text-[19px] font-semibold tracking-tight">{item.name}</h1>{item.plus && <PlusTag />}<StateTag kind={st.kind}>{st.text}</StateTag></div>
          <div className="text-ink2 text-[12.5px] mt-1">{item.blurb}</div>
        </div>
      </div>
      {item.plus && ctx.trackers?.locked.includes(item.id as Provider) ? <PlusLocked item={item} /> : <>
      {editable && !manage && <RoleNote perm="settings.manage" account={serverWide} what={`changing ${item.name}`} />}
      <fieldset disabled={editable && !manage} className="contents">
      {item.id === 'github' && <TrackerDetail provider="github" ctx={ctx} />}
      {item.id === 'linear' && <TrackerDetail provider="linear" ctx={ctx} />}
      {item.id === 'clickup' && <TrackerDetail provider="clickup" ctx={ctx} />}
      {item.id === 'trello' && <TrackerDetail provider="trello" ctx={ctx} />}
      {item.id === 'jira' && <TrackerDetail provider="jira" ctx={ctx} />}
      {item.id === 'azure' && <TrackerDetail provider="azure" ctx={ctx} />}
      {item.id === 'email' && <EmailDetail ctx={ctx} />}
      {(item.id === 'slack' || item.id === 'webhook') && <ChannelDetail type={item.id} ctx={ctx} />}
      {item.id === 'mcp' && <McpDetail ctx={ctx} />}
      {item.id === 'ai' && (ctx.ai ? <AiDetail key={`${ctx.ai.source}:${ctx.ai.provider}:${ctx.ai.apiKey}`} ctx={ctx} /> : <div className="text-mute text-[12.5px]">Loading…</div>)}
      </fieldset>
      </>}
    </div>
  );
}

// ---------------------------------------------------------------- issue trackers

function TrackerDetail({ provider, ctx }: { provider: Provider; ctx: Ctx }) {
  // 0.28.1: status sync both ways is Obzerver Plus.
  const plusTickets = hasPlus(useWin().meta, 'tickets');
  const t = ctx.trackers!;
  const connected = !!t[provider];
  const key = `${provider}:${JSON.stringify(t[provider])}`;
  const webhook = provider === 'github' || provider === 'linear';
  return (
    <>
        {provider === 'github' && <GithubForm key={key} settings={t} onSaved={ctx.reload} />}
        {provider === 'linear' && <LinearForm key={key} settings={t} onSaved={ctx.reload} />}
        {provider === 'clickup' && <ClickupForm key={key} settings={t} onSaved={ctx.reload} />}
        {provider === 'trello' && <TrelloForm key={key} settings={t} onSaved={ctx.reload} />}
        {provider === 'jira' && <JiraForm key={key} settings={t} onSaved={ctx.reload} />}
        {provider === 'azure' && <AzureForm key={key} settings={t} onSaved={ctx.reload} />}
      {connected && (
        <>
          <Card title="Automation"><AutoCreateToggle provider={provider} settings={t} onSaved={ctx.reload} /></Card>
          {plusTickets && <Card title={<span className="inline-flex items-center gap-2">Status sync<PlusTag /></span>} sub={webhook ? 'optional webhook for instant updates' : 'by polling'}>
            <div className="flex flex-col gap-4">
              <SyncExplainer provider={provider} webhook={webhook} />
              {provider === 'github' && <><div className="border-t border-line" /><GithubWebhook settings={t} /></>}
              {provider === 'linear' && <><div className="border-t border-line" /><LinearWebhook settings={t} onSaved={ctx.reload} /></>}
            </div>
          </Card>}
        </>
      )}
    </>
  );
}

/** 0.29.0: a Plus tracker on a server without the license: what it does, and where Plus is. */
function PlusLocked({ item }: { item: Item }) {
  const link = useLinkQS();
  const noun = item.id === 'azure' ? 'work items' : 'tickets';
  const points = [
    `Create ${item.name} ${noun} from any issue, error or alert, with the error, stack, affected users and the release that introduced it.`,
    `When a ${noun.slice(0, -1)} is done in ${item.name}, Obzerver checks the fix against live traffic and posts the result on it.`,
    `A fix that didn't hold moves it back, with the evidence. Resolving an issue here closes it there.`,
    'Status syncs by polling, so it works with Obzerver behind your firewall.',
  ];
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Gem size={14} className="text-[#ff7aa6]" />Part of Obzerver Plus</span>}>
      <div className="flex flex-col gap-3 text-[12.5px] max-w-[720px]">
        <div className="text-ink2">{item.name} is for teams that run their work there, so it comes with Obzerver Plus. GitHub, Linear, ClickUp and Trello stay free.</div>
        <ul className="flex flex-col gap-1.5">
          {points.map((p) => <li key={p} className="flex gap-2"><Check size={14} className="text-[#5fd38a] shrink-0 mt-[2px]" /><span>{p}</span></li>)}
        </ul>
        <div><Link className="btn btn-primary inline-flex" to={link('/settings?tab=plus')}><Gem size={13} />See Obzerver Plus</Link></div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- notifications

function EmailDetail({ ctx }: { ctx: Ctx }) {
  const link = useLinkQS();
  const used = rulesUsing(ctx.rules, 'email');
  return (
    <>
      <EmailSettings email={ctx.settings.email} onSaved={ctx.reload} />
      <Card title="Where it's used" sub="add an Email channel to an alert rule or an SLO">
        <RulesTable rules={used} empty={<Empty title="No alert rules send email yet">Open a rule in <Link className="link" to={link('/alerts')}>Alerts</Link> and add an Email channel with one or more addresses.</Empty>} />
      </Card>
    </>
  );
}

function ChannelDetail({ type, ctx }: { type: 'slack' | 'webhook'; ctx: Ctx }) {
  const link = useLinkQS();
  const used = rulesUsing(ctx.rules, type);
  return (
    <>
      <Card title="How to set it up">
        <div className="flex flex-col gap-2 text-[12.5px] text-ink2">
          {type === 'slack' ? (
            <>
              <div>Each alert rule can post to its own channel, so there is nothing to connect globally.</div>
              <ol className="list-decimal ml-5 flex flex-col gap-1">
                <li>In Slack, create an app with <b>Incoming Webhooks</b> turned on and add a webhook for the channel.</li>
                <li>Copy the URL (it starts with <span className="mono">https://hooks.slack.com/services/</span>).</li>
                <li>In <Link className="link" to={link('/alerts')}>Alerts</Link>, open a rule (or an SLO), add a <b>Slack</b> channel and paste the URL.</li>
              </ol>
            </>
          ) : (
            <>
              <div>Each alert rule can POST to its own URL. The body is JSON:</div>
              <div className="code">{`{ "rule": "Checkout error rate", "state": "firing", "value": 7.2,\n  "message": "error rate 7.2% > 5% over 10 min", "link": "https://…/alerts?rule=3", "ts": 1763400000000 }`}</div>
              <div>In <Link className="link" to={link('/alerts')}>Alerts</Link>, open a rule (or an SLO) and add a <b>Webhook</b> channel with the URL.</div>
            </>
          )}
          <div><Link className="btn mt-1 inline-flex" to={link('/alerts')}><Plus size={13} />Go to alert rules</Link></div>
        </div>
      </Card>
      <Card title="Where it's used" pad={false}>
        <div className="pt-2"><RulesTable rules={used} empty={<Empty title={`No alert rules use ${type === 'slack' ? 'Slack' : 'a webhook'} yet`} />} /></div>
      </Card>
    </>
  );
}

function RulesTable({ rules, empty }: { rules: any[]; empty: ReactNode }) {
  const link = useLinkQS();
  if (!rules.length) return <>{empty}</>;
  return (
    <DataTable rows={rules} cols={[
      { key: 'n', label: 'Rule', render: (r: any) => <Link className="link" to={link(`/alerts?rule=${r.id}`)}>{r.name}</Link> },
      { key: 's', label: 'State', render: (r: any) => <StateTag kind={r.state === 'firing' ? 'crit' : 'good'}>{r.state === 'firing' ? 'firing' : 'ok'}</StateTag> },
      { key: 'c', label: 'Channels', render: (r: any) => <div className="flex gap-1">{r.channels.map((c: any, i: number) => <span key={i} className="pill">{c.type}</span>)}</div> },
    ]} />
  );
}

interface EmailInfo { configured: boolean; source: 'env' | 'settings' | null; smtp: string | null; from: string | null }

// 0.27.1: the SMTP settings of common providers, filled in with placeholders to replace.
const SMTP_PRESETS: { name: string; url: string; note: string }[] = [
  { name: 'Resend', url: 'smtps://resend:RESEND_API_KEY@smtp.resend.com:465', note: 'User is "resend", password your API key. Send from a domain you verified in Resend.' },
  { name: 'Postmark', url: 'smtp://SERVER_TOKEN:SERVER_TOKEN@smtp.postmarkapp.com:587', note: 'Your server API token as both user and password. Send from a verified sender signature.' },
  { name: 'Amazon SES', url: 'smtp://SMTP_USERNAME:SMTP_PASSWORD@email-smtp.us-east-1.amazonaws.com:587', note: 'SMTP credentials from the SES console (not your AWS keys); use your region in the host.' },
  { name: 'Gmail', url: 'smtps://you%40gmail.com:APP_PASSWORD@smtp.gmail.com:465', note: 'An app password (Google account → Security), with @ written as %40.' },
];

function EmailSettings({ email, onSaved }: { email: EmailInfo; onSaved: () => void }) {
  const { auth } = useAuth();
  const [smtpUrl, setSmtpUrl] = useState(email.source === 'settings' ? email.smtp || '' : '');
  const [from, setFrom] = useState(email.source === 'settings' ? email.from || '' : '');
  const [preset, setPreset] = useState<string | null>(null);
  const [to, setTo] = useState(auth?.user?.email ?? '');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const fromEnv = email.source === 'env';
  const save = async () => {
    setBusy(true); setMsg(null);
    try { await api('/api/settings/email', { method: 'PUT', json: { smtpUrl, from } }); setMsg({ ok: true, text: 'Saved.' }); onSaved(); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true); setMsg(null);
    try { await api('/api/settings/email/test', { method: 'POST', json: { to } }); setMsg({ ok: true, text: `Test email sent to ${to}.` }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    finally { setBusy(false); }
  };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Mail size={14} />SMTP server</span>} sub="used by alert rules and SLO burn alerts with an email channel, and for team invites and password reset links"
      right={email.configured ? <StateTag kind="good">configured{fromEnv ? ' via env' : ''}</StateTag> : <StateTag kind="neutral">not configured</StateTag>}>
      <div className="flex flex-col gap-3">
        {fromEnv ? (
          <div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_SMTP_URL</span> = <span className="mono">{email.smtp}</span>, sending as <span className="mono">{email.from}</span>. Change the environment variables to update it.</div>
        ) : (
          <div className="grid grid-cols-1 @lg:grid-cols-[1fr_280px_auto] gap-3 items-end">
            <Field label="SMTP URL" hint="smtp://user:pass@host:587 (STARTTLS) or smtps://user:pass@host:465. Works with Gmail, SES, Resend, Postmark, Mailgun.">
              <Input className="input mono" placeholder="smtps://apikey:secret@smtp.example.com:465" value={smtpUrl} onChange={(e) => setSmtpUrl(e.target.value)} />
            </Field>
            <Field label="From" hint="optional">
              <Input className="input" placeholder="Obzerver <alerts@company.com>" value={from} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <button className="btn btn-primary mb-[18px]" disabled={busy} onClick={save}>Save</button>
          </div>
        )}
        {!fromEnv && (
          <div className="flex items-center gap-2 flex-wrap text-[12px] -mt-1">
            <span className="text-mute">Fill in for</span>
            {SMTP_PRESETS.map((p) => <button key={p.name} type="button" className={`btn h-6 text-[11.5px] ${preset === p.name ? 'btn-primary' : ''}`} onClick={() => { setSmtpUrl(p.url); setPreset(p.name); }}>{p.name}</button>)}
            {preset && <span className="text-ink2">{SMTP_PRESETS.find((p) => p.name === preset)!.note} Replace the capitals, then Save and send a test.</span>}
          </div>
        )}
        {email.configured && (
          <div className="flex items-end gap-2">
            <Field label="Send a test email to"><Input className="input w-72" placeholder="you@company.com" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
            <button className="btn" disabled={busy || !to} onClick={test}><Send size={13} />Send test</button>
          </div>
        )}
        {msg && <div className="text-[12.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</div>}
      </div>
    </Card>
  );
}


// ---------------------------------------------------------------- AI agents

function McpDetail({ ctx }: { ctx: Ctx }) {
  const manageKeys = useCan()('keys.manage');
  const signedIn = !!useAuth().auth?.user;
  const link = useLinkQS();
  const m = { ...ctx.settings.mcp, url: ctx.settings.mcp.url || `${serverOrigin(null)}/mcp` };
  // The token is stored as a hash: it can only be shown right after it is made.
  const [fresh, setFresh] = useState<string | null>(null);
  const token = fresh ?? '<your MCP token>';
  const mcpJson = JSON.stringify({ mcpServers: { obzerver: { type: 'http', url: m.url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
  const claudeCmd = `claude mcp add --transport http obzerver ${m.url} --header "Authorization: Bearer ${token}"`;
  return (
    <>
      <Card title="Connect an agent" sub="read-only: nothing can be changed over MCP"
        right={manageKeys && <button className="btn h-7" onClick={async () => {
          if (m.tokenPrefix && !await confirm('Make a new MCP token? The current one stops working, so agents using it need the new one.')) return;
          setFresh((await api<{ token: string }>('/api/settings/mcp-token', { method: 'POST' })).token); ctx.reload();
        }}>{m.tokenPrefix ? 'New token' : 'Create token'}</button>}>
        <div className="flex flex-col gap-3">
          <div className="text-ink2 text-[12.5px]">Let Claude Code, Cursor or any MCP client investigate regressions, follow a trace into its logs, or check whether an error is still happening, using the same data you see here.</div>
          {/* 0.27.4: with accounts, each person has their own tokens. */}
          {signedIn && <div className="rounded-md border border-line bg-[#101016] px-3 py-2 text-[12.5px]">Prefer <b>your own token</b>: <Link className="link" to={link('/account')}>Account → MCP tokens</Link>. It acts as you, with your role, and stops working if your account does. The shared token below is the project's: anyone who has it gets in.</div>}
          {fresh ? (
            <div className="rounded-lg border border-[#3b3315] bg-[#1d1a0e] p-3 flex flex-col gap-2">
              <div className="text-[12.5px]"><b>Copy the token now.</b> <span className="text-ink2">Only its hash is stored, so it can't be shown again.</span></div>
              <div className="flex items-center gap-2"><div className="code flex-1 !py-2 break-all">{fresh}</div><CopyButton text={fresh} className="btn h-8" /></div>
            </div>
          ) : (
            <div className="text-[12.5px] text-ink2">{m.tokenPrefix ? <>Current token starts with <span className="mono">{m.tokenPrefix}…</span>. It is stored as a hash: if you don't have it, make a new one and the commands below fill it in.</> : 'Create a token to connect an agent.'}</div>
          )}
          <div>
            <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Claude Code</span><CopyButton text={claudeCmd} className="btn h-6 text-[11px]" /></div>
            <div className="code">{claudeCmd}</div>
          </div>
          <div>
            <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">Cursor / generic mcp.json</span><CopyButton text={mcpJson} className="btn h-6 text-[11px]" /></div>
            <div className="code">{mcpJson}</div>
          </div>
        </div>
      </Card>
      <Card title={`Tools (${m.tools.length})`}>
        <div className="flex flex-wrap gap-1.5">{m.tools.map((t: string) => <span key={t} className="pill mono !text-[11px]">{t}</span>)}</div>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Ask Obzeri

type AiProv = 'anthropic' | 'openai' | 'gemini';
const PROVIDERS: Record<AiProv, { label: string; tab: string; keyHint: string; keyPh: string; modelHint: string; modelPh: string; urlLabel: string; urlHint: string; urlPh: string }> = {
  anthropic: { label: 'Anthropic', tab: 'Anthropic (Claude)', keyHint: 'from console.anthropic.com → API keys', keyPh: 'sk-ant-…', modelHint: 'default: claude-sonnet-5-5', modelPh: 'claude-sonnet-5-5', urlLabel: 'Base URL (optional)', urlHint: 'only for a proxy or gateway', urlPh: 'https://api.anthropic.com' },
  gemini: { label: 'Google Gemini', tab: 'Google (Gemini)', keyHint: 'from aistudio.google.com → Get API key', keyPh: 'AIza…', modelHint: 'default: gemini-3.8-flash · or gemini-4-argon', modelPh: 'gemini-3.8-flash', urlLabel: 'Base URL (optional)', urlHint: 'only for a proxy or gateway', urlPh: 'https://generativelanguage.googleapis.com/v1beta' },
  openai: { label: 'OpenAI-compatible', tab: 'OpenAI-compatible', keyHint: 'leave empty for a local server such as Ollama', keyPh: 'sk-…', modelHint: 'the model id your endpoint serves', modelPh: 'e.g. llama3.1, gpt-…', urlLabel: 'Base URL', urlHint: 'https://api.openai.com/v1 · https://openrouter.ai/api/v1 · http://localhost:11434/v1 (Ollama)', urlPh: 'https://api.openai.com/v1' },
};

function AiDetail({ ctx }: { ctx: Ctx }) {
  const cur = ctx.ai || { configured: false };
  const { meta } = useWin();
  const plus = plusTier(meta);
  const link = useLinkQS();
  const [provider, setProvider] = useState<AiProv>((cur.provider as AiProv) || 'anthropic');
  const P = PROVIDERS[provider];
  const [apiKey, setApiKey] = useState(cur.apiKey || '');
  const [model, setModel] = useState(cur.model || '');
  const [baseUrl, setBaseUrl] = useState(cur.baseUrl || '');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<string>) => { setBusy(true); setMsg(null); try { setMsg({ ok: true, text: await fn() }); } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); } };
  const body = { provider, apiKey, model, baseUrl: baseUrl || null };
  // Ask the provider which models this key can use, once the key (or a local server's URL) is in.
  const [models, setModels] = useState<{ list?: { id: string; name: string | null }[]; error?: string; loading?: boolean }>({});
  useEffect(() => {
    if (!apiKey && !(provider === 'openai' && baseUrl)) { setModels({}); return; }
    let live = true;
    setModels((m) => ({ ...m, loading: true }));
    const t = setTimeout(() => {
      api<{ models: { id: string; name: string | null }[] }>('/api/settings/ai/models', { method: 'POST', json: { provider, apiKey, baseUrl: baseUrl || null } })
        .then((r) => { if (live) setModels({ list: r.models }); })
        .catch((e) => { if (live) setModels({ error: (e as Error).message }); });
    }, 500);
    return () => { live = false; clearTimeout(t); };
  }, [provider, apiKey, baseUrl]);
  if (cur.source === 'env') {
    return <Card title="Model"><div className="text-ink2 text-[12.5px]">Set by <span className="mono">OBZERVER_AI_PROVIDER</span>, <span className="mono">OBZERVER_AI_API_KEY</span> and <span className="mono">OBZERVER_AI_MODEL</span>: {cur.provider} · <span className="mono">{cur.model}</span>{cur.baseUrl ? <> · <span className="mono">{cur.baseUrl}</span></> : null}. Change the environment variables to update it.</div></Card>;
  }
  return (
    <>
      <Card title="Model" sub="one model for every project on this server"
        right={cur.configured ? <button className="btn btn-ghost h-7" onClick={() => run(async () => { if (!await confirm('Turn off Ask Obzeri?')) return 'Kept.'; await api('/api/settings/ai', { method: 'PUT', json: null }); ctx.reload(); return 'Turned off.'; })}>Turn off</button> : undefined}>
        <div className="flex flex-col gap-3">
          <div className="seg w-fit">
            {(Object.keys(PROVIDERS) as AiProv[]).map((id) => (
              <button key={id} className={provider === id ? 'on' : ''} onClick={() => { setProvider(id); setModel(''); setBaseUrl(''); }}>{PROVIDERS[id].tab}</button>
            ))}
          </div>
          <div className="grid grid-cols-1 @lg:grid-cols-2 gap-3">
            <Field label="API key" hint={P.keyHint}>
              <Input className="input mono" type="password" autoComplete="off" placeholder={P.keyPh} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            </Field>
            <Field label="Model" hint={models.error ? <span title={models.error}>Couldn't list models ({models.error.slice(0, 60)}{models.error.length > 60 ? '…' : ''}); type the id. {P.modelHint}</span>
              : models.list ? `${models.list.length} models available to this key · ${P.modelHint}` : P.modelHint}>
              <Combobox value={model} onChange={setModel} placeholder={P.modelPh} loading={models.loading}
                options={(models.list ?? []).map((m) => ({ value: m.id, label: m.name }))} />
            </Field>
          </div>
          <Field label={P.urlLabel} hint={P.urlHint}>
            <Input className="input mono" placeholder={P.urlPh} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </Field>
          <div className="flex items-center gap-2">
            <button className="btn" disabled={busy} onClick={() => run(async () => (await api<{ detail: string }>('/api/settings/ai/test', { method: 'POST', json: body })).detail)}><Sparkles size={13} />Test</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => run(async () => { await api('/api/settings/ai', { method: 'PUT', json: body }); ctx.reload(); return 'Saved. Open Ask Obzeri from the top bar (⌘I).'; })}>Save</button>
            {msg && <span className="text-[12.5px]" style={{ color: msg.ok ? '#5fd38a' : '#ff8a8a' }}>{msg.text}</span>}
          </div>
        </div>
      </Card>
      {cur.configured && (
        <Card title={<span className="inline-flex items-center gap-2"><Sparkles size={14} className="text-brand" />When an investigation finds no cause</span>}>
          <div className="flex flex-col gap-2.5 text-[12.5px] text-ink2">
            <div>When the rules end with no cause, the investigation offers <b className="font-semibold text-ink">Let AI keep looking</b>: the model picks up to 6 more checks, each answered from your data, and its conclusion shows only when the checks back it. It runs when someone clicks.</div>
            <div className={`rounded-lg border px-3 py-2.5 flex flex-col gap-1.5 ${plus ? 'border-line' : 'border-[rgba(255,61,127,.25)] bg-[rgba(255,61,127,.04)]'}`}>
              <label className={`inline-flex items-center gap-2 w-fit ${plus ? 'cursor-pointer text-ink' : 'text-mute'}`}><input type="checkbox" checked={plus && !!cur.keepLookingAuto} disabled={busy || !plus}
                onChange={(e) => run(async () => { await api('/api/settings/ai/keep-looking', { method: 'PUT', json: { auto: e.target.checked } }); ctx.reload(); return e.target.checked ? 'It runs on its own when an investigation finds no cause.' : 'It runs only on a click.'; })} />
                Run it on its own when an investigation finds no cause<PlusTag /></label>
              {plus
                ? <div className="text-mute">Opening an investigation with no cause starts it, no click needed. Each run makes a few model calls on this connection, counted in Usage like Ask Obzeri.</div>
                : <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-mute">Part of Obzerver Plus: opening an investigation with no cause starts it, no click needed. The button stays free.<Link className="link inline-flex items-center gap-1" to={link('/settings?tab=plus')}><Gem size={12} />See Obzerver Plus</Link></div>}
            </div>
          </div>
        </Card>
      )}
      <Card title="How answers are built">
        <div className="text-[12.5px] text-ink2 flex flex-col gap-1.5">
          <div>The model never touches the database. It can only call the same read-only tools as the MCP server, against the project you are in, and must finish with a structured answer.</div>
          <div>Before an answer is shown, Obzerver checks it: sources and the time range come from the tool calls that really ran; links to executions, traces and errors are kept only if those ids appeared in tool results; evidence must cite a tool that ran; and confidence is lowered when something did not hold up.</div>
          <div className="text-mute">Privacy: your question and what the tools return (route names, error messages, SQL without values) are sent to the model provider. Use a local model through an OpenAI-compatible server if nothing may leave your network.</div>
        </div>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Settings page summary

/** A compact status row for Settings, linking here. */
export function IntegrationsSummary() {
  const link = useLinkQS();
  const ctx = useCtx();
  if (!ctx.settings || !ctx.trackers) return null;
  const shown = ALL.filter((i) => !i.soon);
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Plug size={14} />Integrations</span>} sub="GitHub, Linear, email, Slack, webhooks and MCP"
      right={<Link className="btn h-7" to={link('/integrations')}>Manage<ChevronRight size={13} /></Link>}>
      <div className="flex flex-wrap gap-2">
        {shown.map((i) => {
          const st = status(i.id, ctx);
          return (
            <Link key={i.id} to={link(`/integrations/${i.id}`)} className="inline-flex items-center gap-2 rounded-lg border border-line px-2.5 py-1.5 hover:border-line2">
              <Mono item={i} size={22} /><span className="text-[12.5px]">{i.name}</span>
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: st.kind === 'good' ? '#5fd38a' : '#82829a' }} />
            </Link>
          );
        })}
      </div>
    </Card>
  );
}
