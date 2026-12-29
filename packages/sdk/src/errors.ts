import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { SourceMap } from 'node:module';
import type { StackFrame, WireError } from './protocol';
import type { Redactor } from './redact';

export interface SourceContextOptions { linesOfContext?: number; maxFrames?: number }

const fileCache = new Map<string, string[] | null>();

function readLines(file: string): string[] | null {
  if (fileCache.has(file)) return fileCache.get(file) ?? null;
  let lines: string[] | null = null;
  try {
    if (fs.statSync(file).size < 2_000_000) lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch { /* unreadable */ }
  if (fileCache.size > 200) fileCache.clear();
  fileCache.set(file, lines);
  return lines;
}

const FRAME_RE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
const SDK_DIR = path.resolve(__dirname);

const known = new Map<string, boolean>();
/** Whether a file exists (remembered: stacks repeat). */
const projectFile = (f: string): boolean => {
  let ok = known.get(f);
  if (ok === undefined) { try { ok = fs.statSync(f).isFile(); } catch { ok = false; } if (known.size < 5000) known.set(f, ok); }
  return ok;
};

const maps = new Map<string, SourceMap | null>();
/**
 * The source map next to a built file (`page.js.map`), when Node didn't map the frame itself: Next.js 15 replaces
 * Error.prepareStackTrace, which turns Node's own source map support off.
 */
function sourceMapOf(file: string): SourceMap | null {
  let m = maps.get(file);
  if (m !== undefined) return m;
  m = null;
  try {
    const mapFile = file + '.map';
    if (fs.statSync(mapFile).size < 20_000_000) m = new SourceMap(JSON.parse(fs.readFileSync(mapFile, 'utf8')));
  } catch { /* no map */ }
  if (maps.size > 200) maps.clear();
  maps.set(file, m);
  return m;
}

export function parseStack(stack: unknown, cwd: string): StackFrame[] {
  if (typeof stack !== 'string') return [];
  const frames: StackFrame[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    let file = m[2];
    let lineNo = Number(m[3]);
    let colNo = Number(m[4]);
    if (file.startsWith('file://')) file = file.slice(7);
    if (file.startsWith('async ')) file = file.slice(6);
    if (file.endsWith('.js') && path.isAbsolute(file) && !file.includes('node_modules') && !file.startsWith(SDK_DIR)) {
      const e = sourceMapOf(file)?.findEntry(lineNo - 1, colNo - 1) as { originalSource?: string; originalLine?: number; originalColumn?: number } | undefined;
      if (e?.originalSource && typeof e.originalLine === 'number') {
        let src = e.originalSource;
        if (src.startsWith('file://')) src = src.slice(7);
        // Sources relative to the map: as Node gives them when it maps the frame itself.
        file = /^[a-z]+:\/\//.test(src) || path.isAbsolute(src) ? src : path.relative(path.dirname(file), path.resolve(path.dirname(file), src)) || src;
        if (!file.startsWith('.') && !path.isAbsolute(file) && !/^[a-z]+:\/\//.test(file)) file = './' + file;
        lineNo = e.originalLine + 1;
        colNo = (e.originalColumn ?? 0) + 1;
      }
    }
    // 0.32.0: frames mapped back to source by a bundler's source map (Next.js) are relative to the built chunk
    // (`../../../../app/orders/%5Bid%5D/page.tsx`) or carry a bundler scheme (`webpack://app/./app/page.tsx`):
    // take them as paths in the project.
    // A mapped path that isn't a file in the project (Next.js's own sources, `src/server/…`) stays outside the app.
    const mapped = /^(webpack|turbopack):\/\/[^/]*\//.exec(file);
    if (mapped || /^(\.\.?\/)+/.test(file)) {
      const inProject = (mapped ? file.slice(mapped[0].length) : file).replace(/^(\.\.?\/)+/, '');
      let decoded = inProject;
      try { decoded = decodeURIComponent(inProject); } catch { /* not encoded */ }
      // Relative to the bundler's root, which can be above the app (a monorepo): drop leading folders until it is a
      // file in the app.
      const parts = decoded.split('/');
      for (let i = 0; i < Math.min(parts.length - 1, 10); i++) {
        if (parts[i] === 'node_modules') break;
        const abs = path.join(cwd, ...parts.slice(i));
        if (projectFile(abs)) { file = abs; break; }
      }
    }
    const fn = (m[1] || '<anonymous>').replace(/^async /, '');
    const inApp = !file.startsWith('node:') && !file.includes('node_modules') && !file.startsWith('internal/')
      && path.isAbsolute(file) && !file.startsWith(SDK_DIR);
    frames.push({ fn, file, rel: path.isAbsolute(file) ? path.relative(cwd, file) : file, line: lineNo, col: colNo, inApp });
  }
  return frames;
}

/** Obzerver's own packages, wherever they are (installed, or this repository's): never the app's code. */
const OBZERVER_CODE = /[\\/](@obzerver[\\/]|packages[\\/](sdk|plugin-[\w-]+)[\\/](dist|src)[\\/])/;

/** 0.26.4: the first frame of the app's own code in `frames`. */
export function firstAppFrame(frames: StackFrame[]): StackFrame | null {
  return frames.find((f) => f.inApp && !OBZERVER_CODE.test(f.file)) ?? null;
}

/**
 * 0.26.4: where the app is right now: the first frame of its own code on the current stack (past Obzerver, the logger
 * library and node_modules), with its source lines cleaned by `clean`. Only called when a secret was found: rare.
 */
export function callSite(cwd: string, clean: (s: string) => string, linesOfContext = 4): StackFrame | null {
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const stack = new Error().stack;
  Error.stackTraceLimit = prev;
  const f = firstAppFrame(parseStack(stack, cwd));
  if (!f) return null;
  attachSource([f], { linesOfContext, maxFrames: 1 }, clean);
  return f;
}

function attachSource(frames: StackFrame[], { linesOfContext = 5, maxFrames = 5 }: SourceContextOptions = {}, clean: (s: string) => string = (s) => s): StackFrame[] {
  let n = 0;
  for (const f of frames) {
    if (!f.inApp || n >= maxFrames) continue;
    const lines = readLines(f.file);
    if (!lines) continue;
    n++;
    const start = Math.max(0, f.line - 1 - linesOfContext);
    const end = Math.min(lines.length, f.line + linesOfContext);
    // 0.25.4: code can hold a hard-coded address or key too: the lines get the same rules as the message.
    f.context = { start: start + 1, lines: lines.slice(start, end).map((l) => clean(l.slice(0, 300))) };
  }
  return frames;
}

export function fingerprint(cls: string, message: string, frames: StackFrame[]): string {
  const app = frames.filter((f) => f.inApp).slice(0, 3).map((f) => `${f.rel}:${f.fn}`);
  const basis = app.length
    ? `${cls}|${app.join('|')}`
    : `${cls}|${message.replace(/\d+/g, '#').replace(/[0-9a-f]{8,}/gi, '#').slice(0, 200)}|${frames.slice(0, 2).map((f) => f.fn).join('|')}`;
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 16);
}

export function errorClass(err: unknown): string {
  if (!err) return 'Error';
  if (typeof err !== 'object') return typeof err;
  const ctor = (err as { constructor?: { name?: string } }).constructor;
  return (ctor && ctor.name && ctor.name !== 'Object' ? ctor.name : undefined) || (err as { name?: string }).name || 'Error';
}

export function statusOf(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { statusCode?: unknown; status?: unknown; response?: { status?: unknown } };
  const s = e.statusCode ?? e.status ?? e.response?.status;
  return Number.isInteger(s) ? (s as number) : undefined;
}

/** An error the app logged but didn't throw. Its message is the log line's first line; its stack, where it was logged. */
class LoggedError extends Error {}
export function loggedError(message: string): Error {
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 25; // the logger's own frames come first
  const e = new LoggedError(message.split('\n')[0].slice(0, 500));
  Error.stackTraceLimit = prev;
  // Where the app logged it, without Obzerver's own frames on top.
  e.stack = (e.stack ?? '').split('\n').filter((l) => !(l.startsWith('    at ') && OBZERVER_CODE.test(l))).join('\n').replace(/^Error/, 'LoggedError');
  return e;
}

export interface BuildErrorOptions {
  cwd: string;
  redactor: Redactor;
  sourceOptions: SourceContextOptions | false;
  handled?: boolean;
}

/** Build a serializable error event. */
export function buildError(err: unknown, { cwd, redactor, sourceOptions, handled }: BuildErrorOptions): WireError {
  const isErr = err instanceof Error || (!!err && typeof err === 'object' && 'stack' in err);
  const e = err as { message?: unknown; stack?: unknown; code?: unknown };
  const cls = errorClass(err);
  const message = redactor.string(isErr ? String(e.message ?? '') : String(err)).slice(0, 2000);
  const stack = isErr && typeof e.stack === 'string' ? redactor.string(e.stack).slice(0, 8000) : '';
  let frames = parseStack(stack, cwd).slice(0, 30);
  if (sourceOptions !== false) frames = attachSource(frames, sourceOptions, (l) => redactor.string(l));
  const status = statusOf(err);
  return {
    ts: Date.now(),
    class: cls,
    message,
    stack,
    frames,
    fingerprint: fingerprint(cls, message, frames),
    status: status ?? null,
    handled: handled ?? (status !== undefined && status < 500),
    code: isErr && e.code ? String(e.code) : null,
  };
}
