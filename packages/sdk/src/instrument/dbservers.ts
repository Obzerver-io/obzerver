// The database servers the app talks to, and their versions, as the drivers learn them for free while connecting:
// Postgres sends server_version with its connection parameters (read through pg), MySQL and MariaDB put it in the
// handshake (mysql2), SQL Server in its login acknowledgement (tedious). Nothing is queried. postgres.js keeps the
// parameters where the SDK can't reach them, and MongoDB only says its wire version, so neither reports one. Sent with every payload (service.databases), so the server can show
// "PostgreSQL 16.4" and notice when a database is upgraded.
import type { WireDatabase } from '../protocol';

const servers = new Map<string, WireDatabase>();
const MAX = 50;

/** The version's numbers ("16.4" from "16.4 (Ubuntu 16.4-1.pgdg24.04+1)", "10.11.6" from "10.11.6-MariaDB-0ubuntu…"). */
export function versionNumber(v: string): string | null {
  return /\d+(?:\.\d+){0,3}/.exec(v)?.[0] ?? null;
}

/** Records one database server's version; `raw` is what the server said, kept for its build details. */
export function noteServer(system: string, raw: unknown, where: { host?: unknown; db?: unknown; product?: string } = {}): void {
  if (typeof raw !== 'string' || !raw) return;
  const version = versionNumber(raw);
  if (!version) return;
  const host = typeof where.host === 'string' && where.host ? where.host.slice(0, 200) : undefined;
  const db = typeof where.db === 'string' && where.db ? where.db.slice(0, 200) : undefined;
  const key = `${system}\u001f${host ?? ''}\u001f${db ?? ''}`;
  const had = servers.get(key);
  if (had && had.version === version) return;
  if (!had && servers.size >= MAX) return;
  servers.set(key, { system, product: where.product, host, db, version, detail: raw.slice(0, 200) });
}

export function databases(): WireDatabase[] { return [...servers.values()]; }

/** For tests. */
export function resetServers(): void { servers.clear(); }
