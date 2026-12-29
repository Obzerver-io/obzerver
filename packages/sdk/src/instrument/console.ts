import * as util from 'node:util';
import type { AgentHooks } from '../agent-types';
import { loggerState } from './loggers';

const kPatched = Symbol.for('obzerver.console.patched');
const LEVELS = { debug: 'debug', log: 'info', info: 'info', warn: 'warn', error: 'error', trace: 'debug' } as const;
type ConsoleMethod = keyof typeof LEVELS;

/** Forward console output (still printed as usual), correlated to the active trace. */
export function patchConsole(agent: AgentHooks): void {
  const c = console as Console & { [kPatched]?: boolean };
  if (c[kPatched]) return;
  for (const method of Object.keys(LEVELS) as ConsoleMethod[]) {
    const orig = c[method] as (...a: unknown[]) => void;
    if (typeof orig !== 'function') continue;
    c[method] = function (this: unknown, ...args: unknown[]) {
      if (agent.inLog) { orig.apply(this, args); return; }
      agent.inLog = true;
      try {
        orig.apply(this, args);
        agent.recordLog(LEVELS[method], util.format(...args), 'console', undefined, args.find((a): a is Error => a instanceof Error));
      } catch { /* never break logging */ } finally {
        agent.inLog = false;
      }
    } as Console[ConsoleMethod];
  }
  c[kPatched] = true;
}

const PINO_LEVELS: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

export interface PinoOptions {
  mixin(): Record<string, unknown>;
  hooks: { logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void, level: number): void };
}

/** Options to spread into pino() / Fastify's logger: adds traceId to every line and forwards it. */
export function pinoOptions(agentGetter: () => AgentHooks | null): PinoOptions {
  return {
    mixin() {
      if (loggerState.pinoAuto) return {}; // the automatic patch adds it
      const t = agentGetter()?.currentTraceId();
      return t ? { traceId: t } : {};
    },
    hooks: {
      logMethod(this: unknown, args, method, level) {
        const a = agentGetter();
        if (a && !loggerState.pinoAuto) {
          try {
            let attrs: Record<string, unknown> | undefined;
            let msgArgs = args;
            if (args[0] && typeof args[0] === 'object') { attrs = args[0] as Record<string, unknown>; msgArgs = args.slice(1); }
            if (attrs instanceof Error) { a.captureError(attrs); attrs = { err: attrs.message }; }
            const bindings = (this as { bindings?: () => { name?: string } } | undefined)?.bindings?.();
            a.recordLog(PINO_LEVELS[level] || 'info', util.format(...msgArgs), bindings?.name || 'pino', attrs);
          } catch { /* ignore */ }
        }
        method.apply(this, args);
      },
    },
  };
}
