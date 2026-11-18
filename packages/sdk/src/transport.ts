import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import type { IngestPayload, QueueItems, QueueKind } from './protocol';

// Captured before any instrumentation patches http/https, so SDK traffic is never traced.
const rawHttpRequest = http.request;
const rawHttpsRequest = https.request;

export interface TransportOptions {
  endpoint: string;
  appKey: string;
  flushInterval?: number;
  maxTracesPerBatch?: number;
  maxQueue?: number;
}

export type Queues = { [K in QueueKind]: QueueItems[K][] };

const KINDS: QueueKind[] = ['traces', 'errors', 'logs', 'runtime', 'metrics', 'secrets'];

export class Transport {
  readonly endpoint: string;
  private readonly appKey: string;
  private readonly maxTracesPerBatch: number;
  private readonly maxQueue: number;
  private readonly timer: NodeJS.Timeout;
  meta: Pick<IngestPayload, 'sdk' | 'service'> | null = null;
  readonly q: Queues = { traces: [], errors: [], logs: [], runtime: [], metrics: [], secrets: [] };
  private dropped = 0;
  private sending = false;
  private failures = 0;

  constructor(opts: TransportOptions, private readonly log: (msg: string) => void) {
    this.endpoint = opts.endpoint.replace(/\/+$/, '');
    this.appKey = opts.appKey;
    this.maxTracesPerBatch = opts.maxTracesPerBatch || 1000;
    this.maxQueue = opts.maxQueue || 20000;
    this.timer = setInterval(() => { this.flush().catch(() => {}); }, Math.max(1000, opts.flushInterval || 5000));
    this.timer.unref();
  }

  push<K extends QueueKind>(kind: K, item: QueueItems[K]): void {
    const list = this.q[kind] as QueueItems[K][];
    if (list.length >= this.maxQueue) { list.shift(); this.dropped++; }
    list.push(item);
  }

  size(): number { return KINDS.reduce((n, k) => n + this.q[k].length, 0); }

  private takeBatch(): Queues {
    return {
      traces: this.q.traces.splice(0, this.maxTracesPerBatch),
      errors: this.q.errors.splice(0, 2000),
      logs: this.q.logs.splice(0, 5000),
      runtime: this.q.runtime.splice(0, 500),
      metrics: this.q.metrics.splice(0, 5000),
      secrets: this.q.secrets.splice(0, 500),
    };
  }

  private requeue(b: Queues): void {
    for (const k of KINDS) {
      const list = this.q[k] as unknown[];
      list.unshift(...(b[k] as unknown[]).slice(0, Math.max(0, this.maxQueue - list.length)));
    }
  }

  async flush(): Promise<void> {
    if (this.sending || this.size() === 0 || !this.meta) return;
    this.sending = true;
    try {
      while (this.size() > 0) {
        const batch = this.takeBatch();
        const payload: IngestPayload = { ...this.meta, sentAt: Date.now(), dropped: this.dropped, ...batch };
        this.dropped = 0;
        try {
          await this.post(payload);
          this.failures = 0;
        } catch (err) {
          this.failures++;
          if (this.failures === 1 || this.failures % 20 === 0) this.log(`could not reach collector at ${this.endpoint}: ${(err as Error).message}`);
          if (this.failures < 10) this.requeue(batch);
          break;
        }
      }
    } finally {
      this.sending = false;
    }
  }

  private post(payload: IngestPayload): Promise<void> {
    return new Promise((resolve, reject) => {
      const body = zlib.gzipSync(JSON.stringify(payload));
      const url = new URL(`${this.endpoint}/v1/ingest`);
      const request = url.protocol === 'https:' ? rawHttpsRequest : rawHttpRequest;
      const req = request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': body.length,
          'x-obzerver-key': this.appKey || '',
          'x-obzerver-internal': '1',
        },
        timeout: 10000,
      }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => { if (text.length < 2000) text += c; });
        res.on('end', () => {
          const code = res.statusCode ?? 0;
          if (code >= 200 && code < 300) resolve();
          else if (code === 401) { this.log('collector rejected the app key (401). Check OBZERVER_KEY.'); resolve(); }
          else reject(new Error(`HTTP ${code} ${text.slice(0, 200)}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }

  close(): Promise<void> { clearInterval(this.timer); return this.flush(); }
}
