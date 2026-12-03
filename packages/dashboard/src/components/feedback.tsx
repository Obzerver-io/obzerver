// Toasts (shadcn's Sonner) and confirmation dialogs (shadcn's AlertDialog) in place of window.alert,
// window.confirm and window.prompt. confirm() and ask() return promises, so a call site reads
// `if (!(await confirm('Delete it?'))) return;`.
import { useState, useSyncExternalStore } from 'react';
import * as AD from '@radix-ui/react-alert-dialog';
import { Toaster as Sonner, toast } from 'sonner';
import { AlertTriangle } from 'lucide-react';
import { Input } from './form';

export { toast };

/** Mounted once at the root: toasts in the middle of the bottom edge, in the dashboard's colors. */
export function Toaster() {
  return (
    <Sonner position="bottom-center" theme="dark" closeButton gap={8} offset={18}
      toastOptions={{ style: { background: 'rgba(24,24,31,.98)', border: '1px solid var(--color-line2)', color: 'var(--color-ink)', fontSize: '12.5px', borderRadius: 10 } }} />
  );
}

type Ask = {
  title: string;
  description?: string;
  confirmLabel?: string;
  danger?: boolean;
  /** When set, the user must type exactly this to confirm (e.g. a project's slug). */
  typeToConfirm?: string;
  resolve: (ok: boolean) => void;
};

let current: Ask | null = null;
const subs = new Set<() => void>();
const set = (a: Ask | null) => { current = a; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => subs.delete(f); };

/** Splits "Delete X? The rest explains." into a title and a description. */
function split(message: string): { title: string; description?: string } {
  const m = /^([^?\n]*\?)\s*([\s\S]*)$/.exec(message.trim());
  return m && m[2] ? { title: m[1], description: m[2] } : { title: message.trim() };
}

/** A yes/no question in a dialog. Resolves true when confirmed. */
export function confirm(message: string, opts: { confirmLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  current?.resolve(false);
  const danger = opts.danger ?? /^(delete|revoke|remove|disconnect|unlink|rotate|turn off)/i.test(message.trim());
  const label = opts.confirmLabel ?? (/^(\w+)/.exec(message.trim())?.[1] ?? 'Confirm');
  return new Promise((resolve) => set({ ...split(message), confirmLabel: label, danger, resolve }));
}

/** Confirmation that needs a word typed first, for what can't be undone. */
export function confirmTyped(message: string, word: string, opts: { confirmLabel?: string } = {}): Promise<boolean> {
  current?.resolve(false);
  return new Promise((resolve) => set({ ...split(message), confirmLabel: opts.confirmLabel ?? 'Delete', danger: true, typeToConfirm: word, resolve }));
}

/** Mounted once at the root: the dialog confirm() and confirmTyped() open. */
export function ConfirmHost() {
  const a = useSyncExternalStore(subscribe, () => current);
  const [typed, setTyped] = useState('');
  const close = (ok: boolean) => { a?.resolve(ok); setTyped(''); set(null); };
  const ready = !a?.typeToConfirm || typed === a.typeToConfirm;
  return (
    <AD.Root open={!!a} onOpenChange={(o) => { if (!o) close(false); }}>
      <AD.Portal>
        <AD.Overlay className="fixed inset-0 z-[300]" style={{ background: 'rgba(5,5,8,.7)' }} />
        <AD.Content className="fixed left-1/2 top-[22vh] -translate-x-1/2 z-[301] w-[min(440px,calc(100vw-32px))] card shadow-2xl p-5 flex flex-col gap-3 outline-none"
          onKeyDown={(e) => { if (e.key === 'Enter' && ready && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); close(true); } }}>
          <div className="flex items-center gap-3">
            {a?.danger && <span className="shrink-0 w-8 h-8 rounded-full inline-flex items-center justify-center" style={{ background: 'rgba(255,90,90,.12)', color: '#ff8a8a' }}><AlertTriangle size={15} /></span>}
            <AD.Title className="font-semibold text-[14px] leading-snug min-w-0">{a?.title}</AD.Title>
          </div>
          <AD.Description className={`text-[12.5px] text-ink2 leading-relaxed whitespace-pre-line ${a?.danger ? 'pl-11' : ''} ${a?.description ? '' : 'sr-only'}`}>{a?.description || a?.title}</AD.Description>
          {a?.typeToConfirm && (
            <label className="flex flex-col gap-1.5 text-[12px] text-ink2">
              <span>Type <span className="mono text-ink">{a.typeToConfirm}</span> to confirm</span>
              <Input className="input mono w-full" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
            </label>
          )}
          <div className="grid grid-cols-2 gap-2 pt-1">
            <AD.Cancel className="btn h-9 justify-center">Cancel</AD.Cancel>
            <AD.Action className={`btn h-9 justify-center ${a?.danger ? '' : 'btn-primary'} disabled:opacity-40`} disabled={!ready}
              style={a?.danger ? { background: '#d7334f', borderColor: '#d7334f', color: 'white' } : undefined}
              onClick={(e) => { e.preventDefault(); if (ready) close(true); }}>{a?.confirmLabel}</AD.Action>
          </div>
        </AD.Content>
      </AD.Portal>
    </AD.Root>
  );
}
