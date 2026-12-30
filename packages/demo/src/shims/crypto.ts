// The parts of node:crypto the server uses, on Web Crypto (random) and @noble/hashes (sync SHA-256, HMAC, scrypt).
// test/demo.test.ts checks that every crypto.* the server calls is here.
import { Buffer } from 'buffer';
import { sha256 } from '@noble/hashes/sha256';
import { sha1 } from '@noble/hashes/sha1';
import { hmac } from '@noble/hashes/hmac';
import { scrypt } from '@noble/hashes/scrypt';

type Data = string | Uint8Array;
const bytes = (d: Data): Uint8Array => (typeof d === 'string' ? new TextEncoder().encode(d) : d);
const algo = (name: string) => (name.toLowerCase() === 'sha1' ? sha1 : sha256);
const out = (b: Uint8Array, enc?: string): string | Buffer => (enc ? Buffer.from(b).toString(enc as BufferEncoding) : Buffer.from(b));

export function randomBytes(n: number): Buffer {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Buffer.from(b);
}
export function randomUUID(): string { return crypto.randomUUID(); }
export function randomInt(a: number, b?: number): number { const [lo, hi] = b === undefined ? [0, a] : [a, b]; return lo + Math.floor(Math.random() * (hi - lo)); }

export function createHash(name: string) {
  const parts: Uint8Array[] = [];
  const h = {
    update(d: Data) { parts.push(bytes(d)); return h; },
    digest(enc?: string) {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) { all.set(p, o); o += p.length; }
      return out(algo(name)(all), enc) as any;
    },
  };
  return h;
}

export function createHmac(name: string, key: Data) {
  const m = hmac.create(algo(name), bytes(key));
  const h = { update(d: Data) { m.update(bytes(d)); return h; }, digest(enc?: string) { return out(m.digest(), enc) as any; } };
  return h;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) throw new RangeError('Input buffers must have the same byte length');
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** Account passwords (0.27.0). Same parameters and output as Node's, so a hash made either way checks either way. */
export function scryptSync(pw: Data, salt: Data, len: number, o: { N?: number; r?: number; p?: number } = {}): Buffer {
  return Buffer.from(scrypt(bytes(pw), bytes(salt), { N: o.N ?? 16384, r: o.r ?? 8, p: o.p ?? 1, dkLen: len }));
}

/** Stored credentials are only encrypted when OBZERVER_ENCRYPTION_KEY is set (0.33.0), which a browser never has. */
const noCipher = (): never => { throw new Error('The demo stores nothing encrypted'); };
export const createCipheriv = noCipher;
export const createDecipheriv = noCipher;

export default { randomBytes, randomUUID, randomInt, createHash, createHmac, timingSafeEqual, scryptSync, createCipheriv, createDecipheriv };
