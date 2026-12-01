import { monitorEventLoopDelay, PerformanceObserver, performance, type IntervalHistogram, type EventLoopUtilization } from 'node:perf_hooks';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as v8 from 'node:v8';
import type { AgentHooks } from './agent-types';
import type { MetricType } from './protocol';

const readNum = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return null; } };

/** The container's CPU quota in cores (cgroup v2 cpu.max or v1 cfs quota), or null without one. */
export function cpuLimit(): number | null {
  const v2 = readNum('/sys/fs/cgroup/cpu.max');
  if (v2) { const [q, p] = v2.split(/\s+/); return q === 'max' ? null : Number(q) / Number(p) || null; }
  const q = Number(readNum('/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
  const p = Number(readNum('/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
  return q > 0 && p > 0 ? q / p : null;
}

/** The container's memory limit in bytes, or null when there is none (or it is above the machine's memory). */
export function memLimit(): number | null {
  const total = os.totalmem();
  const fromNode = typeof (process as { constrainedMemory?: () => number }).constrainedMemory === 'function' ? (process as unknown as { constrainedMemory: () => number }).constrainedMemory() : 0;
  const raw = fromNode || Number(readNum('/sys/fs/cgroup/memory.max')) || Number(readNum('/sys/fs/cgroup/memory/memory.limit_in_bytes')) || 0;
  return raw > 0 && raw < total ? raw : null;
}

/** Samples CPU, memory, event loop delay/utilisation and GC on an interval. */
export class RuntimeSampler {
  private readonly hist: IntervalHistogram;
  private lastCpu = process.cpuUsage();
  private lastTime = process.hrtime.bigint();
  private lastElu: EventLoopUtilization = performance.eventLoopUtilization();
  private gc = { count: 0, ms: 0 };
  private readonly obs: PerformanceObserver | null;
  private readonly timer: NodeJS.Timeout;
  private readonly limits = { cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, cpu: cpuLimit(), mem: memLimit(), heap: v8.getHeapStatistics().heap_size_limit };

  constructor(private readonly agent: AgentHooks, intervalMs = 15000) {
    this.hist = monitorEventLoopDelay({ resolution: 10 });
    this.hist.enable();
    let obs: PerformanceObserver | null = null;
    try {
      obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) { this.gc.count++; this.gc.ms += e.duration; }
      });
      obs.observe({ entryTypes: ['gc'] });
    } catch { obs = null; }
    this.obs = obs;
    this.timer = setInterval(() => this.sample(), Math.max(5000, intervalMs));
    this.timer.unref();
  }

  sample(): void {
    const now = process.hrtime.bigint();
    const elapsedUs = Number(now - this.lastTime) / 1000;
    const cpu = process.cpuUsage(this.lastCpu);
    const elu = performance.eventLoopUtilization(this.lastElu);
    const mem = process.memoryUsage();
    const ms = (v: number) => (Number.isFinite(v) ? v / 1e6 : 0);
    this.agent.transport?.push('runtime', {
      ts: Date.now(),
      cpu: Math.min(6400, ((cpu.user + cpu.system) / Math.max(1, elapsedUs)) * 100),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
      elDelayP50: ms(this.hist.percentile(50)),
      elDelayP99: ms(this.hist.percentile(99)),
      elDelayMax: ms(this.hist.max),
      elu: elu.utilization * 100,
      gcCount: this.gc.count,
      gcMs: this.gc.ms,
      handles: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : null,
      inflight: this.agent.inflight,
      cpuUser: cpu.user / 1000,
      cpuSystem: cpu.system / 1000,
      intervalMs: elapsedUs / 1000,
      cores: this.limits.cores,
      cpuLimit: this.limits.cpu,
      heapLimit: this.limits.heap,
      memLimit: this.limits.mem,
    });
    this.hist.reset();
    this.gc = { count: 0, ms: 0 };
    this.lastCpu = process.cpuUsage();
    this.lastTime = now;
    this.lastElu = performance.eventLoopUtilization();
  }

  stop(): void { clearInterval(this.timer); this.hist.disable(); this.obs?.disconnect(); }
}

interface Series {
  type: MetricType;
  kind?: GaugeKind;
  name: string;
  labels: Record<string, string>;
  value: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  dirty: boolean;
}

export interface Counter { inc(value?: number): void }
export interface Gauge { set(value: number): void }

/**
 * How a gauge combines when several series or instances report it at once:
 * `additive` adds them up (pool sizes, queue lengths), `ratio` averages them (hit ratios, utilisation),
 * `peak` takes the highest (high-water marks). Without one, the dashboard sums.
 */
export type GaugeKind = 'additive' | 'ratio' | 'peak';
export interface GaugeOptions { kind?: GaugeKind }
const GAUGE_KINDS = new Set<GaugeKind>(['additive', 'ratio', 'peak']);
export interface Summary { observe(value: number): void }

/** Counters, gauges and summaries, aggregated in-process and flushed as deltas. */
export class Metrics {
  private readonly series = new Map<string, Series>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly agent: AgentHooks, intervalMs = 10000) {
    this.timer = setInterval(() => this.flush(), Math.max(5000, intervalMs));
    this.timer.unref();
  }

  private get(type: MetricType, name: string, labels?: Record<string, string>): Series | null {
    const k = `${name}|${labels ? JSON.stringify(Object.entries(labels).sort()) : ''}`;
    let s = this.series.get(k);
    if (!s) {
      if (this.series.size > 5000) return null;
      s = { type, name, labels: labels || {}, value: 0, count: 0, sum: 0, min: Infinity, max: -Infinity, dirty: false };
      this.series.set(k, s);
    }
    return s;
  }

  counter(name: string, labels?: Record<string, string>): Counter {
    return { inc: (v = 1) => { const s = this.get('counter', name, labels); if (s) { s.value += v; s.count++; s.dirty = true; } } };
  }

  gauge(name: string, labels?: Record<string, string>, opts?: GaugeOptions): Gauge {
    const kind = opts?.kind && GAUGE_KINDS.has(opts.kind) ? opts.kind : undefined;
    return { set: (v) => { const s = this.get('gauge', name, labels); if (s) { s.value = v; s.dirty = true; if (kind) s.kind = kind; } } };
  }

  summary(name: string, labels?: Record<string, string>): Summary {
    return {
      observe: (v) => {
        const s = this.get('summary', name, labels);
        if (!s) return;
        s.count++; s.sum += v; s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.value = v; s.dirty = true;
      },
    };
  }

  flush(): void {
    const ts = Date.now();
    for (const s of this.series.values()) {
      if (!s.dirty && s.type !== 'gauge') continue;
      this.agent.transport?.push('metrics', {
        ts, name: s.name, type: s.type, labels: s.labels, ...(s.kind ? { kind: s.kind } : {}),
        value: s.type === 'summary' ? (s.count ? s.sum / s.count : 0) : s.value,
        count: s.count, sum: s.sum,
        min: Number.isFinite(s.min) ? s.min : null,
        max: Number.isFinite(s.max) ? s.max : null,
      });
      if (s.type !== 'gauge') { s.value = 0; s.count = 0; s.sum = 0; s.min = Infinity; s.max = -Infinity; }
      s.dirty = false;
    }
  }

  stop(): void { clearInterval(this.timer); this.flush(); }
}
