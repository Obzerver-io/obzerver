export function ms(v: number | null | undefined, digits?: number): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (v >= 60000) return `${(v / 60000).toFixed(1)}m`;
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}s`;
  if (v >= 100) return `${v.toFixed(digits ?? 0)}ms`;
  if (v >= 10) return `${v.toFixed(digits ?? 1)}ms`;
  return `${v.toFixed(digits ?? 2)}ms`;
}

export function num(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
  if (Number.isInteger(v)) return v.toLocaleString();
  return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export function pct(v: number | null | undefined, d = 2): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (v === 0) return '0%';
  if (v < 0.01) return '<0.01%';
  return `${v.toFixed(v >= 10 ? 1 : d)}%`;
}

export function bytes(v: number | null | undefined): string {
  if (v == null) return '—';
  if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`;
  if (v >= 1048576) return `${(v / 1048576).toFixed(0)} MB`;
  return `${(v / 1024).toFixed(0)} KB`;
}

export function ago(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 0) return 'just now';
  if (d < 60e3) return `${Math.max(1, Math.round(d / 1000))}s ago`;
  if (d < 3600e3) return `${Math.round(d / 60e3)}m ago`;
  if (d < 86400e3) return `${Math.round(d / 3600e3)}h ago`;
  return `${Math.round(d / 86400e3)}d ago`;
}

/** The full date and time, for tooltips: "Tue, Dec 1, 2026, 10:25:28 GMT+2". */
export function exactTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' });
}

export function time(ts: number, withDate = false): string {
  const d = new Date(ts);
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  if (!withDate) return t;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
}

export function axisTime(ts: number, spanMs: number): string {
  const d = new Date(ts);
  if (spanMs > 2 * 86400e3) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function delta(cur: number | null | undefined, prev: number | null | undefined): { text: string; dir: 'up' | 'down' | 'flat' } | null {
  if (cur == null || prev == null || !Number.isFinite(cur) || !Number.isFinite(prev) || prev === 0) return null;
  const ch = ((cur - prev) / prev) * 100;
  if (Math.abs(ch) < 1) return { text: '±0%', dir: 'flat' };
  return { text: `${ch > 0 ? '+' : ''}${ch.toFixed(0)}%`, dir: ch > 0 ? 'up' : 'down' };
}

export function statusColor(s: number | null | undefined): string {
  if (s == null) return 'var(--color-mute)';
  if (s >= 500) return 'var(--color-crit)';
  if (s >= 400) return 'var(--color-warn)';
  return 'var(--color-good)';
}

export const enc = encodeURIComponent;

/** The link to a tenant's page; a tenant guessed from the email domain says so. */
export const tenantLink = (name: string, guessed?: boolean): string => `/tenants/${enc(name)}${guessed ? '?guessed=1' : ''}`;
