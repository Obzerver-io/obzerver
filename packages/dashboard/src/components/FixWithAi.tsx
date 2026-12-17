// 0.26.1: "Fix with AI" on the investigation's suspect: one button, a menu. Copy the fix prompt (for any coding agent),
// open the same prompt in Cursor (a prompt link: Cursor fills it in and waits for you to send it), or copy
// a Claude Code command that starts a session with it. Nothing runs by itself.
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, ExternalLink, Sparkles, Terminal } from 'lucide-react';

/** Cursor refuses prompt links longer than this (the whole URL, encoded). */
const CURSOR_MAX = 8000;
export const cursorLink = (prompt: string) => `cursor://anysphere.cursor-deeplink/prompt?text=${encodeURIComponent(prompt)}`;
/** A shell command that starts Claude Code with the prompt: single-quoted, so nothing in it is expanded (bash, zsh). */
export const claudeCommand = (prompt: string) => `claude '${prompt.replace(/'/g, `'\\''`)}'`;

async function copy(t: string) {
  try { await navigator.clipboard.writeText(t); } catch {
    const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
}

export function FixWithAi({ prompt, small }: { prompt: string; small?: boolean }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const flash = (what: string) => { setDone(what); setTimeout(() => setDone(null), 1600); };
  const link = cursorLink(prompt);
  const tooLong = link.length > CURSOR_MAX;
  const item = 'w-full text-left flex items-start gap-2.5 px-3 py-2 rounded-md hover:bg-[#22222d] disabled:opacity-50 disabled:hover:bg-transparent';
  return (
    <div className="relative inline-flex" ref={ref}>
      <button type="button" className={`btn btn-primary btn-shimmer ${small ? 'h-7' : 'h-8'}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        title="Hand the fix to Claude Code, Cursor or any coding agent">
        {done ? <Check size={13} /> : <Sparkles size={13} />}{done === 'prompt' ? 'Prompt copied' : done === 'claude' ? 'Command copied' : 'Fix with AI'}
        <ChevronDown size={13} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-[calc(100%+6px)] z-30 w-[330px] rounded-lg border border-line2 bg-[#16161d] shadow-[0_12px_32px_rgba(0,0,0,.5)] p-1.5 text-[12.5px]">
          <button role="menuitem" type="button" className={item} onClick={async () => { await copy(prompt); flash('prompt'); setOpen(false); }}>
            <Copy size={14} className="mt-[2px] text-mute" /><span><span className="text-ink font-medium">Copy prompt</span><span className="block text-mute">Paste it into any coding agent, in the app's repository</span></span>
          </button>
          <button role="menuitem" type="button" className={item} disabled={tooLong} onClick={() => { window.location.href = link; setOpen(false); }}>
            <ExternalLink size={14} className="mt-[2px] text-mute" /><span><span className="text-ink font-medium">Open in Cursor</span><span className="block text-mute">{tooLong ? 'Too long for a Cursor link: copy the prompt instead' : 'Fills in the prompt; you review it and send it'}</span></span>
          </button>
          <button role="menuitem" type="button" className={item} onClick={async () => { await copy(claudeCommand(prompt)); flash('claude'); setOpen(false); }}>
            <Terminal size={14} className="mt-[2px] text-mute" /><span><span className="text-ink font-medium">Copy Claude Code command</span><span className="block text-mute">Run it in the repository: <span className="mono">claude '…'</span> starts a session with the prompt</span></span>
          </button>
        </div>
      )}
    </div>
  );
}
