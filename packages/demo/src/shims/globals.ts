// Node globals the server reads, for the browser. Imported before the server.
import { Buffer } from 'buffer';
const g = globalThis as any;
g.Buffer ??= Buffer;
g.global ??= g;

// The buffer polyfill knows base64 but not base64url, which the server uses for keys and tokens.
const toString = Buffer.prototype.toString;
Buffer.prototype.toString = function (this: Buffer, enc?: string, ...rest: number[]) {
  if (enc === 'base64url') return toString.call(this, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return toString.call(this, enc as BufferEncoding, ...rest);
} as typeof Buffer.prototype.toString;
const from = Buffer.from.bind(Buffer) as (...a: unknown[]) => Buffer;
(Buffer as unknown as { from: unknown }).from = (v: unknown, enc?: unknown, ...rest: unknown[]) =>
  typeof v === 'string' && enc === 'base64url' ? from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64') : from(v, enc, ...rest);
const isEncoding = Buffer.isEncoding.bind(Buffer);
Buffer.isEncoding = (e: string) => e === 'base64url' || isEncoding(e);
g.setImmediate ??= (fn: (...a: unknown[]) => void, ...a: unknown[]) => setTimeout(() => fn(...a), 0);
g.process ??= {
  env: {}, argv: [], platform: 'browser', browser: true,
  cwd: () => '/', exit: () => {}, once: () => {}, on: () => {}, emitWarning: () => {},
  stdout: { write: (s: string) => { if (/alert|error|secret/i.test(s)) console.debug(s.trim()); return true; } },
  stderr: { write: () => true }, hrtime: Object.assign(() => [0, 0], { bigint: () => BigInt(Math.round(performance.now() * 1e6)) }),
  memoryUsage: () => ({ rss: 0, heapUsed: 0, heapTotal: 0, external: 0 }), nextTick: (fn: () => void) => queueMicrotask(fn),
};
