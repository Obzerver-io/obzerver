// The database servers apps talk to and their versions (reported by the SDK as it connects, 0.21.4). A server's
// second version is a change, an upgrade or a downgrade, shown like a release: on the Queries page, in an anomaly's
// evidence, and over MCP.
import type { Db } from './db.js';

export const SYSTEM_LABEL: Record<string, string> = { postgres: 'PostgreSQL', mysql: 'MySQL', mssql: 'SQL Server', mongodb: 'MongoDB', redis: 'Redis' };
const label = (system: string, product: string | null) => product || SYSTEM_LABEL[system] || system;

interface Row { service: string; system: string; host: string; db: string; version: string; product: string | null; detail: string | null; first_seen: number; last_seen: number }

/** Version strings compared number by number (16.10 is after 16.9). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}

export interface DbServer {
  system: string; label: string; host: string | null; db: string | null;
  version: string; detail: string | null; services: string[];
  /** Every version seen in the window, when more than one is (a rolling upgrade, or replicas on different versions). */
  versions: string[];
  /** The version before this one, and when this one first showed up. */
  previous: { version: string; changedAt: number; direction: 'upgrade' | 'downgrade' } | null;
  lastSeen: number;
}

const keyOf = (r: Row) => `${r.system}\u001f${r.host}\u001f${r.db}`;

function byServer(db: Db, service?: string): Map<string, Row[]> {
  const rows = db.all<Row>(`SELECT * FROM db_servers${service ? ' WHERE service = ?' : ''} ORDER BY first_seen`, ...(service ? [service] : []));
  const out = new Map<string, Row[]>();
  for (const r of rows) { const k = keyOf(r); out.set(k, [...(out.get(k) ?? []), r]); }
  return out;
}

/** The database servers seen in the window, with their current version and the change that led to it. */
export function databases(db: Db, w: { from: number; to: number; service?: string }): DbServer[] {
  const out: DbServer[] = [];
  for (const rows of byServer(db, w.service).values()) {
    const seen = rows.filter((r) => r.last_seen >= w.from && r.first_seen <= w.to);
    if (!seen.length) continue;
    const latest = seen.reduce((a, b) => (b.last_seen > a.last_seen || (b.last_seen === a.last_seen && b.first_seen > a.first_seen) ? b : a));
    // The versions in the order they appeared; the one before the latest's first sighting is what it replaced.
    const firsts = new Map<string, number>();
    for (const r of rows) firsts.set(r.version, Math.min(firsts.get(r.version) ?? Infinity, r.first_seen));
    const order = [...firsts.entries()].sort((a, b) => a[1] - b[1]).map(([v]) => v);
    const i = order.indexOf(latest.version);
    const prev = i > 0 ? order[i - 1] : null;
    out.push({
      system: latest.system, label: label(latest.system, latest.product), host: latest.host || null, db: latest.db || null,
      version: latest.version, detail: latest.detail, services: [...new Set(seen.map((r) => r.service))].sort(),
      versions: [...new Set(seen.map((r) => r.version))].sort(compareVersions),
      previous: prev ? { version: prev, changedAt: firsts.get(latest.version)!, direction: compareVersions(latest.version, prev) >= 0 ? 'upgrade' : 'downgrade' } : null,
      lastSeen: Math.max(...seen.map((r) => r.last_seen)),
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || (a.host ?? '').localeCompare(b.host ?? ''));
}

export interface DbChange { ts: number; system: string; label: string; host: string | null; db: string | null; from: string; to: string; direction: 'upgrade' | 'downgrade'; services: string[] }

/** Version changes that happened in the window (a server's later version first seen then), oldest first. */
export function changes(db: Db, w: { from: number; to: number; services?: string[] }): DbChange[] {
  const out: DbChange[] = [];
  for (const rows of byServer(db).values()) {
    const firsts = new Map<string, Row>();
    for (const r of rows) { const f = firsts.get(r.version); if (!f || r.first_seen < f.first_seen) firsts.set(r.version, r); }
    const order = [...firsts.values()].sort((a, b) => a.first_seen - b.first_seen);
    for (let i = 1; i < order.length; i++) {
      const cur = order[i], prev = order[i - 1];
      if (cur.first_seen < w.from || cur.first_seen > w.to) continue;
      const services = [...new Set(rows.filter((r) => r.version === cur.version).map((r) => r.service))].sort();
      if (w.services && !services.some((s) => w.services!.includes(s))) continue;
      out.push({ ts: cur.first_seen, system: cur.system, label: label(cur.system, cur.product), host: cur.host || null, db: cur.db || null, from: prev.version, to: cur.version,
        direction: compareVersions(cur.version, prev.version) >= 0 ? 'upgrade' : 'downgrade', services });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** "PostgreSQL on db-primary (shop)". */
export const serverName = (d: { label: string; host: string | null; db: string | null }) => `${d.label}${d.host ? ` on ${d.host}` : ''}${d.db ? ` (${d.db})` : ''}`;
