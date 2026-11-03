'use strict';
const util = require('node:util');

const kPatched = Symbol.for('tracebeam.console.patched');
const LEVELS = { debug: 'debug', log: 'info', info: 'info', warn: 'warn', error: 'error', trace: 'debug' };

/** Forward console output (still printed as usual), correlated to the active trace. */
function patchConsole(agent) {
  if (console[kPatched]) return;
  for (const [method, level] of Object.entries(LEVELS)) {
    const orig = console[method];
    if (typeof orig !== 'function') continue;
    console[method] = function () {
      orig.apply(this, arguments);
      if (agent.inLog) return;
      agent.inLog = true;
      try {
        agent.recordLog(level, util.format.apply(null, arguments), 'console');
      } catch { /* never break logging */ } finally {
        agent.inLog = false;
      }
    };
  }
  console[kPatched] = true;
}

const PINO_LEVELS = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };

/** Options to spread into pino(): adds traceId to every line and forwards it. */
function pinoOptions(agentGetter) {
  return {
    mixin() {
      const a = agentGetter();
      const t = a && a.currentTraceId();
      return t ? { traceId: t } : {};
    },
    hooks: {
      logMethod(args, method, level) {
        const a = agentGetter();
        if (a) {
          try {
            let attrs;
            let msgArgs = args;
            if (args[0] && typeof args[0] === 'object') { attrs = args[0]; msgArgs = args.slice(1); }
            if (attrs instanceof Error) { a.captureError(attrs); attrs = { err: attrs.message }; }
            a.recordLog(PINO_LEVELS[level] || 'info', util.format(...msgArgs), (this && this.bindings && this.bindings().name) || 'pino', attrs);
          } catch { /* ignore */ }
        }
        return method.apply(this, args);
      },
    },
  };
}

module.exports = { patchConsole, pinoOptions };
