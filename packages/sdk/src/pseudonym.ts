// 0.25.4: the key pseudonyms are made with. Derived from the app's ingest key, so the SDK needs no round trip and the
// server (which sees the key on every batch, and stores only its hash) can make the same tokens for OpenTelemetry data
// and for values typed into search. Without the ingest key, the tokens can't be recomputed from a guessed value.
import * as crypto from 'node:crypto';
import type { PiiKind } from './scrub';

export const PSEUDONYM_KINDS: PiiKind[] = ['email', 'phone', 'ip'];

/** The secret for one ingest key. */
export function pseudonymSecret(ingestKey: string): Buffer {
  return crypto.createHash('sha256').update(`obzerver/pseudonym/v1\u0000${ingestKey}`).digest();
}

/** An 8-character token for a normalized value. */
export function pseudonymToken(secret: Buffer, kind: PiiKind, value: string): string {
  return crypto.createHmac('sha256', secret).update(`${kind}\u0000${value}`).digest('hex').slice(0, 8);
}
