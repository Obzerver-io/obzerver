import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from './api';

export const RANGES = [
  { id: '15m', label: '15m', ms: 15 * 60e3 },
  { id: '1h', label: '1h', ms: 3600e3 },
  { id: '6h', label: '6h', ms: 6 * 3600e3 },
  { id: '24h', label: '24h', ms: 86400e3 },
  { id: '7d', label: '7d', ms: 7 * 86400e3 },
  { id: '30d', label: '30d', ms: 30 * 86400e3 },
];

export interface Meta {
  version: string;
  /** 0.23.3: optional features this project uses (shown in the sidebar once used). */
  uses?: { llm: boolean; sqlserver: boolean; iis: boolean };
  /** 0.28.1: the plan, and Obzerver Plus's features this server has (only while the license is valid). */
  plus?: { tier: 'free' | 'plus'; features: string[] };
  services: { id: string; lastSeen: number; frameworks: string[]; instances: string[]; environment: string; sdk: string; node: string }[];
  /** Environments apps report from (OBZERVER_ENV / NODE_ENV), most recent first. */
  environments?: { id: string; services: string[]; lastSeen: number }[];
  versions: { service: string; version: string; first: number; last: number }[];
  counts: { traces: number; errors: number; logs: number };
  unreadAlerts: number;
  openIssues: number;
  openSecrets?: number;
  /** 0.33.1: attacks that need a look. */
  openAttacks?: number;
  /** 0.33.2: packages with a critical or high known vulnerability. */
  openVulnerabilities?: number;
  openAnomalies?: number;
  /** Which mode visitors start in (OBZERVER_DASHBOARD_MODE). */
  defaultMode?: "simple" | "advanced";
  /** The usage plan and where this month stands (0.12+). */
  usage?: UsageSummary;
  /** Why Ask Obzeri can't take questions now (budget used), or null (0.13+). */
  aiBlocked?: string | null;
}

export type UsageState = 'unlimited' | 'ok' | 'paced' | 'reduced' | 'refused' | 'overage' | 'paused';
export type PlanFeature = 'logs' | 'alerts' | 'slos';
export interface UsageSummary {
  plan: 'self-hosted' | 'free' | 'pro' | 'scale' | 'enterprise';
  name: string;
  features: Record<PlanFeature, boolean>;
  included: number | null;
  used: number;
  pct: number | null;
  state: UsageState;
  reason: string | null;
}

interface Ctx {
  range: string;
  rangeMs: number;
  from: number;
  to: number;
  service: string;
  /** Environment filter ('' = all). */
  env: string;
  /** Only one tenant's traffic ('' = all); `tenantGuessed` when it's an email domain, not a tenant the app set. */
  tenant: string;
  tenantGuessed: boolean;
  /** Only one user's traffic ('' = all). */
  user: string;
  tick: number;
  live: boolean;
  setRange(r: string): void;
  setService(s: string): void;
  setEnv(e: string): void;
  setTenant(id: string, guessed?: boolean): void;
  setUser(id: string): void;
  setLive(v: boolean): void;
  setCustom(from: number, to: number): void;
  refresh(): void;
  /** Re-read /api/meta only (plan state, budgets), without reloading the page's data. */
  reloadMeta(): void;
  /** query string for the current window (from/to/service) */
  q: (extra?: Record<string, unknown>) => string;
  meta: Meta | null;
}

const C = createContext<Ctx>(null as unknown as Ctx);

export function WindowProvider({ children }: { children: ReactNode }) {
  const [sp, setSp] = useSearchParams();
  const range = sp.get('range') || '1h';
  const service = sp.get('service') || '';
  const env = sp.get('env') || '';
  const tenant = sp.get('tenant') || '';
  const tenantGuessed = !!tenant && sp.get('tenantGuessed') === '1';
  const user = sp.get('user') || '';
  const customFrom = Number(sp.get('from')) || 0;
  const customTo = Number(sp.get('to')) || 0;
  const [tick, setTick] = useState(0);
  // An error box's "Refresh stats" also moves the time window to now, like the refresh button.
  useEffect(() => {
    const bump = () => setTick((x) => x + 1);
    window.addEventListener('obz:refresh', bump);
    return () => window.removeEventListener('obz:refresh', bump);
  }, []);
  const [live, setLive] = useState(true);
  const [meta, setMeta] = useState<Meta | null>(null);
  const rangeMs = RANGES.find((r) => r.id === range)?.ms ?? 3600e3;

  useEffect(() => {
    if (!live || customFrom) return;
    const t = setInterval(() => setTick((x) => x + 1), 30000);
    return () => clearInterval(t);
  }, [live, customFrom]);

  useEffect(() => { api<Meta>('/api/meta').then(setMeta).catch(() => {}); }, [tick]);

  const { from, to } = useMemo(() => {
    if (customFrom && customTo) return { from: customFrom, to: customTo };
    const now = Date.now();
    return { from: now - rangeMs, to: now };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeMs, tick, customFrom, customTo]);

  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === '') next.delete(k); else next.set(k, v); }
    setSp(next, { replace: true });
  };

  const value: Ctx = {
    range: customFrom ? 'custom' : range, rangeMs: to - from, from, to, service, env, tenant, tenantGuessed, user, tick, live, meta,
    setRange: (r) => update({ range: r, from: null, to: null }),
    setService: (s) => update({ service: s }),
    // Switching environment keeps the app only if it reports from there too.
    setEnv: (e) => update({ env: e, ...(service && e && !meta?.environments?.find((x) => x.id === e)?.services.includes(service) ? { service: null } : {}) }),
    setTenant: (id, guessed = false) => update({ tenant: id, tenantGuessed: id && guessed ? '1' : null }),
    setUser: (id) => update({ user: id }),
    setLive,
    setCustom: (f, t) => update({ from: String(Math.round(f)), to: String(Math.round(t)) }),
    refresh: () => setTick((x) => x + 1),
    reloadMeta: () => { api<Meta>('/api/meta').then(setMeta).catch(() => {}); },
    q: (extra = {}) => {
      const p = new URLSearchParams({ from: String(from), to: String(to) });
      if (service) p.set('service', service);
      if (env) p.set('env', env);
      if (tenant) { p.set('tenant', tenant); if (tenantGuessed) p.set('tenantGuessed', '1'); }
      if (user) p.set('user', user);
      for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
      return `?${p}`;
    },
  };
  return <C.Provider value={value}>{children}</C.Provider>;
}

export const useWin = () => useContext(C);

/** Keep range/service when navigating. */
export function useLinkQS() {
  const [sp] = useSearchParams();
  return (path: string) => {
    const own = new URLSearchParams(path.split('?')[1] || '');
    const keep = new URLSearchParams();
    // Carry the project and time window along; a parameter the link sets itself wins.
    for (const k of ['project', 'range', 'service', 'env', 'from', 'to', 'tenant', 'tenantGuessed', 'user']) { const v = sp.get(k); if (v && !own.has(k)) keep.set(k, v); }
    const s = keep.toString();
    if (!s) return path;
    return path.includes('?') ? `${path}&${s}` : `${path}?${s}`;
  };
}
