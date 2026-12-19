// 0.31.5: "Let AI keep looking" (server: keep-looking.ts). Offered when the rules end with no cause. The AI only picks
// which check runs next; every answer is the check's, from the data, and its conclusion shows only once verified.
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, CheckCircle2, CircleDashed, CircleSlash, Info, Loader2, Plug, RotateCw, Sparkles } from 'lucide-react';
import { api } from '../lib/api';
import { useLinkQS, useWin } from '../lib/ctx';
import { plusTier } from '../lib/plus';
import { PlusTag } from './PlusTag';
import { Ago, Card } from './ui';

export interface LookStep { id: string; check: string; args: Record<string, string>; question: string; why: string; state: 'found' | 'clear' | 'no_data'; answer: string; link?: string }
export interface Look {
  groupId: number; computed: number; model: string; steps: LookStep[];
  conclusion: { text: string; cites: string[] } | null; rejected: { text: string; reason: string } | null;
  stopped: 'concluded' | 'nothing_found' | 'checks' | 'time' | 'turns' | 'error'; error?: string;
}
export interface KeepLookingInfo { connected: boolean; auto: boolean; offered: boolean; blocked: string | null; result: Look | null }

const ICON = { found: { Icon: ArrowRight, color: 'var(--color-brand)' }, clear: { Icon: CircleSlash, color: '#5fd38a' }, no_data: { Icon: CircleDashed, color: 'var(--color-mute)' } };
const STOP: Record<Look['stopped'], string> = {
  concluded: '', nothing_found: 'The checks point at no cause.', checks: 'It used all 6 checks without finding the cause.',
  time: 'It ran out of time.', turns: 'It stopped after its turns.', error: 'The AI provider failed.',
};

export function KeepLookingCard({ groupId, info, onDone }: { groupId: number; info: KeepLookingInfo; onDone?: () => void }) {
  const link = useLinkQS();
  const nav = useNavigate();
  const { meta } = useWin();
  const plus = plusTier(meta);
  const [look, setLook] = useState<Look | null>(info.result);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const started = useRef(false);
  const run = async () => {
    started.current = true; setBusy(true); setErr(null);
    try { const r = await api<Look>(`/api/anomalies/groups/${groupId}/investigation/keep-looking`, { method: 'POST' }); setLook(r); if (r.stopped === 'error') setErr(r.error ?? 'The AI provider failed.'); onDone?.(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  // The setting, off by default: run on its own when the rules find no cause.
  useEffect(() => { if (info.auto && info.connected && info.offered && !info.blocked && !info.result && !started.current) void run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!info.offered && !look) return null;

  const title = <span className="inline-flex items-center gap-2"><Sparkles size={14} className="text-brand" />{look ? 'AI kept looking' : 'Let AI keep looking'}</span>;
  if (!look || busy) {
    return (
      <Card title={title} sub="the rules found no cause">
        <div className="flex flex-wrap items-center gap-3">
          <div className="text-[12.5px] text-ink2 flex-1 min-w-[260px]">
            {busy ? <span className="inline-flex items-center gap-2"><Loader2 size={14} className="animate-spin text-brand" />Checking: the AI picks up to 6 checks, each answered from your data. Usually under a minute.</span>
              : info.blocked ? info.blocked
              : <>AI picks up to 6 more checks (one instance or version worse than the rest, a step inside the route, a host it calls, errors, jobs, the processes). <b className="font-semibold text-ink">Every answer comes from your data, not the AI</b>, and a conclusion shows only when the checks back it.</>}
          </div>
          {!busy && !info.blocked && (info.connected
            ? <button type="button" className="btn btn-primary btn-shimmer h-8" onClick={run}><Sparkles size={13} />Let AI keep looking</button>
            : <Link className="btn h-8" to={link('/integrations/ai')}><Plug size={13} />Connect AI to keep looking</Link>)}
        </div>
        {err && <div className="mt-2 text-[12.5px] text-[#ff6b6b]">{err}</div>}
        {!busy && info.connected && !info.blocked && <div className="mt-2 text-[11.5px] text-mute">Uses your AI connection, only when you click. {plus
          ? <>To run it on its own when the rules find no cause: <Link className="link" to={link('/integrations/ai')}>Integrations → Ask Obzeri</Link>.</>
          : <>Running it on its own when the rules find no cause is part of <Link className="link" to={link('/settings?tab=plus')}>Obzerver Plus</Link>.</>}</div>}
      </Card>
    );
  }
  return (
    <Card title={info.auto ? <span className="inline-flex items-center gap-2">{title}<PlusTag /></span> : title} sub={`${info.auto ? 'ran on its own · ' : ''}checks chosen by ${look.model}, answered from the data`}
      right={<button type="button" className="btn btn-ghost h-7" onClick={run} disabled={busy}><RotateCw size={12} />Run again</button>}>
      <ol className="flex flex-col">
        {look.steps.map((s) => {
          const k = ICON[s.state];
          return (
            <li key={s.id} className="flex gap-3 py-2">
              <span className="w-5 h-5 rounded-full grid place-items-center shrink-0 mt-[1px]" style={{ background: s.state === 'found' ? 'color-mix(in srgb, var(--color-brand) 14%, transparent)' : 'transparent', border: '1px solid var(--color-line2)' }}><k.Icon size={11} style={{ color: k.color }} /></span>
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-ink">{s.question}<span className="mono text-[11px] text-mute font-normal ml-2">{s.id}</span></div>
                {s.why && <div className="text-[11.5px] text-mute mt-0.5 italic">Why: {s.why}</div>}
                <div className={`text-[12.5px] mt-0.5 ${s.state === 'no_data' ? 'text-mute' : 'text-ink2'}`}>{s.answer}
                  {s.link && <button type="button" className="link text-[12px] ml-2 inline-flex items-center gap-0.5" onClick={() => nav(link(s.link!))}>Open<ArrowRight size={11} /></button>}</div>
              </div>
            </li>
          );
        })}
      </ol>
      {look.conclusion ? (
        <div className="mt-2 rounded-lg px-3 py-2.5 text-[13px] flex items-start gap-2" style={{ background: 'color-mix(in srgb, #f0b45a 9%, transparent)', border: '1px solid color-mix(in srgb, #f0b45a 30%, transparent)' }}>
          <CheckCircle2 size={14} className="shrink-0 mt-[2px]" style={{ color: '#f0b45a' }} />
          <span><b className="font-semibold">Likely:</b> {look.conclusion.text} <span className="mono text-[11px] text-mute">{look.conclusion.cites.join(' ')}</span></span>
        </div>
      ) : <div className="mt-2 text-[12.5px] text-mute">No cause found. {STOP[look.stopped]}{look.error ? ` ${look.error}` : ''}</div>}
      {look.rejected && !look.conclusion && <div className="mt-2 text-[12px] text-mute flex items-start gap-1.5"><Info size={12} className="mt-[2px] shrink-0" />Not shown: the AI suggested “{look.rejected.text}”, but {look.rejected.reason}.</div>}
      {err && <div className="mt-2 text-[12.5px] text-[#ff6b6b]">{err}</div>}
      <div className="mt-2 text-[11.5px] text-mute">Checked <Ago ts={look.computed} />. The AI picked the checks; the answers and the numbers come from the data.</div>
    </Card>
  );
}
