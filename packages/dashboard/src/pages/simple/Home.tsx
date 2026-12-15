import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CircleCheck, CircleAlert, OctagonAlert, Moon, ShieldAlert, PowerOff, Bug, Route, Workflow, Bell, Rocket, TrendingUp, Gauge, Activity,
  ChevronRight, ChevronDown, Sparkles, ArrowUp, Wand2,
  Radar, Hourglass, Bot,
} from 'lucide-react';
import { Roll } from '../../components/Roll';
import { api, useApi } from '../../lib/api';
import { useWin, useLinkQS } from '../../lib/ctx';
import { askObzeri } from '../../lib/mode';
import { num, time } from '../../lib/format';
import { Spinner, ErrorBox, CopyButton } from '../../components/ui';
import { Onboarding } from '../Overview';
import { AskButton, AllGood, Question, agoText, RANGE_WORDS, TONE_ICON, type Tone } from './shared';
import { Input } from '../../components/form';

type Health = 'healthy' | 'attention' | 'broken' | 'idle' | 'no_data';
interface Vital { id: string; label: string; value: string; note: string; tone: Tone; usual?: string | null }
interface Finding { id: string; kind: string; tone: Tone; title: string; detail: string; ts?: number | null; link?: string; ask?: string; count?: number; users?: number; isNew?: boolean; executionId?: number | null; badge?: { text: string; tone: 'good' | 'bad' | 'neutral' } }
interface Todo { id: string; urgency: 'now' | 'soon' | 'later'; title: string; why: string; steps: string[]; link?: string; linkLabel?: string; ask?: string; executionId?: number | null }
interface SimpleHome {
  health: Health; headline: string; summary: string; vitals: Vital[]; timeline: Array<{ t: number; count: number; failed: number }>; bucketMs: number;
  broke: Finding[]; changed: Finding[]; usualBasis: string | null; todo: Todo[]; ahead?: Finding[]; ai?: { calls: number; failed: number; cost: number | null; tone: Tone; note: string } | null; suggestions: string[]; apps: Array<{ id: string; lastSeen: number; reporting: boolean }>;
}

const HEALTH: Record<Health, { tone: Tone; Icon: typeof CircleCheck }> = {
  healthy: { tone: 'good', Icon: CircleCheck }, attention: { tone: 'warn', Icon: CircleAlert }, broken: { tone: 'bad', Icon: OctagonAlert },
  idle: { tone: 'neutral', Icon: Moon }, no_data: { tone: 'neutral', Icon: Moon },
};

const KIND_ICON: Record<string, typeof Bug> = {
  secret: ShieldAlert, silent: PowerOff, error: Bug, endpoint: Route, jobs: Workflow, alert: Bell, release: Rocket,
  new_errors: Bug, traffic: TrendingUp, speed: Gauge, failures: Activity, anomaly: Radar, forecast: Hourglass,
};

export default function SimpleHome() {
  const win = useWin();
  const { data, error } = useApi<SimpleHome>(`/api/simple${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  if (data.health === 'no_data') return <Onboarding simple />;
  return (
    <div className="@container flex flex-col gap-5">
      <Hero d={data} />
      <div className="grid grid-cols-1 @4xl:grid-cols-5 gap-5 items-start">
        <div className="@4xl:col-span-3 flex flex-col gap-5">
          <WhatBroke items={data.broke} />
          {!!data.ahead?.length && <HeadsUp items={data.ahead} />}
          <WhatChanged items={data.changed} basis={data.usualBasis} />
        </div>
        <div className="@4xl:col-span-2 flex flex-col gap-5">
          <WhatToDo items={data.todo} />
          <AskCard suggestions={data.suggestions} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- is my app healthy?

function Hero({ d }: { d: SimpleHome }) {
  const win = useWin();
  const h = HEALTH[d.health];
  return (
    <section className={`card tone-${h.tone} p-6 grid grid-cols-1 @4xl:grid-cols-[1fr_420px] gap-6`} style={{ borderColor: 'var(--tone-line)', background: 'linear-gradient(135deg, var(--tone-bg), transparent 55%), var(--color-panel)' }}>
      <div className="flex flex-col gap-4 min-w-0">
        <div className="text-[11.5px] uppercase tracking-wider font-semibold text-mute">Is my app healthy?</div>
        <div className="flex items-center gap-4">
          <div className={`w-14 h-14 rounded-full flex items-center justify-center shrink-0 ${d.health === 'healthy' ? 'health-orb' : ''}`} style={{ background: 'var(--tone-bg)', border: '1px solid var(--tone-line)' }}>
            <h.Icon size={28} style={{ color: 'var(--tone)' }} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[26px] font-semibold tracking-tight leading-tight">{d.headline}</h1>
            <p className="text-ink2 text-[14px] mt-1 leading-relaxed">{d.summary}</p>
          </div>
        </div>
        <HealthStrip points={d.timeline} bucketMs={d.bucketMs} label={RANGE_WORDS[win.range] || 'this period'} />
      </div>
      <div className="grid grid-cols-2 @2xl:@max-4xl:grid-cols-4 gap-3 content-start">
        {d.vitals.map((v) => <VitalCard key={v.id} v={v} />)}
        {d.ai && <AiTile a={d.ai} />}
      </div>
    </section>
  );
}

export function VitalCard({ v }: { v: Vital }) {
  const Icon = TONE_ICON[v.tone];
  return (
    <div className={`rise tone-${v.tone} rounded-xl border border-line bg-[#111118] px-3.5 py-3 min-w-0`}>
      <div className="flex items-center gap-1.5 text-[12px] text-ink2 font-medium"><Icon size={13} style={{ color: 'var(--tone)' }} />{v.label}</div>
      <div className="text-[22px] font-semibold tracking-tight mt-1 tabular-nums" style={{ color: v.tone === 'bad' || v.tone === 'warn' ? 'var(--tone)' : undefined }}><Roll text={String(v.value)} /></div>
      <div className="text-[11.5px] text-mute leading-snug mt-0.5">{v.note}</div>
      {v.usual && <div className="text-[11.5px] text-ink2 mt-1">{v.usual}</div>}
    </div>
  );
}

/** 0.30.5: the AI calls in one line, opening the AI page. */
function AiTile({ a }: { a: NonNullable<SimpleHome['ai']> }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const Icon = TONE_ICON[a.tone];
  const cost = a.cost == null ? null : a.cost >= 100 ? `$${Math.round(a.cost).toLocaleString('en-US')}` : a.cost >= 0.01 ? `$${a.cost.toFixed(2)}` : a.cost > 0 ? '< $0.01' : '$0';
  return (
    <button type="button" onClick={() => nav(link('/llm'))} className={`rise tone-${a.tone} col-span-2 @2xl:@max-4xl:col-span-4 group text-left rounded-xl border border-line hover:border-line2 bg-[#111118] px-3.5 py-2.5 flex items-center gap-3 min-w-0`}>
      <Bot size={16} className="text-[#8b7bff] shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[12px] text-ink2 font-medium"><Icon size={13} style={{ color: 'var(--tone)' }} />{a.note}</div>
        <div className="text-[13.5px] mt-0.5 tabular-nums"><b className="font-semibold">{num(a.calls)}</b> <span className="text-ink2">AI calls</span>{a.failed > 0 && <> · <b className="font-semibold" style={{ color: 'var(--tone)' }}>{num(a.failed)}</b> <span className="text-ink2">failed</span></>}{cost && <> · <b className="font-semibold">{cost}</b></>}</div>
      </div>
      <ChevronRight size={15} className="text-mute group-hover:text-ink shrink-0" />
    </button>
  );
}

/** One bar per moment: height is traffic, colour is how much of it failed. */
function HealthStrip({ points, bucketMs, label }: { points: SimpleHome['timeline']; bucketMs: number; label: string }) {
  if (!points.length) return null;
  const max = Math.max(1, ...points.map((p) => p.count));
  const color = (p: { count: number; failed: number }) => (!p.count ? '#2a2a35' : p.failed / p.count >= 0.05 ? '#e05252' : p.failed / p.count >= 0.01 ? '#e8a92a' : '#36b56a');
  const span = points.length * bucketMs;
  return (
    <div>
      <div className="flex items-end gap-[2px] h-[54px]">
        {points.map((p) => (
          <div key={p.t} className="flex-1 rounded-[3px] min-w-[2px] hover:opacity-80" style={{ height: `${Math.max(8, (p.count / max) * 100)}%`, background: color(p) }}
            title={`${time(p.t, span > 86400e3)} · ${num(p.count)} requests${p.failed ? ` · ${num(p.failed)} failed` : ''}`} />
        ))}
      </div>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[11px] text-mute mt-1.5">
        <span className="whitespace-nowrap">{label.charAt(0).toUpperCase() + label.slice(1)}</span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 whitespace-nowrap">
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#36b56a]" />fine</span>
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#e8a92a]" />some failures</span>
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#e05252]" />many failures</span>
          <span>now</span>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- what broke? what changed?

function FindingRow({ f, timeline }: { f: Finding; timeline?: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const Icon = KIND_ICON[f.kind] || Bug;
  return (
    <div className={`tone-${f.tone} group flex items-start gap-3 rounded-xl px-3.5 py-3 border border-transparent ${f.link ? 'cursor-pointer hover:bg-[#181821] hover:border-line' : ''}`} onClick={() => f.link && nav(link(f.link))}>
      <div className={`${timeline ? 'w-8 h-8' : 'w-9 h-9'} rounded-lg flex items-center justify-center shrink-0`} style={{ background: 'var(--tone-bg)' }}><Icon size={timeline ? 15 : 17} style={{ color: 'var(--tone)' }} /></div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-medium text-[13.5px]">{f.title}</span>
          {f.isNew && <span className="text-[10.5px] font-semibold px-1.5 py-px rounded-full" style={{ color: 'var(--tone)', background: 'var(--tone-bg)' }}>NEW</span>}
          {f.badge && <span className="text-[11px] font-medium px-1.5 py-px rounded-full" style={{ color: f.badge.tone === 'good' ? '#5fd38a' : f.badge.tone === 'bad' ? '#ff8a8a' : '#7fb6ff', background: f.badge.tone === 'good' ? 'rgba(95,211,138,.12)' : f.badge.tone === 'bad' ? 'rgba(255,138,138,.12)' : 'rgba(127,182,255,.12)' }}>{f.badge.tone === 'good' ? '✓ ' : ''}{f.badge.text}</span>}
        </div>
        <div className="text-ink2 text-[12.5px] mt-0.5 leading-relaxed break-words">{f.detail}</div>
        {f.ts && <div className="text-mute text-[11.5px] mt-1">{timeline ? agoText(f.ts) : `last seen ${agoText(f.ts)}`}</div>}
      </div>
      <div className="flex items-center gap-1 shrink-0 opacity-70 group-hover:opacity-100">
        {f.ask && <AskButton question={f.ask} label="Ask" />}
        {f.link && <ChevronRight size={16} className="text-mute" />}
      </div>
    </div>
  );
}

function WhatBroke({ items }: { items: Finding[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 5);
  return (
    <Question title="What broke?" n={items.length}>
      {items.length === 0 ? <AllGood title="Nothing is broken">No crashes, failing pages, leaks or firing alerts in this period.</AllGood> : (
        <div className="flex flex-col -mx-1.5">
          {shown.map((f) => <FindingRow key={f.id} f={f} />)}
          {items.length > 5 && <button className="btn btn-ghost self-start ml-1.5 mt-1" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show ${items.length - 5} more`}</button>}
        </div>
      )}
    </Question>
  );
}

// 0.30.0: what will run out if nothing changes (forecasts). Not broken yet, so its own question.
function HeadsUp({ items }: { items: Finding[] }) {
  return (
    <Question title="What's about to run out?" n={items.length}>
      <div className="flex flex-col -mx-1.5">{items.map((f) => <FindingRow key={f.id} f={f} timeline />)}</div>
    </Question>
  );
}

function WhatChanged({ items, basis }: { items: Finding[]; basis: string | null }) {
  return (
    <Question title="What changed?" n={items.length} right={basis ? <span className="text-[11.5px] text-mute" title={`Compared with ${basis}`}>vs a normal {basis.includes('week') ? 'week' : 'day'}</span> : null}>
      {items.length === 0 ? (
        <div className="text-ink2 text-[13px] px-1">Nothing new: no deploys, no new kinds of errors, and traffic and speed look {basis ? 'like they usually do at this time' : 'steady'}.</div>
      ) : (
        <div className="flex flex-col -mx-1.5">{items.map((f) => <FindingRow key={f.id} f={f} timeline />)}</div>
      )}
    </Question>
  );
}

// ---------------------------------------------------------------- what should I do?

const URGENCY: Record<Todo['urgency'], { label: string; tone: Tone }> = { now: { label: 'Do now', tone: 'bad' }, soon: { label: 'Soon', tone: 'warn' }, later: { label: 'When you can', tone: 'neutral' } };

export function WhatToDo({ items }: { items: Todo[] }) {
  const [open, setOpen] = useState<string | null>(items[0]?.id ?? null);
  return (
    <Question title="What should I do?" n={items.length}>
      {items.length === 0 ? <AllGood title="Nothing to do right now">Go build something. We will tell you when that changes.</AllGood> : (
        <ol className="flex flex-col gap-2">
          {items.map((t, i) => <TodoItem key={t.id} t={t} n={i + 1} open={open === t.id} onToggle={() => setOpen(open === t.id ? null : t.id)} />)}
        </ol>
      )}
    </Question>
  );
}

function TodoItem({ t, n, open, onToggle }: { t: Todo; n: number; open: boolean; onToggle: () => void }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const u = URGENCY[t.urgency];
  return (
    <li className={`tone-${u.tone} rounded-xl border bg-[#111118] ${open ? 'border-line2' : 'border-line'}`}>
      <button className="w-full flex items-start gap-3 px-3.5 py-3 text-left" onClick={onToggle} aria-expanded={open}>
        <span className="w-6 h-6 rounded-full flex items-center justify-center text-[12px] font-semibold shrink-0 mt-px" style={{ background: 'var(--tone-bg)', color: 'var(--tone)' }}>{n}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 flex-wrap"><span className="font-medium text-[13.5px]">{t.title}</span><span className="text-[10.5px] font-semibold uppercase tracking-wide" style={{ color: 'var(--tone)' }}>{u.label}</span></span>
          {!open && <span className="block text-mute text-[12px] truncate mt-0.5">{t.why}</span>}
        </span>
        {open ? <ChevronDown size={15} className="text-mute mt-1" /> : <ChevronRight size={15} className="text-mute mt-1" />}
      </button>
      {open && (
        <div className="px-3.5 pb-3.5 pl-[50px] flex flex-col gap-3">
          <div className="text-ink2 text-[12.5px] leading-relaxed">{t.why}</div>
          {t.steps.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {t.steps.map((s, i) => <li key={i} className="flex gap-2 text-[12.5px]"><span className="text-mute tabular-nums">{i + 1}.</span><span>{s}</span></li>)}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {t.executionId && (
              <CopyButton className="btn btn-primary h-8" label="Copy fix prompt" text={async () => (await api<{ prompt: string }>(`/api/executions/${t.executionId}/prompt`)).prompt} />
            )}
            {t.link && <button className={`btn h-8 ${t.executionId ? '' : 'btn-primary'}`} onClick={() => nav(link(t.link!))}>{t.linkLabel || 'Open'}<ChevronRight size={13} /></button>}
            {t.ask && <AskButton question={t.ask} className="btn h-8" />}
          </div>
          {t.executionId && <div className="text-[11.5px] text-mute flex items-center gap-1.5"><Wand2 size={12} />The prompt has the error, the code around it and what happened, ready for Cursor, Claude Code or Copilot.</div>}
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- ask Obzeri

function AskCard({ suggestions }: { suggestions: string[] }) {
  const [q, setQ] = useState('');
  return (
    <Question title="Ask Obzeri">
      <form className="relative" onSubmit={(e) => { e.preventDefault(); if (q.trim()) { askObzeri(q.trim()); setQ(''); } }}>
        <Sparkles size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-brand" />
        <Input dir="auto" className="input w-full h-11 pl-9 pr-[72px] text-[13.5px] rounded-xl" clearClassName="right-11" placeholder="Ask anything about your app…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="absolute right-1.5 top-1/2 -translate-y-1/2 btn btn-primary h-8 w-8 !p-0 justify-center rounded-lg" disabled={!q.trim()} title="Ask"><ArrowUp size={15} /></button>
      </form>
      <div className="flex flex-wrap gap-1.5">
        {suggestions.map((s) => (
          <button key={s} className="text-left rounded-full border border-line hover:border-line2 hover:bg-panel2 px-3 py-1.5 text-[12px] text-ink2 hover:text-ink max-w-full truncate" title={s} onClick={() => askObzeri(s)}>{s}</button>
        ))}
      </div>
      <div className="text-[11.5px] text-mute">Plain answers from your app's own data, in any language.</div>
    </Question>
  );
}
