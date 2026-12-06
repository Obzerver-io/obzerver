import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** The project in the current URL (?project=…); "default" when absent. */
export function currentProject(): string {
  return new URLSearchParams(window.location.search).get('project') || 'default';
}

export async function api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init || {};
  const res = await fetch(path, {
    ...rest,
    headers: {
      ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-obzerver-project': currentProject(),
      ...(rest.headers || {}),
    },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('/api/auth')) {
    window.dispatchEvent(new Event('obz:unauthorized'));
  }
  if (!res.ok) {
    // Never empty: HTTP/2 has no status text, and not every error body has an `error`.
    let msg = res.statusText || `The server answered ${res.status}`;
    try { const b = await res.json(); msg = b.error || b.message || msg; } catch { /* not JSON */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204 || res.status === 202) return undefined as T;
  return res.json();
}

export function qs(params: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Fetch with loading state; refetches when the key changes or on `tick` (auto-refresh). */
export function useApi<T = any>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const id = ++seq.current;
    setLoading(true);
    try {
      const d = await api<T>(path);
      if (id === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (id === seq.current) setError(e as Error);
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [path]);
  useEffect(() => { load(); }, [load, ...deps]);
  // "Refresh stats" on an error box reloads everything on the page.
  useEffect(() => {
    const again = () => { void load(); };
    window.addEventListener('obz:refresh', again);
    return () => window.removeEventListener('obz:refresh', again);
  }, [load]);
  return { data, error, loading, reload: load, setData };
}

/** Where apps reach this server: what it says (OBZERVER_PUBLIC_URL, or the request's host), else the address the dashboard was opened at. */
export const serverOrigin = (endpoint?: string | null): string => endpoint || window.location.origin;
