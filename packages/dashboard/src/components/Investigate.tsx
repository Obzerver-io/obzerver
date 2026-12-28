// Investigation (server: investigate.ts): what stands out in the unusual calls, whether a release fixed an
// error, and the evidence bundle of an anomaly group with an "Explain with Ask Obzeri" button.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Microscope, Rocket, Sparkles, XCircle, ArrowDownCircle } from 'lucide-react';
import { useApi } from '../lib/api';
import { useWin, useLinkQS } from '../lib/ctx';
import { num } from '../lib/format';
import { askObzeri } from '../lib/mode';
import { Card, Spinner, StateTag } from './ui';

export interface Finding {
  dimension: string; label: string; value: string; strength: 'strong' | 'notable';
  issue: { n: number; of: number }; comparison: { n: number; of: number };
}
export interface StandsOut {
  issueLabel: string; comparisonLabel: string; issueCount: number; comparisonCount: number;
  findings: Finding[]; checked: { dimension: string; label: string; note: string }[]; plain: string | null;
}

const share = (n: number, of: number) => (of ? Math.round((n / of) * 100) : 0);

function Bar({ n, of, color }: { n: number; of: number; color: string }) {
  return (
    <span className="relative block h-[6px] rounded-full bg-[#22222b] overflow-hidden">
      <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(2, share(n, of))}%`, background: color }} />
    </span>
  );
}

/** "Release 1.5.0: 185 of 185 failing calls vs 761 of 2,818 completed calls", per dimension, and what didn't stand out. */
export function StandsOutView({ data, compact }: { data: StandsOut; compact?: boolean }) {
  const [showChecked, setShowChecked] = useState(false);
  if (!data.issueCount) return <div className="text-[12.5px] text-mute">No unusual calls in this window to compare.</div>;
  return (
    <div className="flex flex-col gap-3">
      {data.findings.length ? (
        <div className={`grid gap-3 ${compact ? 'grid-cols-1' : 'grid-cols-1 @3xl:grid-cols-2 @6xl:grid-cols-3'}`}>
          {data.findings.map((f) => (
            <div key={f.dimension} className="rounded-lg border border-line bg-[#17171d] px-3.5 py-3">
              <div className="flex items-center gap-2 text-[12px]">
                <span className="text-mute">{f.label}</span>
                <StateTag kind={f.strength === 'strong' ? 'serious' : 'warn'}>{f.strength === 'strong' ? 'stands out' : 'more often'}</StateTag>
              </div>
              <div className="mono text-[13.5px] text-ink mt-1 truncate" title={f.value}>{f.value}</div>
              <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 mt-2.5 text-[11.5px]">
                <Bar n={f.issue.n} of={f.issue.of} color="#ffb27a" />
                <span className="tabular-nums text-ink2">{num(f.issue.n)}/{num(f.issue.of)} {data.issueLabel}</span>
                <Bar n={f.comparison.n} of={f.comparison.of} color="#6f6f86" />
                <span className="tabular-nums text-mute">{num(f.comparison.n)}/{num(f.comparison.of)} {data.comparisonLabel}</span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="text-[12.5px] text-ink2">Nothing stands out: the {data.issueLabel} look like the {data.comparisonLabel} on every dimension checked.</div>
      )}
      {data.checked.length > 0 && (
        <div className="text-[12px]">
          <button type="button" className="inline-flex items-center gap-1 text-mute hover:text-ink" onClick={() => setShowChecked((x) => !x)}>
            {showChecked ? <ChevronDown size={13} /> : <ChevronRight size={13} />}Things we checked ({data.checked.length})
          </button>
          {showChecked && (
            <ul className="mt-1.5 flex flex-col gap-1 pl-5 text-ink2">
              {data.checked.map((c) => <li key={c.dimension}><span className="text-mute">{c.label}:</span> {c.note}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** For an error group page. */
export function ErrorStandsOutCard({ fp }: { fp: string }) {
  const win = useWin();
  const { data } = useApi<StandsOut>(`/api/errors/${fp}/standsout${win.q()}`, [win.tick, fp]);
  if (!data) return null;
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Microscope size={14} className="text-mute" />What stands out</span>}
      sub={data.issueCount ? `its ${num(data.issueCount)} ${data.issueLabel} vs ${num(data.comparisonCount)} ${data.comparisonLabel}` : undefined}>
      <StandsOutView data={data} />
    </Card>
  );
}

export interface ReleaseFix {
  version: string; firstSeen: number; verdict: 'fixed' | 'better' | 'not_fixed' | 'too_early' | 'not_enough_data'; reason: string;
  before: { requests: number; occurrences: number; rate: number }; after: { requests: number; occurrences: number; rate: number }; needMore: number | null;
}
export const FIX_LOOK: Record<ReleaseFix['verdict'], { text: string; color: string; Icon: typeof CheckCircle2 }> = {
  fixed: { text: 'Fixed', color: '#5fd38a', Icon: CheckCircle2 },
  better: { text: 'Rarer', color: '#7fb6ff', Icon: ArrowDownCircle },
  not_fixed: { text: 'Still happening', color: '#ff8a8a', Icon: XCircle },
  too_early: { text: 'Too early to tell', color: 'var(--color-mute)', Icon: CircleDashed },
  not_enough_data: { text: 'Can\'t tell', color: 'var(--color-mute)', Icon: CircleDashed },
};

/** "Did a release fix this?": each release of the app since the error began, judged on its own traffic. */
export function FixesCard({ fp }: { fp: string }) {
  const { data } = useApi<ReleaseFix[]>(`/api/errors/${fp}/fixes`, [fp]);
  if (!data?.length) return null;
  return (
    <Card pad={false} title={<span className="inline-flex items-center gap-2"><Rocket size={14} className="text-mute" />Did a release fix this?</span>}
      sub="each later release, judged on its own requests to the routes the error failed on">
      {data.map((f) => {
        const L = FIX_LOOK[f.verdict];
        return (
          <div key={f.version} className="flex items-start gap-3 px-4 py-3 border-b border-line last:border-b-0">
            <L.Icon size={16} className="mt-[1px] shrink-0" style={{ color: L.color }} />
            <div className="min-w-0">
              <div className="flex items-center gap-2"><span className="mono text-ink">{f.version}</span><span className="text-[12.5px] font-medium" style={{ color: L.color }}>{L.text}</span></div>
              <div className="text-[12.5px] text-ink2 mt-0.5">{f.reason}</div>
              {f.before.requests > 0 && (
                <div className="text-[11.5px] text-mute mt-1 tabular-nums">before: {num(f.before.occurrences)} in {num(f.before.requests)} requests ({f.before.rate}%) · on {f.version}: {num(f.after.occurrences)} in {num(f.after.requests)} ({f.after.rate}%)</div>
              )}
            </div>
          </div>
        );
      })}
    </Card>
  );
}

// ---------------------------------------------------------------- evidence of an anomaly group

export interface Evidence {
  window: { from: number; to: number; before: { from: number; to: number } };
  standsOut: { anomaly: number; title: string; result: StandsOut; facts?: string[] }[];
  steps: { anomaly: number; route: string; service: string; requests: { before: number; during: number }; changes: { name: string; kind: string; addedMs: number; before: { msPerCall: number; perRequest: number }; during: { msPerCall: number; perRequest: number }; fact?: string }[] }[];
  facts: { id: string; kind: string; text: string; link?: string }[];
}

const KIND_TITLE: Record<string, string> = { link: 'How they are tied', step: 'What got slower, per request', stands_out: 'What stands out', release: 'Releases and database upgrades around it', new_error: 'New errors around it', sample: 'Requests to open', database: 'The database', dependency: 'Outbound services', load: 'Traffic', suspect: 'The suspect' };
const fmt = (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10} s` : `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ms`);

/** The evidence for one anomaly group, as numbered facts, with what changed per step and what stands out. */
export function EvidencePanel({ groupId }: { groupId: number }) {
  const { data, error } = useApi<Evidence>(`/api/anomalies/groups/${groupId}/evidence`, [groupId]);
  if (error) return <div className="px-4 py-3 text-[12.5px] text-mute">Couldn't load the evidence.</div>;
  if (!data) return <div className="px-4 py-4"><Spinner /></div>;
  return <EvidenceView groupId={groupId} data={data} />;
}

/** 0.26.0: the same, from an evidence bundle already loaded (the investigation's, whose hypotheses cite its facts). */
export function EvidenceView({ groupId, data, ask = true }: { groupId: number; data: Evidence; ask?: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const kinds = [...new Set(data.facts.map((f) => f.kind))].filter((k) => k !== 'step' && k !== 'stands_out');
  return (
    <div className="px-4 py-3.5 flex flex-col gap-4 bg-[#14141a]">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[12.5px] font-semibold">Evidence</span>
        <span className="text-[11.5px] text-mute">{data.facts.length} facts from the data, compared with the {Math.round((data.window.before.to - data.window.before.from) / 60000)} minutes before it began</span>
        {ask && <button type="button" className="btn btn-primary ml-auto h-7 text-[12px]" onClick={() => askObzeri(`Investigate anomaly group ${groupId}: what changed, which facts support it, and what should I check first?`, `${data.standsOut[0]?.title ?? `Anomaly group ${groupId}`}, ${new Date(data.window.from).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`)}>
          <Sparkles size={13} />Explain with Ask Obzeri
        </button>}
      </div>
      {data.steps.map((s) => (
        <div key={`${s.service}:${s.route}`}>
          <div className="text-[12px] text-mute mb-1.5">{KIND_TITLE.step}: <span className="text-ink2">{s.route}</span> <span className="text-mute">({num(s.requests.during)} sampled requests during, {num(s.requests.before)} before)</span></div>
          <div className="rounded-lg border border-line overflow-hidden">
            <table className="w-full text-[12px]">
              <thead><tr className="text-mute text-left"><th className="font-normal pl-3 py-1.5 w-9" /><th className="font-normal px-3 py-1.5">Step</th><th className="font-normal px-3 py-1.5 text-right">Before, per request</th><th className="font-normal px-3 py-1.5 text-right">During, per request</th><th className="font-normal px-3 py-1.5 text-right">Added</th></tr></thead>
              <tbody>
                {s.changes.map((c) => (
                  <tr key={c.name} className="border-t border-line">
                    <td className="pl-3 py-1.5 mono text-[11px] text-mute">{c.fact ?? ''}</td>
                    <td className="px-3 py-1.5"><span className="mono text-ink2 truncate inline-block max-w-[420px] align-bottom" title={c.name}>{c.name}</span> <span className="text-mute text-[11px]">{c.kind}</span></td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-mute">{fmt(c.before.msPerCall * c.before.perRequest)}{c.before.perRequest > 1 ? ` · ${c.before.perRequest} calls` : ''}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-ink">{fmt(c.during.msPerCall * c.during.perRequest)}{c.during.perRequest > 1 ? ` · ${c.during.perRequest} calls` : ''}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: '#ffb27a' }}>+{fmt(c.addedMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      {data.standsOut.map((s) => (
        <div key={s.anomaly}>
          <div className="text-[12px] text-mute mb-1.5">{KIND_TITLE.stands_out}: <span className="text-ink2">{s.title}</span>{s.facts?.length ? <span className="mono text-[11px] ml-2">{s.facts.join(' ')}</span> : null}</div>
          <StandsOutView data={s.result} compact />
        </div>
      ))}
      {kinds.map((k) => (
        <div key={k}>
          <div className="text-[12px] text-mute mb-1">{KIND_TITLE[k] ?? k}</div>
          <ul className="flex flex-col gap-1 text-[12.5px]">
            {data.facts.filter((f) => f.kind === k).map((f) => (
              <li key={f.id} className="flex gap-2">
                <span className="mono text-[11px] text-mute w-7 shrink-0 pt-[1px]">{f.id}</span>
                {f.link ? <button type="button" className="text-left text-ink2 hover:text-ink hover:underline underline-offset-2" onClick={() => nav(link(f.link!))}>{f.text}</button> : <span className="text-ink2">{f.text}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {!data.facts.length && <div className="text-[12.5px] text-mute">No facts beyond the anomaly itself yet: no sampled requests to compare, releases or new errors around it.</div>}
    </div>
  );
}
