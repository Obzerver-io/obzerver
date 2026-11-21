// API keys, per project. Two kinds:
//   ingest: apps send telemetry with it (OBZERVER_KEY). Optionally limited to one environment.
//   read:   scripts, CI and dashboards read the HTTP API with it (Authorization: Bearer obz_read_…), GET only.
// Only a SHA-256 hash is stored. The key is returned once, when it is created.
import type { Db } from './db.js';
import { hashSecret, randomKey, secretPrefix } from './db.js';

export type KeyKind = 'ingest' | 'read';
export const KEY_KINDS: KeyKind[] = ['ingest', 'read'];
const PREFIX: Record<KeyKind, string> = { ingest: 'obz_live', read: 'obz_read' };

export interface KeyInfo {
  id: number; name: string; kind: KeyKind; prefix: string; environment: string | null; expires: number | null;
  created: number; lastUsed: number | null; revoked: boolean; expired: boolean;
}

export interface NewKey { name?: string; kind?: string; environment?: string | null; expires?: number | null; expiresInDays?: number | null }

export class KeyError extends Error { readonly statusCode = 400; }

const ENV = /^[A-Za-z0-9][\w.-]{0,39}$/;

export function createKey(db: Db, input: NewKey, now = Date.now()): { id: number; key: string; info: KeyInfo } {
  const kind = (input.kind ?? 'ingest') as KeyKind;
  if (!KEY_KINDS.includes(kind)) throw new KeyError(`Unknown key kind "${input.kind}" (ingest or read)`);
  const name = String(input.name ?? '').trim().slice(0, 60) || (kind === 'read' ? 'read key' : 'key');
  const environment = input.environment ? String(input.environment).trim() : null;
  if (environment && !ENV.test(environment)) throw new KeyError('Environment names are letters, digits, dots, dashes and underscores (e.g. production)');
  if (environment && kind !== 'ingest') throw new KeyError('Only ingest keys are limited to an environment');
  let expires = input.expires ?? null;
  if (input.expiresInDays != null && input.expiresInDays !== 0) {
    const d = Number(input.expiresInDays);
    if (!(d > 0 && d <= 3650)) throw new KeyError('Expiry is between 1 and 3650 days');
    expires = now + d * 86400e3;
  }
  if (expires != null && !(Number(expires) > now)) throw new KeyError('The expiry date is in the past');
  const key = randomKey(PREFIX[kind]);
  const id = db.run('INSERT INTO keys(name, kind, hash, prefix, environment, expires, created) VALUES(?, ?, ?, ?, ?, ?, ?)',
    name, kind, hashSecret(key), secretPrefix(key), environment, expires, now).lastId;
  return { id, key, info: listKeys(db, now).find((k) => k.id === id)! };
}

export function listKeys(db: Db, now = Date.now()): KeyInfo[] {
  return db.all<Record<string, any>>('SELECT id, name, kind, prefix, environment, expires, created, last_used, revoked FROM keys ORDER BY revoked, id').map((r) => ({
    id: r.id, name: r.name, kind: r.kind, prefix: r.prefix, environment: r.environment ?? null, expires: r.expires ?? null,
    created: r.created, lastUsed: r.last_used ?? null, revoked: !!r.revoked, expired: r.expires != null && r.expires <= now,
  }));
}

export function revokeKey(db: Db, id: number): boolean {
  return db.run('UPDATE keys SET revoked = 1 WHERE id = ? AND revoked = 0', id).changes > 0;
}

/** Replace a key with a new one that has the same name, kind and limits; the old one is revoked. */
export function rotateKey(db: Db, id: number): { id: number; key: string; info: KeyInfo } | null {
  const old = listKeys(db).find((k) => k.id === id && !k.revoked);
  if (!old) return null;
  const days = old.expires ? Math.max(1, Math.round((old.expires - old.created) / 86400e3)) : null;
  return db.tx(() => {
    revokeKey(db, id);
    return createKey(db, { name: old.name, kind: old.kind, environment: old.environment, expiresInDays: days });
  });
}

/** One row of the lookup used on every request. */
export interface KeyMatch { slug: string; id: number; kind: KeyKind; environment: string | null; expires: number | null }

export function keyRows(db: Db): Array<{ hash: string; id: number; kind: KeyKind; environment: string | null; expires: number | null }> {
  return db.all('SELECT hash, id, kind, environment, expires FROM keys WHERE revoked = 0');
}
