import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Rocket, ArrowRight, ChevronRight, ChevronDown, Bug, Code2, LifeBuoy, SlidersHorizontal } from 'lucide-react';
import { useApi } from '../../lib/api';
import { useWin, useLinkQS } from '../../lib/ctx';
import { useOpenAdvanced } from '../../lib/mode';
import { num, time } from '../../lib/format';
import { Spinner, ErrorBox, HoverTip, CopyButton } from '../../components/ui';
import { AskButton, Question, agoText, TONE_ICON, type Tone } from './shared';

interface Compare { label: string; before: string; after: string; tone: Tone; hint?: string }
interface Release {
  service: string; version: string; previous: string | null; first: number; last: number; requests: number; latest: boolean;
  verdict: string; tone: Tone; label: string; summary: string; compare: Compare[];
  newErrors: Array<{ fingerprint: string; class: string; message: string; count: number }>;
  codeChanges: string[]; advice: string[] | null; ask: string;
}

const keyOf = (r: { service: string; version: string }) => `${r.service}@${r.version}`;

/** Every deploy, and whether it made the app better or worse, in plain words. */
export default function SimpleReleases() {
  const win = useWin();
  const [sp] = useSearchParams();
  const { data, error } = useApi<Release[]>(`/api/simple/releases${win.q()}`, [win.tick]);
  const wanted = sp.get('release') || (sp.get('service') && sp.get('version') ? `${sp.get('service')}@${sp.get('version')}` : null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  const latest = data.filter((r) => r.latest);
  const older = data.filter((r) => !r.latest);
  return (
    <div className="@container flex flex-col gap-5">
      <div>
        <h1 className="text-[24px] font-semibold tracking-tight flex items-center gap-2.5"><Rocket size={22} className="text-brand" />Releases</h1>
        <p className="text-ink2 mt-1 text-[14px]">Every deploy, and whether it made your app better or worse than the one before.</p>
      </div>
      {data.length === 0 ? <NoVersions /> : (
        <>
          <div className="flex flex-col gap-5">
            {latest.map((r) => <LatestCard key={keyOf(r)} r={r} focus={wanted === keyOf(r)} />)}
          </div>
          {older.length > 0 && (
            <Question title="Earlier deploys" n={older.length}>
              <div className="flex flex-col gap-2">{older.map((r) => <OlderRow key={keyOf(r)} r={r} focus={wanted === keyOf(r)} />)}</div>
            </Question>
          )}
        </>
      )}
    </div>
  );
}

function When({ r }: { r: Release }) {
  return <HoverTip tip={`Deployed ${time(r.first, true)} · last request ${time(r.last, true)}`}>deployed {agoText(r.first)}</HoverTip>;
}

function Verdict({ r, big }: { r: Release; big?: boolean }) {
  const Icon = TONE_ICON[r.tone];
  return (
    <span className={`tone-${r.tone} inline-flex items-center gap-1.5 font-semibold rounded-full ${big ? 'text-[12.5px] px-2.5 py-1' : 'text-[11.5px] px-2 py-0.5'}`} style={{ color: 'var(--tone)', background: 'var(--tone-bg)' }}>
      <Icon size={big ? 14 : 12} />{r.label}
    </span>
  );
}

function useFocus(focus: boolean) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => { if (focus) setTimeout(() => ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 100); }, [focus]);
  return ref;
}

function LatestCard({ r, focus }: { r: Release; focus: boolean }) {
  const ref = useFocus(focus);
  return (
    <section ref={ref as never} className={`card tone-${r.tone} p-6 flex flex-col gap-5 scroll-mt-4`} style={{ borderColor: r.tone === 'bad' || r.tone === 'warn' || focus ? 'var(--tone-line)' : undefined, background: r.tone === 'bad' || r.tone === 'warn' ? 'linear-gradient(135deg, var(--tone-bg), transparent 50%), var(--color-panel)' : undefined }}>
      <div className="flex items-start gap-4 flex-wrap">
        <div className="phone-hide w-12 h-12 rounded-xl flex items-center justify-center shrink-0" style={{ background: 'var(--tone-bg)', border: '1px solid var(--tone-line)' }}><Rocket size={22} style={{ color: 'var(--tone)' }} /></div>
        <div className="min-w-0 flex-1">
          <div className="text-[11.5px] uppercase tracking-wider font-semibold text-mute">Latest deploy of {r.service}</div>
          <div className="flex items-center gap-3 flex-wrap mt-0.5">
            <h2 className="text-[22px] font-semibold tracking-tight">{r.service} <span className="font-mono text-[19px]">{r.version}</span></h2>
            <Verdict r={r} big />
          </div>
          <div className="text-ink2 text-[14px] mt-1.5 leading-relaxed">{r.summary}</div>
          <div className="text-mute text-[12px] mt-1"><When r={r} /> · {num(r.requests)} requests since{r.previous ? <> · compared with <span className="mono">{r.previous}</span></> : null}</div>
        </div>
        <div className="flex gap-2 shrink-0"><AskButton question={r.ask} className="btn h-9" /></div>
      </div>
      <Detail r={r} />
    </section>
  );
}

function OlderRow({ r, focus }: { r: Release; focus: boolean }) {
  const [open, setOpen] = useState(focus);
  const ref = useFocus(focus);
  return (
    <div ref={ref as never} className={`rounded-xl border bg-[#111118] scroll-mt-4 ${open ? 'border-line2' : 'border-line'}`}>
      <button className="w-full flex items-center gap-3 px-4 py-3 text-left flex-wrap" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="font-medium text-[14px] min-w-[150px]">{r.service} <span className="font-mono text-[13px]">{r.version}</span></span>
        <Verdict r={r} />
        <span className="text-mute text-[12.5px] flex-1 min-w-[200px] truncate">{r.summary}</span>
        <span className="text-mute text-[12px] shrink-0">{agoText(r.first)}</span>
        {open ? <ChevronDown size={15} className="text-mute" /> : <ChevronRight size={15} className="text-mute" />}
      </button>
      {open && <div className="px-4 pb-4 flex flex-col gap-4"><div className="text-mute text-[12px]"><When r={r} /> · {num(r.requests)} requests</div><Detail r={r} /><div><AskButton question={r.ask} className="btn h-8" /></div></div>}
    </div>
  );
}

function Detail({ r }: { r: Release }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const openAdvanced = useOpenAdvanced();
  const hasRight = r.newErrors.length > 0 || r.codeChanges.length > 0;
  if (!r.compare.length && !hasRight && !r.advice) {
    return r.verdict === 'baseline' ? null : <div className="text-ink2 text-[13px]">Not enough traffic on this version yet to compare. Check back after a few hundred requests.</div>;
  }
  return (
    <div className="flex flex-col gap-4">
      {r.advice && (
        <div className={`tone-${r.tone} rounded-xl px-4 py-3.5 flex gap-3`} style={{ background: 'var(--tone-bg)', border: '1px solid var(--tone-line)' }}>
          <LifeBuoy size={17} style={{ color: 'var(--tone)' }} className="shrink-0 mt-0.5" />
          <div className="min-w-0">
            <div className="font-semibold text-[13.5px]">What to do</div>
            <ol className="mt-1.5 flex flex-col gap-1">{r.advice.map((a, i) => <li key={i} className="text-[13px] flex gap-2"><span className="text-mute tabular-nums">{i + 1}.</span>{a}</li>)}</ol>
          </div>
        </div>
      )}
      <div className={`grid grid-cols-1 ${hasRight && r.compare.length ? '@4xl:grid-cols-2' : ''} gap-4`}>
        {r.compare.length > 0 && (
          <div className="rounded-xl border border-line overflow-hidden">
            <div className="grid grid-cols-[1fr_auto_20px_auto] gap-x-3 items-center px-4 py-2 text-[11px] uppercase tracking-wider text-mute border-b border-line bg-[#111118]">
              <span>Before vs after</span><span className="mono normal-case tracking-normal text-right">{r.previous}</span><span /><span className="mono normal-case tracking-normal">{r.version}</span>
            </div>
            {r.compare.map((c) => (
              <div key={c.label} className={`tone-${c.tone} grid grid-cols-[1fr_auto_20px_auto] gap-x-3 items-center px-4 py-2.5 border-b border-[#1d1d26] last:border-0`}>
                <span className="text-[13px] text-ink2">{c.hint ? <HoverTip tip={c.hint}>{c.label}</HoverTip> : c.label}</span>
                <span className="text-[13px] tabular-nums text-mute text-right">{c.before}</span>
                <ArrowRight size={13} className="text-mute" />
                <span className="text-[13.5px] tabular-nums font-semibold min-w-[70px]" style={{ color: c.tone === 'neutral' ? undefined : 'var(--tone)' }}>{c.after}</span>
              </div>
            ))}
          </div>
        )}
        {hasRight && (
          <div className="flex flex-col gap-4">
            {r.newErrors.length > 0 && (
              <div>
                <div className="text-[12.5px] font-semibold flex items-center gap-1.5 mb-1.5"><Bug size={14} className="text-[#ff8a8a]" />New errors in this version</div>
                <div className="flex flex-col">
                  {r.newErrors.map((e) => (
                    <button key={e.fingerprint} className="text-left rounded-lg px-2.5 py-2 -mx-2.5 hover:bg-[#181821] flex items-center gap-3 group" onClick={() => nav(link(`/errors/${e.fingerprint}`))}>
                      <span className="min-w-0 flex-1"><span className="text-[13px] font-medium text-[#ff9b9b]">{e.class}</span><span className="block text-mute text-[12px] truncate">{e.message}</span></span>
                      <span className="text-[12px] text-ink2 tabular-nums">{num(e.count)}×</span>
                      <ChevronRight size={14} className="text-mute" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {r.codeChanges.length > 0 && (
              <div>
                <div className="text-[12.5px] font-semibold flex items-center gap-1.5 mb-1.5"><Code2 size={14} className="text-mute" />What changed in the code</div>
                <ul className="flex flex-col gap-1">{r.codeChanges.map((c) => <li key={c} className="text-[13px] text-ink2 flex gap-2"><span className="text-mute">•</span>{c}</li>)}</ul>
              </div>
            )}
          </div>
        )}
      </div>
      <div><button className="btn btn-ghost h-8 px-2 text-[12.5px]" onClick={() => openAdvanced(`/releases?service=${encodeURIComponent(r.service)}&version=${encodeURIComponent(r.version)}`)}><SlidersHorizontal size={13} />Full comparison in Advanced</button></div>
    </div>
  );
}

function NoVersions() {
  const env = 'OBZERVER_VERSION=$(git rev-parse --short HEAD)';
  return (
    <Question title="Tag your deploys to see them here">
      <div className="text-ink2 text-[13.5px] leading-relaxed">Obzerver compares each version of your app with the one before: did errors go up, did it get slower, does it leak memory. Most CI and hosting providers (GitHub Actions, GitLab, Vercel, Render, Railway, Netlify, Heroku…) and a <span className="mono">.git</span> folder are detected automatically. Otherwise, set a version when you deploy:</div>
      <div className="flex items-center gap-2"><div className="code flex-1">{env}</div><CopyButton text={env} className="btn h-9" /></div>
    </Question>
  );
}
