// Simple mode's AI page (0.30.5): what the app's LLM calls cost, whether they work, where the money goes, and what to do.
import { useNavigate } from 'react-router-dom';
import { Bot, CircleCheck, CircleAlert, OctagonAlert, Moon, ChevronRight, Cpu, Route, User } from 'lucide-react';
import { useApi } from '../../lib/api';
import { useWin, useLinkQS } from '../../lib/ctx';
import { num, time } from '../../lib/format';
import { Spinner, ErrorBox } from '../../components/ui';
import { AskButton, AllGood, Question, RANGE_WORDS, type Tone } from './shared';
import { VitalCard, WhatToDo } from './Home';
import { MonthCard, type AiMonth } from '../../components/LlmMonth';

type Health = 'healthy' | 'attention' | 'broken' | 'idle' | 'no_data';
interface Problem { id: string; tone: Tone; title: string; detail: string; count: number; link?: string; ask?: string }
interface Money { kind: 'model' | 'route' | 'user'; name: string; cost: number; share: number; calls: number; change: number | null }
interface SimpleAi {
  used: boolean; health: Health; headline: string; summary: string;
  vitals: Array<{ id: string; label: string; value: string; note: string; tone: Tone; usual?: string | null }>;
  month: AiMonth;
  timeline: Array<{ t: number; calls: number; failed: number; cost: number }>; bucketMs: number;
  money: Money[]; problems: Problem[]; todo: any[];
}

const HEALTH: Record<Health, { tone: Tone; Icon: typeof CircleCheck }> = {
  healthy: { tone: 'good', Icon: CircleCheck }, attention: { tone: 'warn', Icon: CircleAlert }, broken: { tone: 'bad', Icon: OctagonAlert }, idle: { tone: 'neutral', Icon: Moon }, no_data: { tone: 'neutral', Icon: Bot },
};
const usd = (v: number) => (v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : v >= 0.01 ? `$${v.toFixed(2)}` : v > 0 ? '< $0.01' : '$0');

export default function SimpleAiPage() {
  const win = useWin();
  const { data, error } = useApi<SimpleAi>(`/api/simple/ai${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const h = HEALTH[data.health];
  return (
    <div className="@container flex flex-col gap-5">
      <section className={`card tone-${h.tone} p-6 grid grid-cols-1 @4xl:grid-cols-[1fr_420px] gap-6`} style={{ borderColor: 'var(--tone-line)', background: 'linear-gradient(135deg, var(--tone-bg), transparent 55%), var(--color-panel)' }}>
        <div className="flex flex-col gap-4 min-w-0">
          <div className="text-[11.5px] uppercase tracking-wider font-semibold text-mute">Is my AI working?</div>
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-full flex items-center justify-center shrink-0" style={{ background: 'var(--tone-bg)', border: '1px solid var(--tone-line)' }}><h.Icon size={28} style={{ color: 'var(--tone)' }} /></div>
            <div className="min-w-0">
              <h1 className="text-[26px] font-semibold tracking-tight leading-tight">{data.headline}</h1>
              <p className="text-ink2 text-[14px] mt-1 leading-relaxed">{data.summary}</p>
            </div>
          </div>
          <CostStrip points={data.timeline} bucketMs={data.bucketMs} label={RANGE_WORDS[win.range] || 'this period'} />
        </div>
        {data.vitals.length > 0 && <div className="grid grid-cols-2 @2xl:@max-4xl:grid-cols-4 gap-3 content-start">{data.vitals.map((v) => <VitalCard key={v.id} v={v as any} />)}</div>}
      </section>
      {data.used && (
        <div className="grid grid-cols-1 @4xl:grid-cols-5 gap-5 items-start">
          <div className="@4xl:col-span-3 flex flex-col gap-5">
            <Wrong items={data.problems} />
            <WhereMoney items={data.money} />
          </div>
          <div className="@4xl:col-span-2 flex flex-col gap-5">
            <MonthCard m={data.month} onSaved={() => win.refresh()} />
            <WhatToDo items={data.todo} />
          </div>
        </div>
      )}
    </div>
  );
}

/** One bar per moment: height is what it cost, red where calls failed. */
function CostStrip({ points, bucketMs, label }: { points: SimpleAi['timeline']; bucketMs: number; label: string }) {
  if (!points.length) return null;
  const byCost = points.some((p) => p.cost > 0);
  const val = (p: SimpleAi['timeline'][number]) => (byCost ? p.cost : p.calls);
  const max = Math.max(1e-9, ...points.map(val));
  const span = points.length * bucketMs;
  return (
    <div>
      <div className="flex items-end gap-[2px] h-[54px]">
        {points.map((p) => (
          <div key={p.t} className="flex-1 rounded-[3px] min-w-[2px] hover:opacity-80" style={{ height: `${Math.max(6, (val(p) / max) * 100)}%`, background: !p.calls ? '#2a2a35' : p.failed / p.calls >= 0.05 ? '#e05252' : p.failed / p.calls >= 0.01 ? '#e8a92a' : '#8b7bff' }}
            title={`${time(p.t, span > 86400e3)} · ${num(p.calls)} calls${byCost ? ` · ${usd(p.cost)}` : ''}${p.failed ? ` · ${num(p.failed)} failed` : ''}`} />
        ))}
      </div>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[11px] text-mute mt-1.5">
        <span className="whitespace-nowrap">{byCost ? 'What it cost, ' : 'Calls, '}{label}</span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 whitespace-nowrap">
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#8b7bff]" />fine</span>
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#e8a92a]" />some failed</span>
          <span className="flex items-center gap-1"><i className="w-2 h-2 rounded-sm inline-block bg-[#e05252]" />many failed</span>
          <span>now</span>
        </span>
      </div>
    </div>
  );
}

function Wrong({ items }: { items: Problem[] }) {
  const nav = useNavigate();
  const link = useLinkQS();
  return (
    <Question title="What's wrong?" n={items.length}>
      {items.length === 0 ? <AllGood title="Nothing to worry about">Calls are answered, quick, and the cost is steady.</AllGood> : (
        <div className="flex flex-col -mx-1.5">
          {items.map((p) => {
            const Icon = p.tone === 'bad' ? OctagonAlert : CircleAlert;
            return (
              <div key={p.id} className={`tone-${p.tone} group flex items-start gap-3 rounded-xl px-3.5 py-3 border border-transparent ${p.link ? 'cursor-pointer hover:bg-[#181821] hover:border-line' : ''}`} onClick={() => p.link && nav(link(p.link))}>
                <div className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style={{ background: 'var(--tone-bg)' }}><Icon size={17} style={{ color: 'var(--tone)' }} /></div>
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[13.5px]">{p.title}</div>
                  <div className="text-ink2 text-[12.5px] mt-0.5 leading-relaxed break-words">{p.detail}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0 opacity-70 group-hover:opacity-100">
                  {p.ask && <AskButton question={p.ask} label="Ask" />}
                  {p.link && <ChevronRight size={16} className="text-mute" />}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Question>
  );
}

const KIND: Record<Money['kind'], { label: string; Icon: typeof Cpu }> = { model: { label: 'Models', Icon: Cpu }, route: { label: 'Pages and jobs', Icon: Route }, user: { label: 'Users', Icon: User } };

function WhereMoney({ items }: { items: Money[] }) {
  if (!items.length) return null;
  const groups = (['model', 'route', 'user'] as const).map((k) => [k, items.filter((m) => m.kind === k)] as const).filter(([, v]) => v.length);
  return (
    <Question title="Where does the money go?" right={<AskButton question="How can I cut my LLM costs?" label="How to spend less?" />}>
      <div className="flex flex-col gap-4">
        {groups.map(([k, rows]) => {
          const K = KIND[k];
          return (
            <div key={k} className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5 text-[11.5px] uppercase tracking-wider text-mute font-semibold"><K.Icon size={12} />{K.label}</div>
              {rows.map((m) => (
                <div key={m.name} className="flex flex-col gap-1">
                  <div className="flex items-baseline gap-2 text-[13px]">
                    <span className={`min-w-0 truncate ${k === 'model' ? 'mono text-[12.5px]' : ''}`} title={m.name}>{m.name}</span>
                    <span className="flex-1" />
                    {m.change != null && Math.abs(m.change) >= 0.25 && <span className="text-[11.5px]" style={{ color: m.change > 0 ? '#e8a92a' : '#5fd38a' }}>{m.change > 0 ? '+' : '−'}{Math.round(Math.abs(m.change) * 100)}%</span>}
                    <span className="tabular-nums font-medium">{usd(m.cost)}</span>
                    <span className="tabular-nums text-mute text-[12px] w-[38px] text-right">{Math.round(m.share * 100)}%</span>
                  </div>
                  <div className="h-[6px] rounded-full bg-[#1d1d27] overflow-hidden"><div className="h-full rounded-full" style={{ width: `${Math.max(1.5, m.share * 100)}%`, background: '#8b7bff' }} /></div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </Question>
  );
}

