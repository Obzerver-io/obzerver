'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fileCache = new Map();

function readLines(file) {
  if (fileCache.has(file)) return fileCache.get(file);
  let lines = null;
  try {
    const stat = fs.statSync(file);
    if (stat.size < 2_000_000) lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch { /* unreadable */ }
  if (fileCache.size > 200) fileCache.clear();
  fileCache.set(file, lines);
  return lines;
}

const FRAME_RE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;

function parseStack(stack, cwd) {
  if (typeof stack !== 'string') return [];
  const frames = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    let file = m[2];
    if (file.startsWith('file://')) file = file.slice(7);
    if (file.startsWith('async ')) file = file.slice(6);
    const fn = (m[1] || '<anonymous>').replace(/^async /, '');
    const inApp = !file.startsWith('node:') && !file.includes('node_modules') && !file.startsWith('internal/')
      && path.isAbsolute(file) && !file.includes(`${path.sep}@tracebeam${path.sep}node${path.sep}`) && !file.includes(`${path.sep}packages${path.sep}sdk${path.sep}src${path.sep}`);
    frames.push({
      fn,
      file,
      rel: path.isAbsolute(file) ? path.relative(cwd, file) : file,
      line: Number(m[3]),
      col: Number(m[4]),
      inApp,
    });
  }
  return frames;
}

function sourceContext(frames, { linesOfContext = 5, maxFrames = 5 } = {}) {
  let n = 0;
  for (const f of frames) {
    if (!f.inApp || n >= maxFrames) continue;
    const lines = readLines(f.file);
    if (!lines) continue;
    n++;
    const start = Math.max(0, f.line - 1 - linesOfContext);
    const end = Math.min(lines.length, f.line + linesOfContext);
    f.context = { start: start + 1, lines: lines.slice(start, end).map((l) => l.slice(0, 300)) };
  }
  return frames;
}

function fingerprint(cls, message, frames) {
  const app = frames.filter((f) => f.inApp).slice(0, 3).map((f) => `${f.rel}:${f.fn}`);
  const basis = app.length
    ? `${cls}|${app.join('|')}`
    : `${cls}|${String(message).replace(/\d+/g, '#').replace(/[0-9a-f]{8,}/gi, '#').slice(0, 200)}|${frames.slice(0, 2).map((f) => f.fn).join('|')}`;
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 16);
}

function errorClass(err) {
  if (!err) return 'Error';
  if (typeof err !== 'object') return typeof err;
  return (err.constructor && err.constructor.name !== 'Object' && err.constructor.name) || err.name || 'Error';
}

function statusOf(err) {
  if (!err || typeof err !== 'object') return undefined;
  const s = err.statusCode ?? err.status ?? (err.response && err.response.status);
  return Number.isInteger(s) ? s : undefined;
}

/** Build a serializable error event. */
function buildError(err, { cwd, redactor, sourceOptions, handled }) {
  const isErr = err instanceof Error || (err && typeof err === 'object' && 'stack' in err);
  const cls = errorClass(err);
  const message = redactor.string(isErr ? String(err.message ?? '') : String(err)).slice(0, 2000);
  const stack = isErr && typeof err.stack === 'string' ? redactor.string(err.stack).slice(0, 8000) : '';
  let frames = parseStack(stack, cwd).slice(0, 30);
  if (sourceOptions !== false) frames = sourceContext(frames, sourceOptions || {});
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
    code: isErr && err.code ? String(err.code) : null,
  };
}

module.exports = { buildError, parseStack, fingerprint, statusOf, errorClass };
