'use strict';
const { monitorEventLoopDelay, PerformanceObserver, performance } = require('node:perf_hooks');

/** Samples CPU, memory, event loop delay/utilisation and GC on an interval. */
class RuntimeSampler {
  constructor(agent, intervalMs) {
    this.agent = agent;
    this.interval = Math.max(5000, intervalMs || 15000);
    this.hist = monitorEventLoopDelay({ resolution: 10 });
    this.hist.enable();
    this.lastCpu = process.cpuUsage();
    this.lastTime = process.hrtime.bigint();
    this.lastElu = performance.eventLoopUtilization();
    this.gc = { count: 0, ms: 0 };
    try {
      this.obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) { this.gc.count++; this.gc.ms += e.duration; }
      });
      this.obs.observe({ entryTypes: ['gc'] });
    } catch { this.obs = null; }
    this.timer = setInterval(() => this.sample(), this.interval);
    this.timer.unref();
  }

  sample() {
    const now = process.hrtime.bigint();
    const elapsedUs = Number(now - this.lastTime) / 1000;
    const cpu = process.cpuUsage(this.lastCpu);
    const elu = performance.eventLoopUtilization(this.lastElu);
    const mem = process.memoryUsage();
    const ns = (v) => (Number.isFinite(v) ? v / 1e6 : 0);
    const point = {
      ts: Date.now(),
      cpu: Math.min(100 * 64, ((cpu.user + cpu.system) / elapsedUs) * 100),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
      elDelayP50: ns(this.hist.percentile(50)),
      elDelayP99: ns(this.hist.percentile(99)),
      elDelayMax: ns(this.hist.max),
      elu: elu.utilization * 100,
      gcCount: this.gc.count,
      gcMs: this.gc.ms,
      handles: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : null,
      inflight: this.agent.inflight,
    };
    this.hist.reset();
    this.gc = { count: 0, ms: 0 };
    this.lastCpu = process.cpuUsage();
    this.lastTime = now;
    this.lastElu = performance.eventLoopUtilization();
    this.agent.transport.push('runtime', point);
  }

  stop() { clearInterval(this.timer); this.hist.disable(); if (this.obs) this.obs.disconnect(); }
}

/** Counters, gauges and summaries, aggregated in-process and flushed as deltas. */
class Metrics {
  constructor(agent, intervalMs) {
    this.agent = agent;
    this.series = new Map();
    this.timer = setInterval(() => this.flush(), Math.max(5000, intervalMs || 10000));
    this.timer.unref();
  }

  key(name, labels) { return `${name}|${labels ? JSON.stringify(Object.entries(labels).sort()) : ''}`; }

  get(type, name, labels) {
    const k = this.key(name, labels);
    let s = this.series.get(k);
    if (!s) {
      if (this.series.size > 5000) return null;
      s = { type, name, labels: labels || {}, value: 0, count: 0, sum: 0, min: Infinity, max: -Infinity, dirty: false };
      this.series.set(k, s);
    }
    return s;
  }

  counter(name, labels) {
    return { inc: (v = 1) => { const s = this.get('counter', name, labels); if (s) { s.value += v; s.count++; s.dirty = true; } } };
  }

  gauge(name, labels) {
    return { set: (v) => { const s = this.get('gauge', name, labels); if (s) { s.value = v; s.dirty = true; } } };
  }

  summary(name, labels) {
    return {
      observe: (v) => {
        const s = this.get('summary', name, labels);
        if (!s) return;
        s.count++; s.sum += v; s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.value = v; s.dirty = true;
      },
    };
  }

  flush() {
    const ts = Date.now();
    for (const s of this.series.values()) {
      if (!s.dirty && s.type !== 'gauge') continue;
      if (s.type === 'gauge' && !s.dirty && s.count === -1) continue;
      this.agent.transport.push('metrics', {
        ts, name: s.name, type: s.type, labels: s.labels,
        value: s.type === 'summary' ? (s.count ? s.sum / s.count : 0) : s.value,
        count: s.count, sum: s.sum,
        min: Number.isFinite(s.min) ? s.min : null,
        max: Number.isFinite(s.max) ? s.max : null,
      });
      if (s.type !== 'gauge') { s.value = 0; s.count = 0; s.sum = 0; s.min = Infinity; s.max = -Infinity; }
      s.dirty = false;
    }
  }

  stop() { clearInterval(this.timer); this.flush(); }
}

module.exports = { RuntimeSampler, Metrics };
