import type { ReactNode } from 'react';
// 0.23.0: an LLM call opened in the waterfall: the conversation (system, user, assistant, tool), the model's answer
// and the tools it called, settings, tokens, cost, latency and time to first token.
import { useState } from 'react';
import { AlertTriangle, ShieldCheck, Wrench } from 'lucide-react';
import { ms } from '../lib/format';
import { CopyButton } from './ui';

const SCRUB_LABEL: Record<string, string> = { email: 'email', phone: 'phone number', card: 'card number', iban: 'IBAN', ssn: 'SSN', ip: 'IP address', secret: 'secret' };

export interface LlmMessage { role: string; content: string; toolCalls?: Array<{ name: string; args: string }>; toolCallId?: string }

const ROLE: Record<string, { label: string; color: string; bg: string }> = {
  system: { label: 'System', color: '#b0b4c3', bg: '#17171f' },
  developer: { label: 'Developer', color: '#b0b4c3', bg: '#17171f' },
  user: { label: 'User', color: '#8cbcff', bg: '#121a28' },
  assistant: { label: 'Assistant', color: '#7fe0b0', bg: '#11201a' },
  tool: { label: 'Tool result', color: '#ffc85a', bg: '#231c0e' },
  note: { label: '', color: '#8f96a8', bg: 'transparent' },
};

/** Dollars at a precision that fits the amount: fractions of a cent for one call, cents for anything over a dollar. */
export const usd = (v: number | null | undefined): string =>
  v == null ? '—' : v === 0 ? '$0' : v < 0.0001 ? '<$0.0001' : v < 0.01 ? `$${v.toFixed(4)}` : v < 1 ? `$${v.toFixed(3)}` : v < 1000 ? `$${v.toFixed(2)}` : `$${Math.round(v).toLocaleString('en-US')}`;
const tok = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString());

function Message({ m }: { m: LlmMessage }) {
  const r = ROLE[m.role] ?? ROLE.user;
  const [full, setFull] = useState(false);
  if (m.role === 'note') return <div className="text-mute italic text-[11.5px] px-1">{m.content}</div>;
  const long = m.content.length > 1200;
  return (
    <div className="rounded-md border border-line px-3 py-2 flex flex-col gap-1.5" style={{ background: r.bg }}>
      <div className="flex items-center gap-2 text-[10.5px] uppercase tracking-wider" style={{ color: r.color }}>
        {r.label}{m.toolCallId && <span className="mono normal-case text-mute">{m.toolCallId}</span>}
        <span className="ml-auto normal-case tracking-normal">{m.content && <CopyButton text={m.content} className="btn h-5 text-[10.5px]" />}</span>
      </div>
      {m.content && <div className="whitespace-pre-wrap break-words text-[12.5px] text-ink leading-[1.5]">{long && !full ? m.content.slice(0, 1200) + '…' : m.content}</div>}
      {long && <button className="text-[11px] text-accent self-start" onClick={() => setFull(!full)}>{full ? 'Show less' : `Show all (${m.content.length.toLocaleString()} characters)`}</button>}
      {m.toolCalls?.map((c, i) => (
        <div key={i} className="flex items-start gap-1.5 mono text-[11.5px]">
          <Wrench size={12} className="mt-[2px] shrink-0" style={{ color: '#ffc85a' }} />
          <span><span style={{ color: '#ffc85a' }}>{c.name}</span><span className="text-ink2">({c.args})</span></span>
        </div>
      ))}
    </div>
  );
}

export function LlmDetail({ a, duration, error }: { a: Record<string, any>; duration: number; error?: string }) {
  // 0.25.1: what the SDK took out of the conversation before it left the app (counts only).
  const scrubbed = Array.isArray(a.scrubbed) ? (a.scrubbed as Array<{ kind: string; count: number }>) : [];
  const messages: LlmMessage[] = Array.isArray(a.messages) ? a.messages : [];
  const out: LlmMessage | null = a.output && typeof a.output === 'object' ? a.output : null;
  const settings = a.settings && typeof a.settings === 'object' ? Object.entries(a.settings as Record<string, unknown>) : [];
  const tools: string[] = Array.isArray(a.tools) ? a.tools : [];
  const cell = (label: string, value: ReactNode, hint?: string) => (
    <div className="flex flex-col gap-0.5 min-w-[88px]" title={hint}><span className="text-mute text-[10.5px] uppercase tracking-wider">{label}</span><span className="num tabular-nums text-[13px] text-ink">{value}</span></div>
  );
  return (
    <div className="flex flex-col gap-3 text-[12px]">
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {cell('Model', <span className="mono text-[12px]">{a.responseModel && a.responseModel !== a.model ? `${a.model} → ${a.responseModel}` : a.model ?? '—'}</span>)}
        {cell('Provider', a.provider ?? '—')}
        {cell('Cost', usd(a.cost), a.cost == null ? 'No price for this model: add one in Settings' : a.pricedAs ? `Priced as ${a.pricedAs}` : undefined)}
        {cell('Input', tok(a.inputTokens) + (a.cacheReadTokens ? ` (${tok(a.cacheReadTokens)} cached)` : ''))}
        {cell('Output', tok(a.outputTokens) + (a.reasoningTokens ? ` (${tok(a.reasoningTokens)} reasoning)` : ''))}
        {cell('Latency', ms(duration))}
        {a.ttftMs != null && cell('First token', ms(a.ttftMs), 'Time to first token (streamed)')}
        {a.finishReason && cell('Finished', a.finishReason)}
      </div>
      {a.estimated && <div className="text-mute text-[11.5px]">Token counts estimated (the response had no usage).</div>}
      {error && <div className="text-[#ff9b9b] flex items-center gap-1.5"><AlertTriangle size={13} />{error}</div>}
      {(settings.length > 0 || tools.length > 0 || a.stream) && (
        <div className="flex flex-wrap gap-1.5">
          {a.stream && <span className="pill !text-[11px]">streamed</span>}
          {settings.map(([k, v]) => <span key={k} className="pill mono !text-[11px]"><span className="text-mute">{k}</span>&nbsp;{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>)}
          {tools.length > 0 && <span className="pill mono !text-[11px]" title={tools.join(', ')}><span className="text-mute">tools</span>&nbsp;{tools.slice(0, 6).join(', ')}{tools.length > 6 ? ` +${tools.length - 6}` : ''}</span>}
        </div>
      )}
      {messages.length > 0 || out ? (
        <div className="flex flex-col gap-1.5 max-w-[920px]">
          {messages.map((m, i) => <Message key={i} m={m} />)}
          {out && <><div className="text-mute text-[10.5px] uppercase tracking-wider mt-1">Response</div><Message m={out} /></>}
          {a.truncated && <div className="text-mute text-[11px]">Long content was shortened before sending.</div>}
          {scrubbed.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-mute mt-0.5">
              <ShieldCheck size={12} className="text-good" />Scrubbed in the app before sending:
              {scrubbed.map((x) => <span key={x.kind} className="pill !text-[10.5px]">{x.count} {SCRUB_LABEL[x.kind] ?? x.kind}{x.count > 1 && !(SCRUB_LABEL[x.kind] ?? x.kind).endsWith('s') ? 's' : ''}</span>)}
            </div>
          )}
        </div>
      ) : <div className="text-mute text-[11.5px]">{a.contentDropped === 'failed' ? 'Conversation not kept: this project keeps only failed calls\' conversations (Settings → LLM calls → LLM conversations).'
        : a.contentDropped === 'none' ? 'Conversation not kept: this project doesn\'t keep LLM conversations (Settings → LLM calls → LLM conversations).'
        : 'No prompt or response captured (content capture is off for this app).'}</div>}
    </div>
  );
}
