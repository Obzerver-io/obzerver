import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Sparkles, X, Plus, ArrowUp, Square, ChevronRight, Check, AlertTriangle, Clock, ShieldCheck,
  Activity, Bug, GitBranch, Rocket, ListTodo, Link2, History, Trash2, ArrowLeft,
} from 'lucide-react';
import { useApi, currentProject } from '../lib/api';
import { useLinkQS, useWin } from '../lib/ctx';
import { events as fmtTokens } from './Plan';
import { Markdown } from '../lib/markdown';
import { Textarea } from './form';
import { useCan, useAuth } from '../lib/auth';
import { ago } from '../lib/format';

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
  get_health: 'Checked overall health', get_baseline: 'Checked what is normal', list_secret_leaks: 'Checked for leaked secrets', list_attacks: 'Checked for attacks', list_vulnerabilities: 'Checked for known vulnerabilities', get_history: 'Read long-term history',
};

const windowLabel = (min: number) =>
  min >= 43200 ? `Last ${Math.round(min / 1440)} days` : min >= 1440 ? (min === 1440 ? 'Last 24 hours' : `Last ${Math.round(min / 1440)} days`) : min >= 60 ? `Last ${Math.round(min / 60)} hour${min >= 120 ? 's' : ''}` : `Last ${min} min`;

const argText = (input: Record<string, unknown>) =>
  Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ');

// 0.32.10: past chats. The last MAX_CHATS chats of a project are kept in this browser (localStorage), so "New chat"
// no longer throws one away; each tab remembers which one it has open (sessionStorage). A chat is named after where
// it started: the anomaly, investigation or forecast it was asked from, else its first question.
interface Chat { id: string; title: string; at: number; turns: Turn[] }
/** A question waiting for the one being answered; `title` names a new chat it starts. */
export interface AskRequest { question: string; title?: string }
const MAX_CHATS = 10;
// Per project and per signed-in user: someone else signing in on this browser doesn't see your chats.
let chatUser = 'local';
const chatsKey = () => `obz.ask.chats.${currentProject()}.${chatUser}`;
const openKey = () => `obz.ask.open-chat.${currentProject()}.${chatUser}`;
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const titleOf = (q: string) => { const t = q.replace(/\s+/g, ' ').trim(); return t.length > 60 ? `${t.slice(0, 57).trimEnd()}…` : t; };
const settle = (t: Turn): Turn => (t.running ? { ...t, running: false, ended: t.ended ?? Date.now(), error: t.answer ? t.error : t.error ?? 'Stopped.' } : t);
const lastAt = (c: Chat) => { const t = c.turns.at(-1); return t ? (t.ended ?? t.started) : c.at; };
function readChats(): Chat[] {
  try { const v = JSON.parse(localStorage.getItem(chatsKey()) || '[]'); return Array.isArray(v) ? (v as Chat[]).filter((c) => c && c.id && Array.isArray(c.turns)) : []; } catch { return []; }
}
function writeChats(list: Chat[]): void {
  let keep = [...list].sort((a, b) => lastAt(b) - lastAt(a)).slice(0, MAX_CHATS).map((c) => ({ ...c, turns: c.turns.slice(-20).map(settle) }));
  // Storage full: drop the oldest chats until it fits.
  for (;;) {
    try { localStorage.setItem(chatsKey(), JSON.stringify(keep)); return; } catch { if (keep.length <= 1) return; keep = keep.slice(0, -1); }
  }
}
/** Saves one chat into the list as stored now (another tab may have added its own since). Empty chats aren't kept. */
function saveChat(c: Chat): void { if (c.turns.length) writeChats([c, ...readChats().filter((x) => x.id !== c.id)]); }
function removeChat(id: string): void { writeChats(readChats().filter((x) => x.id !== id)); }
const blankChat = (title = ''): Chat => ({ id: newId(), title, at: Date.now(), turns: [] });
function initialChat(): Chat {
  // Before 0.32.10 a tab kept one chat in sessionStorage: it becomes the first past chat.
  try {
    const oldKey = `obz.ask.${currentProject()}`;
    const old = JSON.parse(sessionStorage.getItem(oldKey) || 'null') as Turn[] | null;
    sessionStorage.removeItem(oldKey);
    if (Array.isArray(old) && old.length) {
      const c: Chat = { id: newId(), title: titleOf(old[0].question), at: old[0].started, turns: old.map(settle) };
      saveChat(c);
      sessionStorage.setItem(openKey(), c.id);
    }
  } catch { /* storage blocked */ }
  let id: string | null = null;
  try { id = sessionStorage.getItem(openKey()); } catch { /* blocked */ }
  const found = id ? readChats().find((c) => c.id === id) : undefined;
  return found ? { ...found, turns: found.turns.map(settle) } : blankChat();
}

// ---------------------------------------------------------------- panel

export function AskPanel({ open, onClose, pending, onPending, simple }: { open: boolean; onClose: () => void; pending?: AskRequest | null; onPending?: () => void; simple?: boolean }) {
  // 0.27.1: viewers can read answers already given here, but asking takes a member or above.
  const canAsk = useCan()('ask.use');
  const cfg = useApi<{ configured: boolean; provider?: string; model?: string }>(open ? '/api/settings/ai' : null, [open]);
  const auth = useAuth().auth;
  chatUser = auth?.user ? `u${auth.user.id}` : 'local';
  const [chat, setChat] = useState<Chat>(initialChat);
  const turns = chat.turns;
  const [showChats, setShowChats] = useState(false);
  const [past, setPast] = useState<Chat[]>(readChats);
  const [queue, setQueue] = useState<AskRequest[]>([]);
  const win = useWin();
  const [q, setQ] = useState('');
  const abort = useRef<AbortController | null>(null);
  const busy = useRef(false); // set at once, before the turn shows as running: two quick sends don't both start
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const running = turns.some((t) => t.running);

  useEffect(() => {
    saveChat(chat);
    try { sessionStorage.setItem(openKey(), chat.id); } catch { /* blocked */ }
  }, [chat]);
  useEffect(() => { if (showChats) setPast(readChats()); }, [showChats]);
  useEffect(() => { if (open) setTimeout(() => input.current?.focus(), 50); }, [open]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }, [turns]);

  // A question asked from elsewhere ("Ask Obzeri about this"): asked as soon as the panel is ready, after the one being
  // answered. One that names what it's about (an anomaly, an investigation) starts a chat of its own.
  useEffect(() => {
    if (!open || !pending || !cfg.data) return;
    if (cfg.data.configured) askQuestion(pending.question, pending.title);
    onPending?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pending, cfg.data]);

  // 0.32.10: a question asked while another is being answered waits its turn instead of being dropped.
  useEffect(() => {
    if (running || !queue.length) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    askQuestion(next.question, next.title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, queue]);

  /** Patches the last question of chat `id`, if it is still the one open (switching chats stops the question first). */
  const patchLast = (id: string, fn: (t: Turn) => Turn) =>
    setChat((c) => (c.id !== id ? c : { ...c, turns: c.turns.map((t, i) => (i === c.turns.length - 1 ? fn(t) : t)) }));

  /** Stops a running question, keeps the chat, and opens another (a new one when `next` is not given). */
  function openChat(next?: Chat) {
    abort.current?.abort();
    abort.current = null;
    busy.current = false;
    saveChat({ ...chat, turns: chat.turns.map(settle) });
    setQueue([]);
    setChat(next ? { ...next, turns: next.turns.map(settle) } : blankChat());
    setShowChats(false);
    setQ('');
  }

  async function askQuestion(text: string, title?: string) {
    const question = text.trim();
    if (!question) return;
    setQ('');
    if (running || busy.current) { setQueue((qs) => [...qs, { question, title }]); return; }
    busy.current = true;
    setShowChats(false);
    // A question that names what it's about starts its own chat, unless this one is still empty.
    const fresh = !!title && turns.length > 0;
    const id = fresh ? newId() : chat.id;
    const history = fresh ? [] : turns.filter((t) => t.answer).slice(-4).flatMap((t) => [{ role: 'user', text: t.question }, { role: 'assistant', text: t.answer!.summary }]);
    const turn: Turn = { question, steps: [], notes: [], running: true, started: Date.now() };
    if (fresh) saveChat(chat);
    setChat((c) => (fresh ? { id, title: title!, at: Date.now(), turns: [turn] } : { ...c, title: c.title || title || titleOf(question), turns: [...c.turns, turn] }));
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
          if (e.type === 'step') patchLast(id, (t) => ({ ...t, steps: [...t.steps, { id: e.id, tool: e.tool, input: e.input }] }));
          else if (e.type === 'step_done') patchLast(id, (t) => ({ ...t, steps: t.steps.map((s) => (s.id === e.id ? { ...s, done: { ok: e.ok, summary: e.summary, ms: e.ms } } : s)) }));
          else if (e.type === 'note') patchLast(id, (t) => ({ ...t, notes: [...t.notes, e.text] }));
          else if (e.type === 'answer') patchLast(id, (t) => ({ ...t, answer: e.answer }));
          else if (e.type === 'error') patchLast(id, (t) => ({ ...t, error: e.message }));
          else if (e.type === 'usage') patchLast(id, (t) => ({ ...t, usage: { tokens: e.tokens, steps: e.steps, capped: e.capped, cost: e.cost ?? null } }));
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) patchLast(id, (t) => ({ ...t, error: (e as Error).message }));
      else patchLast(id, (t) => ({ ...t, error: t.answer ? undefined : 'Stopped.' }));
    } finally {
      patchLast(id, (t) => ({ ...t, running: false, ended: Date.now() }));
      abort.current = null;
      busy.current = false;
      // A budget may have just run out: the panel shows it before the next question.
      win.reloadMeta();
    }
  }

  if (!open) return null;
  const configured = cfg.data?.configured;
  const blocked = (canAsk ? null : "Asking Obzeri takes a member role or above in this project. Ask an admin to change your role.") ?? win.meta?.aiBlocked ?? null;
  return (
    <aside className="fixed top-0 right-0 bottom-0 w-[480px] max-w-[100vw] z-40 flex flex-col bg-[#0f0f15] border-l border-line2 shadow-2xl" aria-label="Ask Obzeri">
      <div className="h-[52px] shrink-0 flex items-center gap-2 pl-4 pr-2 border-b border-line">
        <Sparkles size={16} className="text-brand" />
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-[14px] leading-tight">Ask Obzeri</div>
          <div className="text-[11px] text-mute truncate" dir="auto">{!configured ? 'Not set up' : showChats ? 'Past chats' : chat.title || `Answers from this project's telemetry · ${cfg.data?.model}`}</div>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
        {configured && <button className={`btn btn-ghost h-7 !px-2 !gap-1.5 text-[12px] ${showChats ? 'text-ink bg-panel2' : ''}`} title="Past chats" aria-pressed={showChats} onClick={() => setShowChats((v) => !v)}><History size={14} className="shrink-0 block" /><span className="hidden min-[480px]:block leading-none [text-box:trim-both_cap_alphabetic]">History</span></button>}
        {(turns.length > 0 || showChats) && <button className="btn btn-ghost h-7 !px-2 !gap-1.5 text-[12px]" title="New chat" onClick={() => openChat()}><Plus size={14} className="shrink-0 block" /><span className="hidden min-[480px]:block leading-none [text-box:trim-both_cap_alphabetic]">New</span></button>}
        <button className="btn btn-ghost h-7 !px-2" title="Close (Esc)" onClick={onClose}><X size={15} /></button>
        </div>
      </div>

      <div ref={scroller} className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-5">
        {cfg.data && !configured && <SetUp onClose={onClose} />}
        {configured && showChats && (
          <ChatList chats={past} current={chat.id} running={running} onBack={() => setShowChats(false)}
            onOpen={(c) => (c.id === chat.id ? setShowChats(false) : openChat(c))}
            onDelete={(c) => { removeChat(c.id); setPast(readChats()); if (c.id === chat.id) { abort.current?.abort(); abort.current = null; busy.current = false; setQueue([]); setChat(blankChat()); } }} />
        )}
        {configured && !showChats && turns.length === 0 && (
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
        {!showChats && turns.map((t, i) => <TurnView key={i} turn={t} onAsk={(x) => askQuestion(x)} last={i === turns.length - 1} />)}
        {!showChats && queue.length > 0 && (
          <div className="flex flex-col gap-1.5 items-end">
            {queue.map((x, i) => (
              <div key={i} className="max-w-[88%] flex items-center gap-2 rounded-xl rounded-br-sm border border-dashed border-line2 px-3 py-1.5 text-[12.5px] text-ink2" dir="auto">
                <Clock size={12} className="text-mute shrink-0" /><span className="min-w-0 break-words">{x.question}</span>
                <span className="text-[11px] text-mute shrink-0">{x.title ? 'next, in a new chat' : 'next'}</span>
                <button type="button" className="text-mute hover:text-ink shrink-0" title="Don't ask" onClick={() => setQueue((qs) => qs.filter((_, j) => j !== i))}><X size={12} /></button>
              </div>
            ))}
          </div>
        )}
      </div>

      {configured && (
        <div className="shrink-0 border-t border-line p-3">
          {blocked && <div className="mb-2 rounded-lg border border-[#5a4320] bg-[#1d1810] px-3 py-2 text-[12px] text-[#f5c04e]">{blocked}</div>}
          <form className="relative" onSubmit={(e) => { e.preventDefault(); askQuestion(q); }}>
            <Textarea ref={input} dir="auto" rows={Math.min(6, Math.max(2, q.split('\n').length))} className="input w-full resize-none !h-auto py-2 pe-11 leading-snug"
              placeholder={blocked ? (canAsk ? 'Paused: budget used' : 'Viewers can’t ask') : running ? 'Ask the next question: it waits for this answer' : 'Ask about errors, latency, releases, jobs…'} disabled={!!blocked} value={q} onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); askQuestion(q); } }} />
            {running && !q.trim()
              ? <button type="button" className="absolute right-2 bottom-2 btn h-7 w-7 !p-0 justify-center" title="Stop" onClick={() => abort.current?.abort()}><Square size={12} fill="currentColor" /></button>
              : <button className="absolute right-2 bottom-2 btn btn-primary h-7 w-7 !p-0 justify-center" title="Send (Enter)" disabled={!q.trim()}><ArrowUp size={14} /></button>}
          </form>
          <div className="text-[10.5px] text-mute mt-1.5 leading-snug">Your question and the data the tools return are sent to {cfg.data?.provider === 'openai' ? 'your OpenAI-compatible endpoint' : cfg.data?.provider === 'gemini' ? 'Google' : 'Anthropic'}. Enter to send, Shift+Enter for a new line.</div>
        </div>
      )}
    </aside>
  );
}

/** 0.32.10: groups for the chat list, as ChatGPT and Copilot do it: Today, Yesterday, Previous 7 days, then by month. */
function dayGroup(ts: number, now = new Date()): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(new Date(ts))) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Previous 7 days';
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
}
/** The chat's last message, for the list: the last answer, else the question waiting for one. */
function lastMessage(c: Chat, answering: boolean): string {
  const t = c.turns.at(-1);
  if (!t) return '';
  if (answering) return `Answering: ${t.question}`;
  // Plain text: an answer is Markdown, and its marks (**, `, #, links) would show as characters here.
  return (t.answer?.summary || t.error || t.question)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`~]+/g, '').replace(/^\s*(#+|[-+>]|\d+\.)\s+/gm, '')
    .replace(/\s+/g, ' ').trim();
}

/** 0.32.10: the last chats kept in this browser, newest first, grouped by day. */
function ChatList({ chats, current, running, onOpen, onDelete, onBack }: { chats: Chat[]; current: string; running: boolean; onOpen: (c: Chat) => void; onDelete: (c: Chat) => void; onBack: () => void }) {
  const groups: Array<{ name: string; chats: Chat[] }> = [];
  for (const c of [...chats].sort((a, b) => lastAt(b) - lastAt(a))) {
    const name = dayGroup(lastAt(c));
    if (groups.at(-1)?.name === name) groups.at(-1)!.chats.push(c); else groups.push({ name, chats: [c] });
  }
  return (
    <div className="flex flex-col gap-3 -mx-1.5">
      <button className="self-start mx-1.5 text-[12px] text-mute hover:text-ink inline-flex items-center gap-1.5" onClick={onBack}><ArrowLeft size={13} />Back to the chat</button>
      {chats.length === 0
        ? <div className="mx-1.5 text-[13px] text-ink2 leading-relaxed">No past chats yet. When you start a new chat, the one you were in is kept here.</div>
        : groups.map((g) => (
          <div key={g.name} className="flex flex-col pt-2">
            <div className="px-2.5 pb-1 text-[11.5px] font-semibold text-ink">{g.name}</div>
            {g.chats.map((c) => {
              const n = c.turns.length;
              const open = c.id === current;
              return (
                <div key={c.id} className={`group relative flex items-center rounded-md ${open ? 'bg-[#22222e]' : 'hover:bg-panel2'}`}>
                  <button className="flex-1 min-w-0 px-2.5 py-1.5 text-left" title={`${c.title}\n${n} question${n === 1 ? '' : 's'} · ${new Date(lastAt(c)).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`} onClick={() => onOpen(c)}>
                    <div className="flex items-center gap-2">
                      <span className={`flex-1 min-w-0 truncate text-[13px] ${open ? 'text-ink' : 'text-ink2 group-hover:text-ink'}`} dir="auto">{c.title || c.turns[0]?.question || 'Chat'}</span>
                      {open && running
                        ? <span className="shrink-0 w-3 h-3 rounded-full border-2 border-brand border-t-transparent animate-spin group-hover:invisible" role="status" aria-label="Answering" />
                        : <span className="shrink-0 text-[11px] text-mute tabular-nums group-hover:invisible">{ago(lastAt(c))}</span>}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-mute" dir="auto">{lastMessage(c, open && running)}</div>
                  </button>
                  <button className="absolute right-1.5 top-1/2 -translate-y-1/2 h-6 w-6 rounded inline-flex items-center justify-center text-mute hover:text-[#ff9c9c] hover:bg-[#2a2a36] invisible group-hover:visible focus:visible" title="Delete this chat" onClick={() => onDelete(c)}><Trash2 size={13} /></button>
                </div>
              );
            })}
          </div>
        ))}
      <div className="mx-1.5 text-[11px] text-mute leading-snug">Your last {MAX_CHATS} chats in this project are kept in this browser. They aren't sent anywhere.</div>
    </div>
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
