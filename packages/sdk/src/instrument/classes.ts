import * as ctx from '../context';

type Method = ((...a: unknown[]) => unknown) & { __obzerver?: boolean };

/** A prototype owned by the runtime or a built-in class (Error, Map, EventEmitter's natives…), never wrapped. */
function isBuiltinPrototype(proto: object): boolean {
  const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value as unknown;
  if (typeof ctor !== 'function') return false;
  try { return /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(ctor)); } catch { return false; }
}

/**
 * Wrap every method on `target` and the user-defined part of its prototype chain as a timed span
 * named `<prefix>.<method>`. Stops at built-in prototypes, so `class X extends Error` never wraps
 * Error.prototype for the whole process. Idempotent.
 */
export function wrapMethods(target: object, prefix: string): void {
  const seen = new Set<string>();
  let proto: object | null = target;
  while (proto && proto !== Object.prototype && proto !== Function.prototype && !isBuiltinPrototype(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor' || seen.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc || typeof desc.value !== 'function' || (desc.value as Method).__obzerver) continue;
      seen.add(key);
      const fn = desc.value as Method;
      const name = `${prefix}.${key}`;
      const w = function (this: unknown, ...args: unknown[]) { return ctx.runSpan(name, 'function', fn, { class: prefix, method: key }, this, args); } as Method;
      Object.defineProperty(w, 'name', { value: key });
      Object.defineProperty(w, 'length', { value: fn.length });
      w.__obzerver = true;
      Object.defineProperty(proto, key, { ...desc, value: w });
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
}

/** True for `class X {}` (not plain functions, arrow functions or bound functions). */
export function isClass(v: unknown): v is new (...a: unknown[]) => unknown {
  if (typeof v !== 'function') return false;
  try { return /^class[\s{]/.test(Function.prototype.toString.call(v)); } catch { return false; }
}

/** Instrument every class among a module's exports (or the export itself). Returns the class names wrapped. */
export function instrumentExports(exports: unknown): string[] {
  const done: string[] = [];
  const visit = (v: unknown) => {
    if (!isClass(v) || done.includes(v.name)) return;
    wrapMethods(v.prototype as object, v.name || 'anonymous');
    done.push(v.name);
  };
  visit(exports);
  if (exports && (typeof exports === 'object' || typeof exports === 'function')) {
    for (const key of Object.keys(exports)) {
      try { visit((exports as Record<string, unknown>)[key]); } catch { /* getter threw */ }
    }
  }
  return done;
}

/** The global hook that transformed ES modules call at the end of their body. */
export const AUTO_INSTRUMENT_HOOK = Symbol.for('obzerver.autoInstrument');

// Top-level class declarations: `class X`, `export class X`, `export default class X`, `export abstract class X`.
const TOP_LEVEL_CLASS = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm;

/**
 * Source to append to a matching module so its classes reach the SDK once the module has run.
 * ES modules: names its top-level classes (a `typeof` guard keeps a wrong guess harmless).
 * CommonJS: hands over `module.exports`.
 */
export function autoInstrumentSuffix(source: string, format: string | null | undefined, file: string): string | null {
  const call = `globalThis[Symbol.for('obzerver.autoInstrument')]`;
  if (format === 'commonjs' || format === 'commonjs-typescript') {
    return `\n;${call}?.(${JSON.stringify(file)}, module.exports);\n`;
  }
  if (format !== 'module' && format !== 'module-typescript') return null;
  const names = new Set<string>();
  for (const m of source.matchAll(TOP_LEVEL_CLASS)) names.add(m[1]);
  if (!names.size) return null;
  const fields = [...names].map((n) => `${n}: typeof ${n} === 'undefined' ? undefined : ${n}`).join(', ');
  return `\n;${call}?.(${JSON.stringify(file)}, { ${fields} });\n`;
}
