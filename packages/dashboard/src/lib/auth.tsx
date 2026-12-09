// 0.27.0: who is signed in, for the account menu, the account page and the team. Null on a server without accounts.
import { createContext, useContext, type ReactNode } from 'react';
import { api } from './api';

export interface AuthUser { id: number; email: string; name: string; role: 'owner' | 'member' }
export interface AuthState { required: boolean; ok: boolean; setup: boolean; legacy: boolean; user: AuthUser | null }

const Ctx = createContext<{ auth: AuthState | null; refresh: () => void }>({ auth: null, refresh: () => {} });
export const AuthProvider = ({ auth, refresh, children }: { auth: AuthState | null; refresh: () => void; children: ReactNode }) => <Ctx.Provider value={{ auth, refresh }}>{children}</Ctx.Provider>;
export const useAuth = () => useContext(Ctx);

export async function signOut(): Promise<void> {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* signed out anyway */ }
  window.location.assign(`${import.meta.env.BASE_URL.replace(/\/$/, '')}/`);
}

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
