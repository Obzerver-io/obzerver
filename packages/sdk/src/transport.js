'use strict';
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

// Captured before any instrumentation patches http/https, so SDK traffic is never traced.
const rawHttpRequest = http.request;
const rawHttpsRequest = https.request;

class Transport {
  constructor(opts, log) {
    this.endpoint = opts.endpoint.replace(/\/+$/, '');
    this.appKey = opts.appKey;
    this.flushInterval = Math.max(1000, opts.flushInterval || 5000);
    this.maxTracesPerBatch = opts.maxTracesPerBatch || 1000;
    this.maxQueue = opts.maxQueue || 20000;
    this.log = log;
    this.meta = null;
    this.q = { traces: [], errors: [], logs: [], runtime: [], metrics: [] };
    this.dropped = 0;
    this.sending = false;
    this.failures = 0;
    this.timer = setInterval(() => this.flush().catch(() => {}), this.flushInterval);
    this.timer.unref();
  }

  push(kind, item) {
    const list = this.q[kind];
    if (list.length >= this.maxQueue) { list.shift(); this.dropped++; }
    list.push(item);
  }

  size() { return Object.values(this.q).reduce((n, l) => n + l.length, 0); }

  takeBatch() {
    const b = {
      traces: this.q.traces.splice(0, this.maxTracesPerBatch),
      errors: this.q.errors.splice(0, 2000),
      logs: this.q.logs.splice(0, 5000),
      runtime: this.q.runtime.splice(0, 500),
      metrics: this.q.metrics.splice(0, 5000),
    };
    return b;
  }

  requeue(b) {
    for (const k of Object.keys(b)) this.q[k].unshift(...b[k].slice(0, this.maxQueue - this.q[k].length));
  }

  async flush() {
    if (this.sending || this.size() === 0) return;
    this.sending = true;
    try {
      while (this.size() > 0) {
        const batch = this.takeBatch();
        const payload = { ...this.meta, sentAt: Date.now(), dropped: this.dropped, ...batch };
        this.dropped = 0;
        try {
          await this.post(payload);
          this.failures = 0;
        } catch (err) {
          this.failures++;
          if (this.failures === 1 || this.failures % 20 === 0) this.log(`could not reach collector at ${this.endpoint}: ${err.message}`);
          if (this.failures < 10) this.requeue(batch);
          break;
        }
      }
    } finally {
      this.sending = false;
    }
  }

  post(payload) {
    return new Promise((resolve, reject) => {
      const body = zlib.gzipSync(JSON.stringify(payload));
      const url = new URL(`${this.endpoint}/v1/ingest`);
      const req = (url.protocol === 'https:' ? rawHttpsRequest : rawHttpRequest)(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': body.length,
          'x-tracebeam-key': this.appKey || '',
          'x-tracebeam-internal': '1',
        },
        timeout: 10000,
      }, (res) => {
        let text = '';
        res.on('data', (c) => { if (text.length < 2000) text += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve();
          else if (res.statusCode === 401) { this.log(`collector rejected the app key (401). Check TRACEBEAM_KEY.`); resolve(); }
          else reject(new Error(`HTTP ${res.statusCode} ${text.slice(0, 200)}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }

  close() { clearInterval(this.timer); return this.flush(); }
}

module.exports = { Transport, rawHttpRequest, rawHttpsRequest };
