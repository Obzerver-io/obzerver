// Simple mode's Security (0.33.3): is my app safe, and what do I do about it. Three questions, an answer each, no jargon.
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, ChevronRight, CircleCheck, KeyRound, OctagonAlert, Package, Shield, UserX } from 'lucide-react';
import { api, useApi } from '../../lib/api';
import { Can } from '../../lib/auth';
import { useLinkQS, useWin } from '../../lib/ctx';
import { useOpenAdvanced } from '../../lib/mode';
import { FixWithAi } from '../../components/FixWithAi';
import { ErrorBox, Spinner } from '../../components/ui';
import { AskButton, agoText, type Tone } from './shared';

interface Item { id: string; title: string; detail: string; ts?: number | null; fixPrompt?: string; ask?: string; link?: string; linkLabel?: string; done?: { attacks?: number[]; secrets?: string[] } }
interface Answer { id: 'attacks' | 'leaks' | 'packages'; question: string; answer: string; tone: Tone; note?: string; fixPrompt?: string; items: Item[] }
interface View { tone: Tone; headline: string; summary: string; answers: Answer[]; turnOn: { packages: number } | null }

const ICON: Record<Answer['id'], typeof Shield> = { attacks: UserX, leaks: KeyRound, packages: Package };

export default function SimpleSecurity() {
  const win = useWin();
  const openAdvanced = useOpenAdvanced();
  const { data, error, reload } = useApi<View>(`/api/simple/security${win.q()}`, [win.tick]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const changed = () => { reload(); win.refresh(); };
  const Icon = data.tone === 'bad' ? OctagonAlert : data.tone === 'good' ? CircleCheck : Shield;
  return (
    <div className="@container flex flex-col gap-5">
      <section className={`card tone-${data.tone} p-6 flex items-center gap-4`} style={{ borderColor: 'var(--tone-line)', background: 'linear-gradient(135deg, var(--tone-bg), transparent 55%), var(--color-panel)' }}>
        <div className="w-14 h-14 rounded-full flex items-center justify-center shrink-0" style={{ background: 'var(--tone-bg)', border: '1px solid var(--tone-line)' }}><Icon size={28} style={{ color: 'var(--tone)' }} /></div>
        <div className="min-w-0">
          <div className="text-[11.5px] uppercase tracking-wider font-semibold text-mute">Is my app safe?</div>
          <h1 className="text-[26px] font-semibold tracking-tight leading-tight mt-0.5">{data.headline}</h1>
          <p className="text-ink2 text-[14px] mt-1">{data.summary}</p>
        </div>
      </section>
      {data.answers.map((a) => <AnswerCard key={a.id} a={a} onChanged={changed}>{a.id === 'packages' && data.turnOn && <TurnOn n={data.turnOn.packages} onDone={changed} />}</AnswerCard>)}
      <button type="button" className="self-start text-[12.5px] text-mute hover:text-ink inline-flex items-center gap-1 cursor-pointer" onClick={() => openAdvanced('/security')}>Every detail is in Advanced<ChevronRight size={13} /></button>
    </div>
  );
}

function AnswerCard({ a, onChanged, children }: { a: Answer; onChanged: () => void; children?: ReactNode }) {
  const Icon = a.tone === 'good' ? CircleCheck : ICON[a.id];
  return (
    <section className={`card tone-${a.tone} p-5 flex flex-col gap-4`} style={a.items.length ? { borderColor: 'var(--tone-line)' } : undefined}>
      <div className="flex items-center gap-x-3.5 gap-y-2.5 flex-wrap">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" style={{ background: 'var(--tone-bg)' }}><Icon size={19} style={{ color: 'var(--tone)' }} /></div>
        <div className="flex-1 min-w-[200px]">
          <div className="text-[12.5px] text-mute leading-5">{a.question}</div>
          <h2 className="text-[16px] font-semibold leading-6">{a.answer}</h2>
          {a.note && <p className="text-[12.5px] text-ink2 leading-5">{a.note}</p>}
        </div>
        {a.fixPrompt && <FixWithAi prompt={a.fixPrompt} small />}
      </div>
      {a.items.length > 0 && <div className="flex flex-col">{a.items.map((i) => <ItemRow key={i.id} i={i} onChanged={onChanged} />)}</div>}
      {children}
    </section>
  );
}

function ItemRow({ i, onChanged }: { i: Item; onChanged: () => void }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const [busy, setBusy] = useState(false);
  const done = async () => {
    setBusy(true);
    try {
      for (const id of i.done?.attacks ?? []) await api(`/api/attacks/${id}`, { method: 'POST', json: { status: 'resolved' } });
      for (const fp of i.done?.secrets ?? []) await api(`/api/secrets/${fp}`, { method: 'POST', json: { status: 'resolved' } });
      onChanged();
    } finally { setBusy(false); }
  };
  return (
    <div className="border-t border-line py-3 last:pb-0 flex items-center gap-x-4 gap-y-2.5 flex-wrap">
      <div className="flex-1 min-w-[240px]">
        <div className="text-[13.5px] font-medium leading-5 break-words">{i.title}{i.ts ? <span className="text-mute font-normal text-[12px] ml-2 whitespace-nowrap">{agoText(i.ts)}</span> : null}</div>
        <div className="text-[12.5px] text-ink2 leading-5 break-words">{i.detail}</div>
      </div>
      <div className="flex items-center gap-1.5 flex-wrap">
        {i.fixPrompt ? <FixWithAi prompt={i.fixPrompt} small /> : i.ask ? <AskButton className="btn h-8" question={i.ask} /> : i.link ? <button type="button" className="btn btn-primary h-8" onClick={() => nav(link(i.link!))}>{i.linkLabel}<ChevronRight size={13} /></button> : null}
        {i.done && <Can perm="data.triage"><button type="button" className="btn btn-ghost h-8" disabled={busy} title="You took care of it. If it happens again, it comes back." onClick={done}><Check size={13} />Done</button></Can>}
      </div>
    </div>
  );
}

function TurnOn({ n, onDone }: { n: number; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const on = async () => { setBusy(true); setError(null); try { await api('/api/vulnerabilities/settings', { method: 'PUT', json: { on: true } }); onDone(); } catch (e) { setError(e as Error); } finally { setBusy(false); } };
  return (
    <div className="border-t border-line pt-3.5 flex items-center gap-x-4 gap-y-2.5 flex-wrap">
      <p className="flex-1 min-w-[240px] text-[13px] text-ink2 leading-relaxed">We can check {n ? `the ${n} packages your apps use` : 'the packages your apps use'} for known security holes. This server then asks a public database, osv.dev, and sends only package names and versions.</p>
      <Can perm="settings.manage" fallback={<span className="text-mute text-[12.5px]">An admin of this project can turn it on.</span>}><button type="button" className="btn btn-primary h-9" disabled={busy} onClick={on}>{busy ? 'Checking…' : 'Turn on'}</button></Can>
      {error && <div className="w-full"><ErrorBox error={error} /></div>}
    </div>
  );
}
