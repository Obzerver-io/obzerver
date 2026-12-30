// 0.33.0: credentials Obzerver stores for you, encrypted at rest: issue tracker tokens, the Ask Obzeri key, sign-in
// client secrets, the SMTP address, provider billing keys, Slack and webhook URLs, and (Obzerver Plus) SQL Server
// passwords. A copy of the database is then no use for reaching any of them.
//
// Where the key comes from: OBZERVER_ENCRYPTION_KEY when it is set; otherwise `encryption.key` next to the database, made
// on a new server's first start. A server from before 0.33.0 has neither and stays as it was, unless the variable says
// `auto` (make the file) or a key of its own. `off` writes everything back as plain text and keeps it that way.
//
// AES-256-GCM, with a key derived (scrypt) from that text. A sealed value is `enc:v1:<key id>:<iv>:<data>`, bound to the
// place it is stored in, so it can't be moved to another setting. The key id says which key opens it: to change the key,
// start once with the new one and the old one in OBZERVER_ENCRYPTION_KEY_PREVIOUS (the file's key needs no such step). At
// every start what is stored is brought to the current key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.js';

const MARK = 'enc:v1:';
export const MIN_KEY = 16;
export const KEY_FILE = 'encryption.key';

/** Something about the encryption key stops the server from starting; the message says what to do. */
export class VaultError extends Error {}

export interface Key { id: string; key: Buffer }

const derived = new Map<string, Key>();
function derive(text: string, name: string): Key {
  const hit = derived.get(text);
  if (hit) return hit;
  if (text.length < MIN_KEY) throw new VaultError(`${name} is too short: use at least ${MIN_KEY} characters, for example the output of \`openssl rand -base64 32\`.`);
  // The salt is fixed: the same text must give the same key on every start, with nothing else to keep.
  const key = crypto.scryptSync(text, 'obzerver credentials v1', 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const k = { key, id: crypto.createHash('sha256').update('id:').update(key).digest('hex').slice(0, 8) };
  derived.set(text, k);
  return k;
}
const envText = (name: string) => (process.env[name] ?? '').trim();
const mode = (): 'off' | 'file' | 'env' => { const t = envText('OBZERVER_ENCRYPTION_KEY').toLowerCase(); return t === 'off' ? 'off' : !t || t === 'auto' ? 'file' : 'env'; };

/** Keys read from key files in this process, by id: for values opened without their database at hand. */
const fileKeys = new Map<string, Key>();

/** The key file's key for a database file: next to it, or, for a project's database, next to the main one. */
export function readFileKey(dbFile: string): Key | null {
  if (dbFile === ':memory:') return null;
  const dir = path.dirname(path.resolve(dbFile));
  const file = [path.join(dir, KEY_FILE), ...(path.basename(dir) === 'projects' ? [path.join(dir, '..', KEY_FILE)] : [])].find((f) => fs.existsSync(f));
  if (!file) return null;
  const k = derive(fs.readFileSync(file, 'utf8').trim(), file);
  fileKeys.set(k.id, k);
  return k;
}

/** Before the main database is opened: a new server (or `auto`) gets a key file, unless it has one or a key is set. */
export function ensureKeyFile(dbFile: string): void {
  if (dbFile === ':memory:' || mode() !== 'file') return;
  const wanted = envText('OBZERVER_ENCRYPTION_KEY').toLowerCase() === 'auto';
  if (!wanted && fs.existsSync(dbFile)) return;
  const dir = path.dirname(path.resolve(dbFile));
  const file = path.join(dir, KEY_FILE);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(dir, { recursive: true });
  // Readable by the server's own user only.
  fs.writeFileSync(file, `${crypto.randomBytes(32).toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
}

/** What a value's database says about keys. */
type Home = Pick<Db, 'fileKey'> | null | undefined;
const current = (db: Home): Key | null => {
  const m = mode();
  return m === 'off' ? null : m === 'env' ? derive(envText('OBZERVER_ENCRYPTION_KEY'), 'OBZERVER_ENCRYPTION_KEY') : db?.fileKey ?? null;
};
const previous = (): Key | null => { const t = envText('OBZERVER_ENCRYPTION_KEY_PREVIOUS'); return t ? derive(t, 'OBZERVER_ENCRYPTION_KEY_PREVIOUS') : null; };
const keyById = (id: string, db: Home): Key | undefined => [current(db), previous(), db ? db.fileKey : fileKeys.get(id)].find((k) => k?.id === id) ?? undefined;

/** The id of the key in use, or null when credentials are stored as plain text. Not secret. */
export const encryptionKeyId = (db?: Home): string | null => current(db)?.id ?? null;
/** Where the key in use comes from. */
export const encryptionSource = (db: Home): 'env' | 'file' | null => (current(db) ? mode() as 'env' | 'file' : null);

/** Which key a stored value is sealed with, or null when it is plain. */
export const sealedWith = (stored: string): string | null => (stored.startsWith(MARK) ? stored.slice(MARK.length).split(':')[0] : null);

/** The value to store. Plain when there is no key. `where` is the place it is stored in ("settings.ai"). */
export function seal(plain: string, where: string, db?: Home): string {
  const k = current(db);
  if (!k || !plain) return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k.key, iv);
  c.setAAD(Buffer.from(where));
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()]);
  return `${MARK}${k.id}:${iv.toString('base64url')}:${data.toString('base64url')}`;
}

/** The value that was sealed (plain values come back as they are). Throws when no key opens it. */
export function open(stored: string, where: string, db?: Home): string {
  const id = sealedWith(stored);
  if (id === null) return stored;
  const k = keyById(id, db);
  if (!k) throw new VaultError(`${where} is encrypted with key ${id}, which isn't set.`);
  const [, iv, data] = stored.slice(MARK.length).split(':').map((x) => Buffer.from(x, 'base64url'));
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', k.key, iv);
    d.setAAD(Buffer.from(where));
    d.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString('utf8');
  } catch { throw new VaultError(`${where} can't be decrypted: it was changed or damaged.`); }
}

// ---------------------------------------------------------------- what is sealed

/** Settings that hold credentials: getSetting and setSetting open and seal them. */
export const SECRET_SETTINGS: ReadonlySet<string> = new Set(['ai', 'trackers', 'sso_providers', 'smtp_url', 'llm_billing', 'session_secret']);

/** A column that holds credentials. `needs`: whether a value is worth sealing. `empty`: what is left when it can't be opened. */
export interface SecretColumn { table: string; column: string; empty: string; needs?: (plain: string) => boolean }
/** Channels hold a credential when one of them has an address to post to (a Slack or webhook URL). */
const hasUrl = (json: string): boolean => /"url"\s*:\s*"[^"]/.test(json);
const INAPP = '[{"type":"inapp"}]';
const COLUMNS: SecretColumn[] = [
  { table: 'alert_rules', column: 'channels', empty: INAPP, needs: hasUrl },
  { table: 'slos', column: 'channels', empty: INAPP, needs: hasUrl },
];
/** Columns of a feature (Obzerver Plus's SQL Server passwords). */
export function addSecretColumns(cols: SecretColumn[]): void {
  for (const c of cols) if (!COLUMNS.some((x) => x.table === c.table && x.column === c.column)) COLUMNS.push(c);
}

export const sealChannels = (channels: unknown, table: 'alert_rules' | 'slos', db: Home): string => {
  const json = JSON.stringify(channels);
  return hasUrl(json) ? seal(json, `${table}.channels`, db) : json;
};
export const openChannels = (stored: string | null | undefined, table: 'alert_rules' | 'slos'): string => (stored ? open(stored, `${table}.channels`) : '');

// ---------------------------------------------------------------- at start

/**
 * Bring everything stored in one database to the current key. Nothing is written when a value can't be opened: the
 * server stops instead, because carrying on would overwrite credentials that the right key still opens. With `forget`
 * (the key is lost for good) those values are cleared, to be entered again. Returns how many were rewritten and cleared.
 */
export function sealStored(db: Db, { forget = false }: { forget?: boolean } = {}): { rewritten: number; forgotten: string[] } {
  const want = encryptionKeyId(db);
  const writes: Array<() => void> = [];
  const forgotten: string[] = [];
  const lost = new Set<string>();
  let damaged: string | null = null;
  const visit = (stored: string, where: string, needs: (plain: string) => boolean, write: (v: string) => void, clear: () => void) => {
    const have = sealedWith(stored);
    if (have === null && (want === null || !needs(stored))) return;
    let plain: string;
    try { plain = open(stored, where, db); } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      if (forget) { forgotten.push(where); writes.push(clear); return; }
      if (keyById(have!, db)) damaged ??= e.message; else lost.add(have!);
      return;
    }
    if (have !== want) writes.push(() => write(seal(plain, where, db)));
  };

  for (const r of db.all<{ k: string; v: string | null }>('SELECT k, v FROM settings')) {
    if (!r.v || !SECRET_SETTINGS.has(r.k)) continue;
    visit(r.v, `settings.${r.k}`, () => true, (v) => db.run('UPDATE settings SET v = ? WHERE k = ?', v, r.k), () => db.run('DELETE FROM settings WHERE k = ?', r.k));
  }
  for (const c of COLUMNS) {
    if (!db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", c.table)) continue;
    const set = (v: string, id: number) => db.run(`UPDATE ${c.table} SET ${c.column} = ? WHERE rowid = ?`, v, id);
    for (const r of db.all<{ id: number; v: string | null }>(`SELECT rowid id, ${c.column} v FROM ${c.table}`)) {
      if (r.v) visit(r.v, `${c.table}.${c.column}`, c.needs ?? (() => true), (v) => set(v, r.id), () => set(c.empty, r.id));
    }
  }

  if (lost.size) {
    throw new VaultError(`The credentials stored in ${db.path} are encrypted with key ${[...lost].join(' and ')}, and ${want ? `the key in use is a different one (${want})` : 'that key isn\'t set'}.\n`
      + `If it was generated by the server, put its ${KEY_FILE} file back next to the database. Otherwise set OBZERVER_ENCRYPTION_KEY to it.\n`
      + 'To change keys, put the old one in OBZERVER_ENCRYPTION_KEY_PREVIOUS for one start.\n'
      + 'Lost the key? `obzerver encryption forget` clears those credentials, so you can enter them again. Your telemetry isn\'t encrypted and stays as it is.');
  }
  if (damaged) throw new VaultError(`${damaged} \`obzerver encryption forget\` clears it, so you can enter it again.`);
  if (!writes.length) return { rewritten: 0, forgotten };
  // secure_delete: the plain text is overwritten in the file, not only unlinked; then the write-ahead log is emptied.
  db.exec('PRAGMA secure_delete = ON');
  try { db.tx(() => { for (const w of writes) w(); }); } finally { db.exec('PRAGMA secure_delete = OFF'); }
  try { db.all('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* another connection is reading: the next checkpoint does it */ }
  return { rewritten: writes.length - forgotten.length, forgotten };
}
