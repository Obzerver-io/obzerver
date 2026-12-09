import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Sparkles, X, Plus, ArrowUp, Square, ChevronRight, Check, AlertTriangle, Clock, ShieldCheck,
  Activity, Bug, GitBranch, Rocket, ListTodo, Link2,
} from 'lucide-react';
import { useApi, currentProject } from '../lib/api';
import { useLinkQS, useWin } from '../lib/ctx';
import { events as fmtTokens } from './Plan';
import { Markdown } from '../lib/markdown';
import { Textarea } from './form';
import { useCan } from '../lib/auth';

// ---------------------------------------------------------------- types (mirror the server's ai.ts)

type LinkKind = 'execution' | 'trace' | 'error' | 'operation' | 'release' | 'issue';
interface Answer {
  summary: string;
  timeRange: { from: number; to: number; minutes: number } | null;
  sources: Array<{ tool: string; calls: number }>;
  evidence: Array<{ claim: string; value: string; tool: string }>;
  links: Array<{ kind: LinkKind; ref: string; label: string; service?: string; opKind?: 'http' | 'job' }>;
  confidence: 'high' | 'medium' | 'low';
  confidenceReason: string;
  followUps: string[];
  checks: string[];
  model: string;
}
interface Step { id: string; tool: string; input: Record<string, unknown>; done?: { ok: boolean; summary: string; ms: number } }
interface Turn {
  question: string;
  steps: Step[];
  notes: string[];
  answer?: Answer;
  error?: string;
  /** Tokens (and dollars, when prices are set) this question used. */
  usage?: { tokens: { input: number; output: number }; steps: number; capped: boolean; cost: number | null };
  running?: boolean;
  started: number;
  ended?: number;
}

const SUGGESTIONS = [
  'What changed since yesterday?',
  'Why is the API slower this week?',
  'Which endpoint spends the most time in the database?',
  'Are Redis timeouts related to checkout errors?',
  'Which release was the most stable this month?',
  "Find problems I haven't noticed yet",
];

/** Simple mode: the questions people without an ops background actually have. */
const SIMPLE_SUGGESTIONS = [
  'Is my app healthy right now?',
  'What broke today?',
  'What changed since yesterday?',
  'What should I fix first?',
  'Is my latest deploy OK?',
  'Which page is the slowest for my users?',
];

/** Human names for the tools the assistant calls. */
const TOOL_LABEL: Record<string, string> = {
  list_services: 'Listed applications', get_overview: 'Read the overview', list_operations: 'Ranked operations',
  get_operation: 'Opened an operation', list_slow_executions: 'Found the slowest executions', list_failed_executions: 'Found failed executions',
  get_execution: 'Opened an execution', get_trace: 'Opened a trace', get_agent_prompt: 'Built an investigation brief',
  list_error_groups: 'Listed error groups', get_error_details: 'Opened an error group', get_error_trend: 'Checked an error trend',
  search_logs: 'Searched logs', list_functions: 'Read the Services view', list_queries: 'Ranked database queries',
  get_runtime: 'Read runtime metrics', list_releases: 'Listed releases', get_release_verdict: 'Compared a release',
  list_alerts: 'Read alerts', list_issues: 'Read issues', verify_fix: 'Checked a fix', list_slos: 'Read SLOs',
  get_status_pages: 'Read status pages', get_service_map: 'Read the service map',
  get_health: 'Checked overall health', get_baseline: 'Checked what is normal', list_secret_leaks: 'Checked for leaked secrets', get_history: 'Read long-term history',
};

const windowLabel = (min: number) =>
  min >= 43200 ? `Last ${Math.round(min / 1440)} days` : min >= 1440 ? (min === 1440 ? 'Last 24 hours' : `Last ${Math.round(min / 1440)} days`) : min >= 60 ? `Last ${Math.round(min / 60)} hour${min >= 120 ? 's' : ''}` : `Last ${min} min`;

const argText = (input: Record<string, unknown>) =>
  Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ');

const storeKey = () => `obz.ask.${currentProject()}`;
const load = (): Turn[] => { try { return (JSON.parse(sessionStorage.getItem(storeKey()) || '[]') as Turn[]).map((t) => ({ ...t, running: false })); } catch { return []; } };
const save = (turns: Turn[]) => { try { sessionStorage.setItem(storeKey(), JSON.stringify(turns.slice(-20))); } catch { /* storage full or blocked */ } };

// ---------------------------------------------------------------- panel

export function AskPanel({ open, onClose, pending, onPending, simple }: { open: boolean; onClose: () => void; pending?: string | null; onPending?: () => void; simple?: boolean }) {
  // 0.27.1: viewers can read answers already given here, but asking takes a member or above.
  const canAsk = useCan()('ask.use');
  const cfg = useApi<{ configured: boolean; provider?: string; model?: string }>(open ? '/api/settings/ai' : null, [open]);
  const [turns, setTurns] = useState<Turn[]>(load);
  const win = useWin();
  const [q, setQ] = useState('');
  const abort = useRef<AbortController | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const running = turns.some((t) => t.running);

  useEffect(() => { save(turns); }, [turns]);
  useEffect(() => { if (open) setTimeout(() => input.current?.focus(), 50); }, [open]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }, [turns]);

  // A question asked from elsewhere ("Ask Obzeri about this"): asked as soon as the panel is ready.
  useEffect(() => {
    if (!open || !pending || !cfg.data || running) return;
    if (cfg.data.configured) askQuestion(pending);
    onPending?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pending, cfg.data, running]);

  const patchLast = (fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t, i) => (i === ts.length - 1 ? fn(t) : t)));

  async function askQuestion(text: string) {
    const question = text.trim();
    if (!question || running) return;
    setQ('');
    const history = turns.filter((t) => t.answer).slice(-4).flatMap((t) => [{ role: 'user', text: t.question }, { role: 'assistant', text: t.answer!.summary }]);
    setTurns((ts) => [...ts, { question, steps: [], notes: [], running: true, started: Date.now() }]);
    const ac = new AbortController();
    abort.current = ac;
    try {
      const res = await fetch('/api/ai/ask', {
        method: 'POST', credentials: 'same-origin', signal: ac.signal,
        headers: { 'content-type': 'application/json', 'x-obzerver-project': currentProject() },
        body: JSON.stringify({ question, history, mode: simple ? 'simple' : 'advanced' }),
      });
      if (!res.ok || !res.body) {
        let msg = res.statusText;
        try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          if (!chunk.startsWith('data: ')) continue;
          const e = JSON.parse(chunk.slice(6));
          if (e.type === 'step') patchLast((t) => ({ ...t, steps: [...t.steps, { id: e.id, tool: e.tool, input: e.input }] }));
          else if (e.type === 'step_done') patchLast((t) => ({ ...t, steps: t.steps.map((s) => (s.id === e.id ? { ...s, done: { ok: e.ok, summary: e.summary, ms: e.ms } } : s)) }));
          else if (e.type === 'note') patchLast((t) => ({ ...t, notes: [...t.notes, e.text] }));
          else if (e.type === 'answer') patchLast((t) => ({ ...t, answer: e.answer }));
          else if (e.type === 'error') patchLast((t) => ({ ...t, error: e.message }));
          else if (e.type === 'usage') patchLast((t) => ({ ...t, usage: { tokens: e.tokens, steps: e.steps, capped: e.capped, cost: e.cost ?? null } }));
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) patchLast((t) => ({ ...t, error: (e as Error).message }));
      else patchLast((t) => ({ ...t, error: t.answer ? undefined : 'Stopped.' }));
    } finally {
      patchLast((t) => ({ ...t, running: false, ended: Date.now() }));
      abort.current = null;
      // A budget may have just run out: the panel shows it before the next question.
      win.reloadMeta();
    }
  }

  if (!open) return null;
  const configured = cfg.data?.configured;
  const blocked = (canAsk ? null : "Asking Obzeri takes a member role or above in this project. Ask an admin to change your role.") ?? win.meta?.aiBlocked ?? null;
  return (
    <aside className="fixed top-0 right-0 bottom-0 w-[480px] max-w-[100vw] z-40 flex flex-col bg-[#0f0f15] border-l border-line2 shadow-2xl" aria-label="Ask Obzeri">
      <div className="h-[52px] shrink-0 flex items-center gap-2 px-4 border-b border-line">
        <Sparkles size={16} className="text-brand" />
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-[14px] leading-tight">Ask Obzeri</div>
          <div className="text-[11px] text-mute truncate">{configured ? `Answers from this project's telemetry · ${cfg.data?.model}` : 'Not set up'}</div>
        </div>
        {turns.length > 0 && <button className="btn btn-ghost h-7 px-2" title="New chat" onClick={() => { abort.current?.abort(); setTurns([]); }}><Plus size={14} /></button>}
        <button className="btn btn-ghost h-7 px-2" title="Close (Esc)" onClick={onClose}><X size={15} /></button>
      </div>

      <div ref={scroller} className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-5">
        {cfg.data && !configured && <SetUp onClose={onClose} />}
        {configured && turns.length === 0 && (
          <div className="flex flex-col gap-4 mt-2">
            <div className="text-ink2 text-[13px] leading-relaxed">
              {simple
                ? 'Ask anything about your app, in your own words and any language. Obzeri reads your app\'s data to answer, and shows where every answer comes from.'
                : "Ask about your apps in plain language, in any language. Obzeri answers only by reading this project's data with the same tools as the MCP server, and shows where every answer comes from."}
            </div>
            <div className="flex flex-col gap-1.5">
              {(simple ? SIMPLE_SUGGESTIONS : SUGGESTIONS).map((s) => (
                <button key={s} className="text-left rounded-lg border border-line hover:border-line2 hover:bg-panel2 px-3 py-2 text-[12.8px] text-ink2 hover:text-ink flex items-center gap-2" onClick={() => askQuestion(s)}>
                  <Sparkles size={12} className="text-mute shrink-0" />{s}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t, i) => <TurnView key={i} turn={t} onAsk={askQuestion} last={i === turns.length - 1} />)}
      </div>

      {configured && (
        <div className="shrink-0 border-t border-line p-3">
          {blocked && <div className="mb-2 rounded-lg border border-[#5a4320] bg-[#1d1810] px-3 py-2 text-[12px] text-[#f5c04e]">{blocked}</div>}
          <form className="relative" onSubmit={(e) => { e.preventDefault(); askQuestion(q); }}>
            <Textarea ref={input} dir="auto" rows={Math.min(6, Math.max(2, q.split('\n').length))} className="input w-full resize-none !h-auto py-2 pe-11 leading-snug"
              placeholder={blocked ? (canAsk ? 'Paused: budget used' : 'Viewers can’t ask') : 'Ask about errors, latency, releases, jobs…'} disabled={!!blocked} value={q} onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); askQuestion(q); } }} />
            {running
              ? <button type="button" className="absolute right-2 bottom-2 btn h-7 w-7 !p-0 justify-center" title="Stop" onClick={() => abort.current?.abort()}><Square size={12} fill="currentColor" /></button>
              : <button className="absolute right-2 bottom-2 btn btn-primary h-7 w-7 !p-0 justify-center" title="Send (Enter)" disabled={!q.trim()}><ArrowUp size={14} /></button>}
          </form>
          <div className="text-[10.5px] text-mute mt-1.5 leading-snug">Your question and the data the tools return are sent to {cfg.data?.provider === 'openai' ? 'your OpenAI-compatible endpoint' : cfg.data?.provider === 'gemini' ? 'Google' : 'Anthropic'}. Enter to send, Shift+Enter for a new line.</div>
        </div>
      )}
    </aside>
  );
}

function SetUp({ onClose }: { onClose: () => void }) {
  const nav = useNavigate();
  const link = useLinkQS();
  return (
    <div className="flex flex-col gap-3 mt-2 text-[13px]">
      <div className="text-ink2 leading-relaxed">Ask Obzeri needs a language model. Connect Anthropic (Claude), Google Gemini or any OpenAI-compatible endpoint, including a local model through Ollama, and it will answer questions from this project's telemetry.</div>
      <div><button className="btn btn-primary" onClick={() => { onClose(); nav(link('/integrations/ai')); }}>Set up Ask Obzeri<ChevronRight size={13} /></button></div>
    </div>
  );
}

// ---------------------------------------------------------------- one question and its answer

function TurnView({ turn, onAsk, last }: { turn: Turn; onAsk: (q: string) => void; last: boolean }) {
  const [showSteps, setShowSteps] = useState(false);
  const secs = ((turn.ended ?? Date.now()) - turn.started) / 1000;
  const expanded = showSteps || (turn.running && !turn.answer);
  return (
    <div className="flex flex-col gap-2.5">
      <div className="self-end max-w-[88%] rounded-xl rounded-br-sm bg-[#22222e] px-3 py-2 text-[13px] whitespace-pre-wrap" dir="auto">{turn.question}</div>

      {(turn.steps.length > 0 || turn.running) && (
        <div className="rounded-lg border border-line bg-[#121219]">
          <button className="w-full flex items-center gap-2 px-3 py-2 text-[12px] text-ink2 hover:text-ink" onClick={() => setShowSteps((s) => !s)}>
            {turn.running && !turn.answer ? <span className="w-3 h-3 rounded-full border-2 border-brand border-t-transparent animate-spin" /> : <Check size={13} className="text-[#5fd38a]" />}
            <span className="flex-1 text-left">
              {turn.running && !turn.answer ? (turn.steps.length ? (TOOL_LABEL[turn.steps.at(-1)!.tool] || turn.steps.at(-1)!.tool) + '…' : 'Thinking…') : `Read ${turn.steps.length} source${turn.steps.length === 1 ? '' : 's'} · ${secs.toFixed(1)}s${turn.usage ? ` · ${usageText(turn.usage)}` : ''}`}
            </span>
            <ChevronRight size={13} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />
          </button>
          {expanded && (
            <div className="px-3 pb-2.5 flex flex-col gap-1.5 border-t border-line pt-2">
              {turn.notes.map((n, i) => <div key={`n${i}`} className="text-[12px] text-mute italic" dir="auto">{n}</div>)}
              {turn.steps.map((s) => (
                <div key={s.id} className="flex items-start gap-2 text-[12px]">
                  <span className="mt-[3px] shrink-0">{!s.done ? <span className="block w-2.5 h-2.5 rounded-full border-2 border-mute border-t-transparent animate-spin" /> : s.done.ok ? <Check size={11} className="text-[#5fd38a]" /> : <AlertTriangle size={11} className="text-[#ffb547]" />}</span>
                  <div className="min-w-0 flex-1">
                    <div className="text-ink2">{TOOL_LABEL[s.tool] || s.tool} <span className="mono text-mute text-[11px]">{s.tool}</span></div>
                    {argText(s.input) && <div className="mono text-[11px] text-mute break-all">{argText(s.input)}</div>}
                  </div>
                  {s.done && <span className="text-mute text-[11px] shrink-0">{s.done.summary} · {s.done.ms}ms</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {turn.answer && <AnswerCard a={turn.answer} onAsk={onAsk} showFollowUps={last && !turn.running} />}
      {turn.error && !turn.answer && <div className="rounded-lg border border-[#5a2a2a] bg-[#1d1214] px-3 py-2 text-[12.5px] text-[#ff9c9c]" dir="auto">{turn.error}</div>}
    </div>
  );
}

/** "14.2k tokens · $0.06", the cost of one question. */
function usageText(u: NonNullable<Turn['usage']>): string {
  const t = fmtTokens(u.tokens.input + u.tokens.output);
  const cost = u.cost == null ? '' : ` · $${u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)}`;
  return `${t} tokens${cost}${u.capped ? ' · stopped at the limit' : ''}`;
}

const CONF: Record<Answer['confidence'], { label: string; color: string }> = {
  high: { label: 'High confidence', color: '#5fd38a' }, medium: { label: 'Medium confidence', color: '#ffb547' }, low: { label: 'Low confidence', color: '#ff8a8a' },
};
const LINK_ICON: Record<LinkKind, typeof Activity> = { execution: Activity, trace: GitBranch, error: Bug, operation: Activity, release: Rocket, issue: ListTodo };

function linkTo(l: Answer['links'][number]): string {
  const e = encodeURIComponent;
  switch (l.kind) {
    case 'execution': return `/executions/${e(l.ref)}`;
    case 'trace': return `/traces/${e(l.ref)}`;
    case 'error': return `/errors/${e(l.ref)}`;
    case 'operation': return `/operations/${l.opKind || 'http'}/${e(l.service || '')}/${e(l.ref)}`;
    case 'release': return `/releases?service=${e(l.service || '')}&version=${e(l.ref)}`;
    case 'issue': return `/issues/${e(l.ref)}`;
  }
}

function Section({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-wider text-mute font-medium">{icon}{title}</div>
      {children}
    </div>
  );
}

function AnswerCard({ a, onAsk, showFollowUps }: { a: Answer; onAsk: (q: string) => void; showFollowUps: boolean }) {
  const nav = useNavigate();
  const link = useLinkQS();
  const conf = CONF[a.confidence];
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[13.3px] text-ink"><Markdown text={a.summary} /></div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="pill !text-[11px] inline-flex items-center gap-1.5" title={a.confidenceReason} style={{ borderColor: `${conf.color}55`, color: conf.color }}>
          <span className="w-1.5 h-1.5 rounded-full" style={{ background: conf.color }} />{conf.label}
        </span>
        {a.timeRange && (
          <span className="pill !text-[11px] inline-flex items-center gap-1" title={`${new Date(a.timeRange.from).toLocaleString()} → ${new Date(a.timeRange.to).toLocaleString()}`}>
            <Clock size={11} />{windowLabel(a.timeRange.minutes)}
          </span>
        )}
      </div>
      <div className="text-[11.5px] text-mute -mt-1.5" dir="auto">{a.confidenceReason}</div>

      {a.evidence.length > 0 && (
        <Section title="Evidence" icon={<ShieldCheck size={11} />}>
          <div className="rounded-lg border border-line divide-y divide-[#22222c]">
            {a.evidence.map((e, i) => (
              <div key={i} className="px-3 py-1.5 flex items-baseline gap-3 text-[12.3px]">
                <span className="flex-1 text-ink2" dir="auto">{e.claim}</span>
                <span className="mono text-ink text-[12px] text-right" dir="auto">{e.value}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      {a.links.length > 0 && (
        <Section title="Open in Obzerver" icon={<Link2 size={11} />}>
          <div className="flex flex-col gap-1">
            {a.links.map((l, i) => {
              const Icon = LINK_ICON[l.kind];
              return (
                <button key={i} onClick={() => nav(link(linkTo(l)))} className="flex items-center gap-2 rounded-md border border-line hover:border-line2 hover:bg-panel2 px-2.5 py-1.5 text-left text-[12.3px]">
                  <Icon size={13} className="text-mute shrink-0" />
                  <span className="text-mute text-[11px] w-[62px] shrink-0">{l.kind}</span>
                  <span className="flex-1 truncate" dir="auto">{l.label}</span>
                  <ChevronRight size={12} className="text-mute" />
                </button>
              );
            })}
          </div>
        </Section>
      )}

      <Section title="Data sources" icon={<Activity size={11} />}>
        <div className="flex flex-wrap gap-1">
          {a.sources.length ? a.sources.map((s) => <span key={s.tool} className="pill mono !text-[10.5px]" title={TOOL_LABEL[s.tool]}>{s.tool}{s.calls > 1 ? ` ×${s.calls}` : ''}</span>) : <span className="text-mute text-[12px]">none: this answer did not read any data</span>}
        </div>
      </Section>

      {a.checks.length > 0 && (
        <div className="text-[11.5px] text-[#ffb547] flex items-start gap-1.5"><AlertTriangle size={12} className="mt-0.5 shrink-0" /><span>Checked by Obzerver: {a.checks.join(' ')}</span></div>
      )}

      {showFollowUps && a.followUps.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {a.followUps.map((f) => <button key={f} className="rounded-full border border-line hover:border-line2 hover:bg-panel2 px-2.5 py-1 text-[12px] text-ink2 hover:text-ink" dir="auto" onClick={() => onAsk(f)}>{f}</button>)}
        </div>
      )}
    </div>
  );
}
