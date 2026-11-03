'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');

const als = new AsyncLocalStorage();

const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const newTraceId = () => hex(16);
const newSpanId = () => hex(8);
const nowMs = () => performance.timeOrigin + performance.now();

class Span {
  constructor(trace, name, kind, parentId, attrs) {
    this.trace = trace;
    this.id = newSpanId();
    this.parentId = parentId || null;
    this.name = name;
    this.kind = kind || 'function';
    this.start = nowMs();
    this.end = null;
    this.attrs = attrs || {};
    this.error = null;
    if (trace) trace.spans.push(this);
  }
  setAttr(k, v) { this.attrs[k] = v; return this; }
  addTags(tags) { Object.assign(this.attrs, tags); return this; }
  fail(err) { this.error = err ? String(err.message || err).slice(0, 500) : 'error'; return this; }
  finish() { if (this.end === null) this.end = nowMs(); return this; }
  get duration() { return (this.end ?? nowMs()) - this.start; }
}

class Trace {
  constructor({ kind, name, traceId, parentSpanId, sampled }) {
    this.traceId = traceId || newTraceId();
    this.parentSpanId = parentSpanId || null;
    this.kind = kind; // 'http' | 'job'
    this.name = name;
    this.spans = [];
    this.tags = {};
    this.logs = 0;
    this.errors = [];
    this.userId = null;
    this.sampled = sampled !== false;
    this.finished = false;
    this.root = new Span(this, name, kind === 'job' ? 'job' : 'request', null);
  }
  get start() { return this.root.start; }
}

/** The active store is { trace, span }; span is the current parent for new spans. */
function current() { return als.getStore() || null; }
function currentTrace() { const s = als.getStore(); return s ? s.trace : null; }
function currentSpan() { const s = als.getStore(); return s ? s.span : null; }

/**
 * Run fn as a child span of the active span. Promise-aware: the span ends when
 * the returned promise settles. Errors are recorded and rethrown.
 */
function runSpan(name, kind, fn, attrs, thisArg, args) {
  const store = als.getStore();
  if (!store || !store.trace || store.trace.finished) return fn.apply(thisArg, args || []);
  const span = new Span(store.trace, name, kind, store.span ? store.span.id : null, attrs);
  return als.run({ trace: store.trace, span }, () => {
    let out;
    try {
      out = fn.apply(thisArg, args || []);
    } catch (err) {
      span.fail(err).finish();
      throw err;
    }
    if (out && typeof out.then === 'function') {
      return out.then(
        (v) => { span.finish(); return v; },
        (err) => { span.fail(err).finish(); throw err; },
      );
    }
    span.finish();
    return out;
  });
}

/** Start a span manually (caller must end it). Does not change the active context. */
function startSpan(name, kind, attrs) {
  const store = als.getStore();
  if (!store || !store.trace || store.trace.finished) return null;
  return new Span(store.trace, name, kind, store.span ? store.span.id : null, attrs);
}

function parseTraceparent(h) {
  if (typeof h !== 'string') return null;
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i.exec(h.trim());
  if (!m || /^0+$/.test(m[1])) return null;
  return { traceId: m[1].toLowerCase(), parentSpanId: m[2].toLowerCase(), sampled: (parseInt(m[3], 16) & 1) === 1 };
}

function traceparentFor(trace, span) {
  return `00-${trace.traceId}-${span ? span.id : trace.root.id}-${trace.sampled ? '01' : '00'}`;
}

module.exports = {
  als, Span, Trace, current, currentTrace, currentSpan, runSpan, startSpan,
  parseTraceparent, traceparentFor, newTraceId, newSpanId, nowMs,
};
