// 0.27.0: who is signed in, for the account menu, the account page and the team. Null on a server without accounts.
import { createContext, useContext, type ReactNode } from 'react';
import { Lock } from 'lucide-react';
import { api, currentProject } from './api';

export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export type ProjectRole = 'admin' | 'member' | 'viewer' | 'none';
export type Permission = 'data.view' | 'data.triage' | 'ask.use' | 'alerts.manage' | 'status.manage' | 'keys.manage' | 'settings.manage' | 'team.manage' | 'projects.manage';
export interface AuthUser { id: number; email: string; name: string; role: Role; projects: Record<string, ProjectRole>; password?: boolean; signIns?: string[] }
/** 0.27.3: a sign-in provider on the sign-in page. */
export interface SsoOption { id: string; kind: 'google' | 'microsoft' | 'github' | 'oidc'; name: string }
export interface AuthState { required: boolean; ok: boolean; setup: boolean; legacy: boolean; user: AuthUser | null; permissions?: Record<Role | 'none', Permission[]>; sso?: SsoOption[] }

const Ctx = createContext<{ auth: AuthState | null; refresh: () => void }>({ auth: null, refresh: () => {} });
export const AuthProvider = ({ auth, refresh, children }: { auth: AuthState | null; refresh: () => void; children: ReactNode }) => <Ctx.Provider value={{ auth, refresh }}>{children}</Ctx.Provider>;
export const useAuth = () => useContext(Ctx);

// 0.27.1: what the signed-in person may do, the same way the server decides it (permissions.ts). Things that need more
// than their role are hidden or disabled; the server refuses them either way. Without accounts, everything is allowed.
const ACCOUNT_WIDE: Permission[] = ['team.manage', 'projects.manage'];
export function roleIn(u: AuthUser, project = currentProject()): Role | ProjectRole {
  return u.role === 'owner' ? 'owner' : u.projects?.[project] ?? u.role;
}
/** `account`: for server-wide settings (email, AI provider, plan), which go by the account's own role. */
export function useCan(): (p: Permission, scope?: 'account') => boolean {
  const { auth } = useAuth();
  const u = auth?.user;
  return (p, scope) => {
    if (!u || !auth?.permissions) return true;
    const role = scope === 'account' || ACCOUNT_WIDE.includes(p) ? u.role : roleIn(u);
    return auth.permissions[role]?.includes(p) ?? false;
  };
}
/** The role in the project being looked at (null without accounts). */
export function useRole(): Role | ProjectRole | null {
  const { auth } = useAuth();
  return auth?.user ? roleIn(auth.user) : null;
}
export const ROLE_LABEL: Record<Role | ProjectRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer', none: 'No access' };

export async function signOut(): Promise<void> {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* signed out anyway */ }
  // 0.27.4: Ask Obzeri's conversation in this tab is the person's own: the next one to sign in starts fresh.
  try { for (const k of Object.keys(sessionStorage)) if (k.startsWith('obz.ask.')) sessionStorage.removeItem(k); } catch { /* blocked */ }
  window.location.assign(`${import.meta.env.BASE_URL.replace(/\/$/, '')}/`);
}

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

const NEEDS: Record<Permission, string> = {
  'data.view': 'a viewer', 'data.triage': 'a member', 'ask.use': 'a member', 'alerts.manage': 'a member', 'status.manage': 'an admin',
  'keys.manage': 'an admin', 'settings.manage': 'an admin', 'team.manage': 'an admin', 'projects.manage': 'an owner',
};
/** In place of controls someone's role doesn't allow: what they'd need. */
export function RoleNote({ perm, what, className = '', account }: { perm: Permission; what: string; className?: string; account?: boolean }) {
  const { auth } = useAuth();
  const here = useRole();
  const role = account ? auth?.user?.role ?? null : here;
  return (
    <div className={`inline-flex items-center gap-1.5 text-mute text-[12px] ${className}`}>
      <Lock size={12} />{`You are ${role === 'none' ? 'not in this project' : `${role === 'admin' ? 'an' : 'a'} ${ROLE_LABEL[role ?? 'viewer'].toLowerCase()}${account ? '' : ' here'}`}: ${what} takes ${NEEDS[perm]}${NEEDS[perm] === 'an owner' ? '' : ' or above'}.`}
    </div>
  );
}

/** Shows its children only to someone whose role in this project allows `perm` (else `fallback`). */
export function Can({ perm, children, fallback = null }: { perm: Permission; children: ReactNode; fallback?: ReactNode }) {
  return <>{useCan()(perm) ? children : fallback}</>;
}
