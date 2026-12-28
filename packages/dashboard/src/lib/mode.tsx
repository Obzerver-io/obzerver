import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useWin, useLinkQS } from './ctx';

/** Simple: the dashboard in plain words for people who just want to know if their app is fine. Advanced: everything. */
export type Mode = 'simple' | 'advanced';

const KEY = 'obz.mode';
const stored = (): Mode | null => {
  const fromUrl = new URLSearchParams(window.location.search).get('mode');
  if (fromUrl === 'simple' || fromUrl === 'advanced') { try { localStorage.setItem(KEY, fromUrl); } catch { /* blocked */ } return fromUrl; }
  try { const v = localStorage.getItem(KEY); return v === 'simple' || v === 'advanced' ? v : null; } catch { return null; }
};

interface ModeCtx { mode: Mode | null; setMode(m: Mode): void }
const C = createContext<ModeCtx>({ mode: 'advanced', setMode: () => {} });

export function ModeProvider({ children }: { children: ReactNode }) {
  const win = useWin();
  const [chosen, setChosen] = useState<Mode | null>(stored);
  // Until the visitor picks one, the server's default applies (OBZERVER_DASHBOARD_MODE, simple unless set).
  const mode: Mode | null = chosen ?? win.meta?.defaultMode ?? (win.meta ? 'simple' : null);
  useEffect(() => { if (mode) document.documentElement.dataset.mode = mode; }, [mode]);
  const setMode = (m: Mode) => { setChosen(m); try { localStorage.setItem(KEY, m); } catch { /* blocked */ } };
  return <C.Provider value={{ mode, setMode }}>{children}</C.Provider>;
}

export const useMode = () => useContext(C);

/** Switch to Advanced and open a page there ("Open in Advanced" links). */
export function useOpenAdvanced() {
  const { setMode } = useMode();
  const nav = useNavigate();
  const link = useLinkQS();
  return (path: string) => { setMode('advanced'); nav(link(path)); };
}

/** Ask Obzeri from anywhere: opens the panel and asks. `title` (what the question is about: "Checkout p95 spike,
 *  14:20") starts a chat of its own under that name (0.32.10). */
export function askObzeri(question?: string, title?: string) {
  window.dispatchEvent(new CustomEvent('obz:ask', { detail: { question, title } }));
}
