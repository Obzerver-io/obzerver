/**
 * pino and winston, with no setup: every line they actually print is forwarded with the trace it was written in.
 * The app's output is unchanged, except that pino lines written inside a request get a traceId field, as
 * obzerver.pino() always did.
 */
import * as path from 'node:path';
import * as util from 'node:util';
import { als, type Store } from '../context';
import type { AgentHooks } from '../agent-types';

const kPatched = Symbol.for('obzerver.logger.patched');
const ANSI = /\u001b\[[0-9;]*m/g;
type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** Set once a pino copy is patched: obzerver.pino() then leaves the forwarding to the patch, so nothing is sent twice. */
export const loggerState = { pinoAuto: false };

const PINO_LEVELS: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !(v instanceof Error) && !Array.isArray(v);

/** Fastify's own "incoming request" / "request completed" lines: the request is already traced, so they'd only add noise. */
const FASTIFY_REQUEST_LINES = new Set(['incoming request', 'request completed']);

function errAttrs(e: Error): Record<string, unknown> {
  return { message: e.message, name: e.name, ...(e.stack ? { stack: e.stack } : {}) };
}

/**
 * pino sends every line of every logger (children and Fastify's included) through one write function on a
 * shared prototype, lib/proto.js. Wrapping it once covers them all, whatever options the app passes.
 */
export function patchPino(pino: unknown, file: string | undefined, agent: AgentHooks): boolean {
  const mod = pino as { symbols?: Record<string, symbol>; default?: { symbols?: Record<string, symbol> } };
  const symbols = mod?.symbols ?? mod?.default?.symbols;
  const writeSym = symbols?.writeSym;
  const chindingsSym = symbols?.chindingsSym;
  if (!writeSym) return false;
  let proto: Record<symbol, AnyFn> | undefined;
  try {
    const protoFile = file ? path.join(path.dirname(file), 'lib', 'proto.js') : require.resolve('pino/lib/proto', { paths: [agent.cwd] });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    // It exports a factory that returns Object.create(prototype): the shared prototype is one step up.
    const make = require(protoFile) as () => object;
    proto = (typeof make === 'function' ? Object.getPrototypeOf(make()) : make) as Record<symbol, AnyFn>;
  } catch { return false; }
  const orig = proto?.[writeSym];
  if (typeof orig !== 'function') return false;
  if (orig[kPatched]) { loggerState.pinoAuto = true; return true; }

  const names = new Map<string, string>();
  const nameOf = (logger: Record<symbol, unknown>): string => {
    const ch = chindingsSym ? logger[chindingsSym] : undefined;
    if (typeof ch !== 'string' || !ch.includes('"name"')) return 'pino';
    let n = names.get(ch);
    if (n === undefined) {
      n = /"name":"((?:[^"\\]|\\.)*)"/.exec(ch)?.[1] ?? 'pino';
      if (names.size > 500) names.clear();
      names.set(ch, n);
    }
    return n;
  };

  const write: AnyFn = function (this: Record<symbol, unknown> & { levels?: { labels?: Record<number, string> } }, obj: unknown, msg: unknown, num: number) {
    let out = obj;
    try {
      const t = als.getStore()?.trace;
      if (t && (obj === undefined || obj === null || (isPlain(obj) && obj.traceId === undefined))) out = { traceId: t.traceId, ...(obj as object || {}) };
      const quiet = typeof msg === 'string' && FASTIFY_REQUEST_LINES.has(msg) && isPlain(obj) && ('req' in obj || 'res' in obj);
      if (!quiet) {
        let attrs: Record<string, unknown> | undefined;
        let text = msg;
        const err = obj instanceof Error ? obj : isPlain(obj) && obj.err instanceof Error ? obj.err : undefined;
        if (obj instanceof Error) {
          agent.captureError(obj);
          attrs = { err: errAttrs(obj) };
          if (text === undefined) text = obj.message;
        } else if (isPlain(obj)) {
          attrs = { ...obj };
          if (attrs.err instanceof Error) { if (text === undefined) text = attrs.err.message; attrs.err = errAttrs(attrs.err); }
          if (text === undefined && typeof attrs.msg === 'string') { text = attrs.msg; delete attrs.msg; }
          if (!Object.keys(attrs).length) attrs = undefined;
        }
        const level = this.levels?.labels?.[num] ?? PINO_LEVELS[num] ?? 'info';
        agent.recordLog(level, text === undefined ? '' : typeof text === 'string' ? text : util.format(text), nameOf(this), attrs, err);
      }
    } catch { /* never break logging */ }
    return orig.call(this, out, msg, num);
  };
  write[kPatched] = true;
  proto[writeSym] = write;
  loggerState.pinoAuto = true;
  return true;
}

/** winston's own levels, npm and syslog, mapped onto the ones the Logs page groups by. */
const WINSTON_LEVELS: Record<string, string> = {
  error: 'error', warn: 'warn', info: 'info', http: 'info', verbose: 'debug', debug: 'debug', silly: 'trace',
  emerg: 'fatal', alert: 'fatal', crit: 'fatal', warning: 'warn', notice: 'info',
};
const LEVEL = Symbol.for('level');
const kStore = Symbol('obzerver.winston.store');
const SKIP_KEYS = new Set(['level', 'message', 'timestamp', 'label']);

/**
 * Every winston logger (createLogger, the default logger, children) is a Logger stream. Each entry is stamped
 * with its trace when it is logged, and recorded once it has gone through the logger's format, as the
 * transports receive it: only for levels some transport prints, with %s interpolated and colours removed.
 */
export function patchWinston(winston: unknown, agent: AgentHooks): boolean {
  const mod = winston as { Logger?: { prototype?: Record<string, AnyFn> }; default?: { Logger?: { prototype?: Record<string, AnyFn> } } };
  const proto = (mod?.Logger ?? mod?.default?.Logger)?.prototype;
  if (!proto || typeof proto._transform !== 'function' || typeof proto.write !== 'function') return false;
  if (proto._transform[kPatched]) return true;
  const origWrite = proto.write;
  const origTransform = proto._transform;

  const write: AnyFn = function (this: unknown, chunk: unknown, ...rest: unknown[]) {
    if (chunk && typeof chunk === 'object' && !(kStore in chunk)) {
      const store = als.getStore();
      if (store) Object.defineProperty(chunk, kStore, { value: store, enumerable: false, configurable: true });
    }
    return origWrite.call(this, chunk, ...rest);
  };

  const transform: AnyFn = function (this: Record<string, any>, info: Record<string | symbol, unknown>, enc: unknown, cb: unknown) {
    let level: string | undefined;
    let enabled = false;
    try {
      level = String(info?.[LEVEL] ?? info?.level ?? '');
      enabled = !this.silent && !!level && (typeof this.isLevelEnabled === 'function' ? this.isLevelEnabled(level) : true);
    } catch { /* record nothing */ }
    if (!enabled) return origTransform.call(this, info, enc, cb);

    let formatted: Record<string, unknown> | undefined;
    const hadOwn = Object.prototype.hasOwnProperty.call(this, 'push');
    const ownPush = this.push;
    const push = this.push as AnyFn;
    const self = this;
    this.push = function (chunk: unknown, ...rest: unknown[]) {
      if (chunk && typeof chunk === 'object') formatted = chunk as Record<string, unknown>;
      return push.call(self, chunk, ...rest);
    };
    // A console transport that falls back to console.log must not be forwarded a second time.
    const inLog = agent.inLog;
    agent.inLog = true;
    try {
      return origTransform.call(this, info, enc, cb);
    } finally {
      agent.inLog = inLog;
      if (hadOwn) this.push = ownPush; else delete this.push;
      if (formatted) {
        try { record(formatted, level!, info[kStore] as Store | undefined); } catch { /* never break logging */ }
      }
    }
  };

  function record(out: Record<string, unknown>, level: string, store: Store | undefined): void {
    const m = out.message;
    const text = (typeof m === 'string' ? m : m === undefined ? '' : util.format(m)).replace(ANSI, '');
    const attrs: Record<string, unknown> = {};
    for (const k of Object.keys(out)) if (!SKIP_KEYS.has(k)) attrs[k] = out[k];
    const name = typeof out.label === 'string' ? out.label.replace(ANSI, '') : 'winston';
    const send = () => agent.recordLog(WINSTON_LEVELS[level.replace(ANSI, '')] ?? 'info', text, name, Object.keys(attrs).length ? attrs : undefined);
    if (store && als.getStore() !== store) als.run(store, send); else send();
  }

  write[kPatched] = true;
  transform[kPatched] = true;
  proto.write = write;
  proto._transform = transform;
  return true;
}
