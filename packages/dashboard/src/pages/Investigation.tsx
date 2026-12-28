// 0.26.0: the incident investigation of an anomaly group (server: investigation.ts). The verdict first, then the six
// checks, the hypotheses (validated, ruled out, inconclusive), the suspect with its code, and the numbered evidence
// they all cite. "Copy investigation for AI" hands all of it to a coding agent as Markdown.
import { useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, CircleDashed, CircleSlash, Microscope, ShieldAlert, Sparkles, XCircle, HelpCircle, Bot, FileCode2, Globe, Database, ArrowRight } from 'lucide-react';
import { useApi } from '../lib/api';
import { useLinkQS } from '../lib/ctx';
import { num, time } from '../lib/format';
import { askObzeri } from '../lib/mode';
import { Card, CopyButton, ErrorBox, PageHeader, Spinner, StateTag } from '../components/ui';
import { EvidenceView, type Evidence } from '../components/Investigate';
import { FixWithAi } from '../components/FixWithAi';
import { KeepLookingCard, type KeepLookingInfo } from '../components/KeepLooking';

type HypState = 'validated' | 'invalidated' | 'inconclusive';
interface Hypothesis { kind: string; title: string; state: HypState; why: string; facts: string[] }
interface Check { step: number; label: string; state: 'found' | 'clear' | 'no_data'; text: string; facts: string[] }
interface Suspect {
  kind: 'frame' | 'step'; fn: string | null; file: string | null; line: number | null; context: { start: number; lines: string[] } | null;
  step: { route: string; name: string; kind: string; addedMs: number } | null; error: { class: string | null; message: string | null; fingerprint: string } | null;
  failing: { n: number; of: number }; firstSeen: number | null; firstVersion: string | null; confidence: 'high' | 'medium' | 'low'; why: string; fact: string;
}
interface Dependency { host: string; service: string; calls: { before: number; during: number }; failed: { before: number; during: number }; msPerCall: { before: number; during: number }; changed: boolean; fact?: string }
interface DatabaseCheck {
  servers: Array<{ id: string; name: string; waitMsPerMin: { before: number; during: number }; topWait: string | null; changed: boolean; fact?: string }>;
  blocking: Array<{ server: string; ts: number; blocked: number; waitMaxMs: number; statement: string | null; fact: string }>;
  deadlocks: Array<{ server: string; ts: number; title: string | null; fact: string }>;
}
export interface InvestigationData {
  groupId: number; title: string; computed: number; summary: string; state: 'explained' | 'partly' | 'unexplained';
  checks: Check[]; hypotheses: Hypothesis[]; dependencies: Dependency[]; database: DatabaseCheck; suspect: Suspect | null;
  evidence: Evidence & { group: { state: 'open' | 'closed'; services: string[] } }; markdown: string; keepLooking?: KeepLookingInfo;
  /** 0.26.1: the Fix with AI prompt, when the suspect is specific enough. */
  fixPrompt: string | null;
  /** 0.26.2: text addressed to an AI, and whether it is in the suspect itself (then no Fix with AI). */
  injection: Array<{ kind: string; at: string; excerpt: string }>;
  fixBlocked: boolean;
  /** 0.31.2: the questions that followed the strongest finding, when the seven checks left no clear cause. */
  deeper?: Deeper;
}
export interface DeepStep { id: string; after: string | null; question: string; answer: string; state: 'found' | 'clear' | 'no_data'; facts: string[]; link?: string }
export interface Deeper { ran: boolean; why: string; steps: DeepStep[]; conclusion: { text: string; confidence: 'high' | 'medium' } | null; ruledOut: string[] }

const STATE = {
  explained: { kind: 'good' as const, text: 'Explained' },
  partly: { kind: 'warn' as const, text: 'Partly explained' },
  unexplained: { kind: 'neutral' as const, text: 'Not explained yet' },
};
const HYP: Record<HypState, { text: string; color: string; Icon: typeof CheckCircle2 }> = {
  validated: { text: 'Validated', color: '#5fd38a', Icon: CheckCircle2 },
  inconclusive: { text: 'Inconclusive', color: '#f0b45a', Icon: HelpCircle },
  invalidated: { text: 'Ruled out', color: 'var(--color-mute)', Icon: XCircle },
};
const CHECK = {
  found: { color: 'var(--color-brand)', Icon: CheckCircle2, text: 'found' },
  clear: { color: '#5fd38a', Icon: CircleSlash, text: 'nothing unusual' },
  no_data: { color: 'var(--color-mute)', Icon: CircleDashed, text: 'no data' },
};
const fmt = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ms`);
const pct = (v: number) => `${Math.round(v * 100)}%`;

function Facts({ ids }: { ids: string[] }) {
  if (!ids.length) return null;
  return <span className="mono text-[11px] text-mute ml-1.5">{ids.join(' ')}</span>;
}

export default function InvestigationPage() {
  const { id } = useParams();
  const { data, error } = useApi<InvestigationData>(`/api/anomalies/groups/${id}/investigation`, [id]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const st = STATE[data.state];
  const w = data.evidence.window;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Microscope size={18} className="text-brand" />} title={data.title}
        sub={<span>Investigation · {time(w.from)} → {data.evidence.group.state === 'open' ? 'now, still unusual' : time(w.to)} · {data.evidence.group.services.join(', ')}</span>}
        right={<>
          <CopyButton className="btn h-8" label="Copy investigation for AI" icon={<Bot size={13} />} text={data.markdown} />
          <button type="button" className="btn h-8" onClick={() => askObzeri(`Explain investigation ${data.groupId}: which hypothesis is right, what supports it, and what should I check or change first?`, data.title)}><Sparkles size={13} />Ask Obzeri</button>
        </>} />

      {/* The verdict. */}
      <section className="card p-4 flex items-start gap-3" style={{ borderColor: data.state === 'explained' ? 'color-mix(in srgb, #5fd38a 35%, transparent)' : undefined }}>
        <StateTag kind={st.kind}>{st.text}</StateTag>
        <div className="text-[14.5px] leading-snug text-ink">{data.summary}</div>
      </section>

      {data.injection.length > 0 && (
        <section role="alert" className="card px-4 py-3 flex items-start gap-3 text-[12.5px]" style={{ borderColor: 'color-mix(in srgb, #f0b45a 45%, transparent)' }}>
          <ShieldAlert size={16} className="text-warn shrink-0 mt-[1px]" />
          <div className="flex flex-col gap-1">
            <div className="text-ink"><b className="font-semibold">Text addressed to an AI</b> is in this incident's data. Obzerver hands it to AI as data and tells it not to follow it{data.fixBlocked ? ', and offers no Fix with AI' : ''}. It may be an attack through your app's inputs.</div>
            {data.injection.slice(0, 3).map((x, i) => <div key={i} className="text-mute"><span className="text-ink2">{x.at}</span>{x.excerpt ? <>: <span className="mono text-[11.5px]">“{x.excerpt}”</span></> : ' (hidden characters)'}</div>)}
          </div>
        </section>
      )}

      {/* 0.31.2: the path that led to the answer, right under it. */}
      {data.deeper?.ran && data.deeper.steps.length > 0 && <DeeperCard d={data.deeper} />}
      {/* 0.31.5: when the rules end with no cause, AI may pick more checks (on a click, or on its own if set). */}
      {data.keepLooking && <KeepLookingCard groupId={Number(id)} info={data.keepLooking} />}

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] gap-4 items-start">
        <Card title="Seven checks" sub="always run first, each computed from the data">
          <ol className="flex flex-col">
            {data.checks.map((c) => {
              const s = CHECK[c.state];
              return (
                <li key={c.step} className="flex gap-3 py-2 border-t border-line first:border-t-0">
                  <span className="w-5 h-5 rounded-full border border-line2 text-[11px] text-mute grid place-items-center shrink-0 mt-[1px] tabular-nums">{c.step}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[12.5px]"><span className="font-medium">{c.label}</span>
                      <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: s.color }}><s.Icon size={12} />{s.text}</span></div>
                    <div className="text-[12.5px] text-ink2 mt-0.5">{c.text}<Facts ids={c.facts.slice(0, 6)} /></div>
                  </div>
                </li>
              );
            })}
          </ol>
        </Card>

        <Card title="Hypotheses" sub="what could explain it, and what the data says">
          <ul className="flex flex-col gap-2">
            {[...data.hypotheses].sort((a, b) => ['validated', 'inconclusive', 'invalidated'].indexOf(a.state) - ['validated', 'inconclusive', 'invalidated'].indexOf(b.state)).map((h) => {
              const s = HYP[h.state];
              return (
                <li key={h.kind} className={`rounded-lg border border-line px-3 py-2 ${h.state === 'invalidated' ? 'opacity-70' : ''}`}>
                  <div className="flex items-center gap-2 text-[13px]">
                    <s.Icon size={14} style={{ color: s.color }} />
                    <span className={`font-medium ${h.state === 'invalidated' ? 'text-ink2' : ''}`}>{h.title}</span>
                    <span className="ml-auto text-[11.5px] font-medium" style={{ color: s.color }}>{s.text}</span>
                  </div>
                  <div className="text-[12.5px] text-ink2 mt-1 pl-[22px]">{h.why}<Facts ids={h.facts.slice(0, 6)} /></div>
                </li>
              );
            })}
          </ul>
        </Card>
      </div>

      {data.suspect && <SuspectCard s={data.suspect} fixPrompt={data.fixPrompt} blocked={data.fixBlocked} />}
      {data.dependencies.length > 0 && <DependenciesCard deps={data.dependencies} w={w} />}
      {(data.database.servers.length > 0 || data.database.blocking.length > 0 || data.database.deadlocks.length > 0) && <DatabaseCard d={data.database} />}

      <section className="card overflow-hidden">
        <EvidenceView groupId={data.groupId} data={data.evidence} ask={false} />
      </section>
    </div>
  );
}

/**
 * 0.31.2: the path the investigation took past the seven checks. Each question sits under the answer that asked it,
 * so the page reads top to bottom: "lock waits grew" → "session 58 held them" → "POST /reports/export" → "4× as often".
 */
export function DeeperCard({ d, title = 'Went deeper' }: { d: Deeper; title?: string }) {
  const link = useLinkQS();
  const nav = useNavigate();
  const depth = (s: DeepStep): number => { let n = 0, cur = s; while (cur.after) { const p = d.steps.find((x) => x.id === cur.after); if (!p) break; n++; cur = p; } return n; };
  const ICON = { found: { Icon: ArrowRight, color: 'var(--color-brand)' }, clear: { Icon: CircleSlash, color: '#5fd38a' }, no_data: { Icon: CircleDashed, color: 'var(--color-mute)' } };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Microscope size={14} className="text-brand" />{title}</span>} sub={d.why}>
      <ol className="flex flex-col">
        {d.steps.map((s) => {
          const k = ICON[s.state];
          const lvl = depth(s);
          return (
            <li key={s.id} className="relative flex gap-3 py-2" style={{ paddingLeft: lvl * 22 }}>
              {lvl > 0 && <span aria-hidden className="absolute top-0 h-[18px] border-l border-b border-line2 rounded-bl-md" style={{ left: (lvl - 1) * 22 + 9, width: 11 }} />}
              <span className="w-5 h-5 rounded-full grid place-items-center shrink-0 mt-[1px]" style={{ background: s.state === 'found' ? 'color-mix(in srgb, var(--color-brand) 14%, transparent)' : 'transparent', border: '1px solid var(--color-line2)' }}><k.Icon size={11} style={{ color: k.color }} /></span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-ink">{s.question}</div>
                <div className={`text-[12.5px] mt-0.5 ${s.state === 'no_data' ? 'text-mute' : 'text-ink2'}`}>{s.answer}<Facts ids={s.facts} />
                  {s.link && <button type="button" className="link text-[12px] ml-2 inline-flex items-center gap-0.5" onClick={() => nav(link(s.link!))}>Open<ArrowRight size={11} /></button>}</div>
              </div>
            </li>
          );
        })}
      </ol>
      {d.conclusion ? (
        <div className="mt-2 rounded-lg px-3 py-2.5 text-[13px] flex items-start gap-2" style={{ background: d.conclusion.confidence === 'high' ? 'color-mix(in srgb, #5fd38a 9%, transparent)' : 'color-mix(in srgb, #f0b45a 9%, transparent)', border: `1px solid color-mix(in srgb, ${d.conclusion.confidence === 'high' ? '#5fd38a' : '#f0b45a'} 30%, transparent)` }}>
          <CheckCircle2 size={14} className="shrink-0 mt-[2px]" style={{ color: d.conclusion.confidence === 'high' ? '#5fd38a' : '#f0b45a' }} />
          <span><b className="font-semibold">{d.conclusion.confidence === 'high' ? 'Found' : 'Likely'}:</b> {d.conclusion.text}</span>
        </div>
      ) : <div className="mt-2 text-[12.5px] text-mute">No deeper cause found. Nothing was guessed: what the questions could not answer is marked “no data”.</div>}
      {d.ruledOut.length > 0 && <div className="mt-2 text-[12px] text-mute">Ruled out on the way: {d.ruledOut.join(', ')}.</div>}
    </Card>
  );
}

function SuspectCard({ s, fixPrompt, blocked }: { s: Suspect; fixPrompt: string | null; blocked: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const conf = { high: { kind: 'good' as const, t: 'High confidence' }, medium: { kind: 'warn' as const, t: 'Medium confidence' }, low: { kind: 'neutral' as const, t: 'Low confidence' } }[s.confidence];
  return (
    <Card title={<span className="inline-flex items-center gap-2"><FileCode2 size={14} className="text-brand" />The suspect<span className="mono text-[11px] text-mute font-normal">{s.fact}</span></span>}
      right={<StateTag kind={conf.kind}>{conf.t}</StateTag>}>
      <div className="flex flex-col gap-3" id="suspect">
        {s.kind === 'frame' ? (
          <>
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="mono text-[13.5px] text-ink">{s.file}:{s.line}</span>
              {s.fn && <span className="mono text-[12.5px] text-ink2">{s.fn}()</span>}
            </div>
            <div className="text-[12.5px] text-mute -mt-1.5">{s.why}.</div>
            {s.context && (
              <pre className="mono text-[12px] leading-[1.55] rounded-lg border border-line bg-[#0f0f14] py-2 overflow-x-auto">
                {s.context.lines.map((ln, i) => {
                  const n = s.context!.start + i, hot = n === s.line;
                  return (
                    <div key={n} className={`flex ${hot ? 'bg-[rgba(255,61,127,.12)]' : ''}`}>
                      <span className={`w-12 shrink-0 text-right pr-3 select-none tabular-nums ${hot ? 'text-brand' : 'text-mute'}`}>{n}</span>
                      <span className={hot ? 'text-ink' : 'text-ink2'}>{ln || ' '}</span>
                    </div>
                  );
                })}
              </pre>
            )}
            {s.error && (
              <div className="flex items-center gap-3 text-[12.5px] flex-wrap">
                <span className="mono text-bad">{s.error.class}: {String(s.error.message ?? '').slice(0, 160)}</span>
                <button type="button" className="link inline-flex items-center gap-1" onClick={() => nav(link(`/errors/${s.error!.fingerprint}`))}>Open the error group<ArrowRight size={12} /></button>
              </div>
            )}
          </>
        ) : (
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="mono text-[13.5px] text-ink">{s.step!.name}</span>
            <span className="text-[12.5px] text-mute">{s.step!.kind} step in {s.step!.route} · adds {fmt(s.step!.addedMs)} to each request</span>
          </div>
        )}
        {/* 0.26.1: hand the fix to a coding agent, or say why not. */}
        <div className="flex items-center gap-3 flex-wrap pt-1">
          {blocked ? <span className="text-[12.5px] text-warn inline-flex items-center gap-1.5"><ShieldAlert size={14} />No Fix with AI: this error or its code contains text addressed to an AI. Read it yourself before handing it to an agent.</span>
            : fixPrompt ? <FixWithAi prompt={fixPrompt} />
            : <span className="text-[12.5px] text-mute">Not specific enough to hand over a fix: <b className="font-medium text-ink2">Copy investigation for AI</b> gives an agent everything found so far.</span>}
        </div>
      </div>
    </Card>
  );
}

function DependenciesCard({ deps, w }: { deps: Dependency[]; w: Evidence['window'] }) {
  // Per minute: the window before is an hour at most, the one during can be much longer.
  const perMin = (n: number, from: number, to: number) => { const v = n / Math.max(1, (to - from) / 60000); return v >= 10 ? Math.round(v) : Math.round(v * 10) / 10; };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Globe size={14} className="text-mute" />Outbound services</span>} sub="the calls these routes make, before vs during">
      <table className="w-full text-[12.5px]">
        <thead><tr className="text-mute text-left"><th className="font-normal py-1 w-9" /><th className="font-normal">Host</th><th className="font-normal text-right">Calls per minute</th><th className="font-normal text-right">Failed</th><th className="font-normal text-right">Per call</th></tr></thead>
        <tbody>{deps.map((d) => (
          <tr key={`${d.service}:${d.host}`} className="border-t border-line">
            <td className="py-1.5 mono text-[11px] text-mute">{d.fact ?? ''}</td>
            <td className="py-1.5"><span className={`mono ${d.changed ? 'text-ink' : 'text-ink2'}`}>{d.host}</span> <span className="text-mute text-[11.5px]">from {d.service}</span></td>
            <td className="text-right tabular-nums text-ink2" title={`${num(d.calls.before)} calls before, ${num(d.calls.during)} during`}>{perMin(d.calls.before, w.before.from, w.before.to)} → {perMin(d.calls.during, w.from, w.to)}</td>
            <td className="text-right tabular-nums" style={{ color: d.failed.during > d.failed.before + 0.05 ? '#ff8a8a' : undefined }}>{pct(d.failed.before)} → {pct(d.failed.during)}</td>
            <td className="text-right tabular-nums" style={{ color: d.msPerCall.during >= 2 * d.msPerCall.before && d.msPerCall.before > 0 ? '#ffb27a' : undefined }}>{fmt(d.msPerCall.before)} → {fmt(d.msPerCall.during)}</td>
          </tr>
        ))}</tbody>
      </table>
    </Card>
  );
}

function DatabaseCard({ d }: { d: DatabaseCheck }) {
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Database size={14} className="text-mute" />SQL Server</span>} sub="waits per minute, blocking and deadlocks, before vs during">
      <div className="flex flex-col gap-1.5 text-[12.5px]">
        {d.servers.map((s) => (
          <div key={s.id} className="flex gap-2"><span className="mono text-[11px] text-mute w-7 shrink-0 pt-[1px]">{s.fact ?? ''}</span>
            <span className="text-ink2"><span className="text-ink">{s.name}</span>: waits {fmt(s.waitMsPerMin.before)} → {fmt(s.waitMsPerMin.during)} per minute{s.topWait ? <>, mostly <span className="mono">{s.topWait}</span></> : null}</span></div>
        ))}
        {d.blocking.map((b) => (
          <div key={`b${b.ts}`} className="flex gap-2"><span className="mono text-[11px] text-mute w-7 shrink-0 pt-[1px]">{b.fact}</span>
            <span className="text-ink2">{b.server}: blocking held up {b.blocked} session{b.blocked === 1 ? '' : 's'} for up to {fmt(b.waitMaxMs)}{b.statement ? <> behind <span className="mono">{b.statement.slice(0, 90)}</span></> : null}</span></div>
        ))}
        {d.deadlocks.map((x) => (
          <div key={`d${x.ts}`} className="flex gap-2"><span className="mono text-[11px] text-mute w-7 shrink-0 pt-[1px]">{x.fact}</span>
            <span className="text-ink2">{x.server}: a deadlock{x.title ? ` (${x.title})` : ''}</span></div>
        ))}
      </div>
    </Card>
  );
}
