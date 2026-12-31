import * as http from 'node:http';
import * as https from 'node:https';
import * as zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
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

const KINDS: QueueKind[] = ['traces', 'errors', 'logs', 'runtime', 'metrics', 'secrets', 'llm', 'redactions', 'packages'];

export class Transport {
  readonly endpoint: string;
  private readonly appKey: string;
  private readonly maxTracesPerBatch: number;
  private readonly maxQueue: number;
  private readonly timer: NodeJS.Timeout;
  meta: Pick<IngestPayload, 'sdk' | 'service'> | null = null;
  readonly q: Queues = { traces: [], errors: [], logs: [], runtime: [], metrics: [], secrets: [], llm: [], redactions: [], packages: [] };
  private dropped = 0;
  private sending = false;
  private failures = 0;
  /** The collector asked us to slow down (429): no sending before this time. */
  private pausedUntil = 0;
  private warned = new Set<number>();
  /** 0.32.9: a batch that wasn't confirmed, sent again as it was, under the same id, so the collector can tell it already
   *  stored it (a timeout after the write) and count it once. */
  private pending: { id: string; batch: Queues; dropped: number } | null = null;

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

  /** Items waiting to be sent, the unconfirmed batch included. */
  size(): number { return KINDS.reduce((n, k) => n + this.q[k].length + (this.pending?.batch[k].length ?? 0), 0); }

  private takeBatch(): Queues {
    return {
      traces: this.q.traces.splice(0, this.maxTracesPerBatch),
      errors: this.q.errors.splice(0, 2000),
      logs: this.q.logs.splice(0, 5000),
      runtime: this.q.runtime.splice(0, 500),
      metrics: this.q.metrics.splice(0, 5000),
      secrets: this.q.secrets.splice(0, 500),
      llm: this.q.llm.splice(0, 5000),
      redactions: this.q.redactions.splice(0, 500),
      packages: this.q.packages.splice(0, 10),
    };
  }

  /** Called at the start of each flush, to add what is counted rather than queued (0.25.4: redaction counts). */
  beforeFlush: (() => void) | null = null;

  async flush(): Promise<void> {
    try { this.beforeFlush?.(); } catch { /* counts only */ }
    if (this.sending || this.size() === 0 || !this.meta || Date.now() < this.pausedUntil) return;
    this.sending = true;
    try {
      while (this.size() > 0) {
        // The unconfirmed batch first, unchanged; otherwise a new one with a new id.
        const p = this.pending ?? { id: randomBytes(12).toString('base64url'), batch: this.takeBatch(), dropped: this.dropped };
        if (!this.pending) this.dropped = 0;
        this.pending = p;
        const payload: IngestPayload = { ...this.meta, batchId: p.id, sentAt: Date.now(), dropped: p.dropped, ...p.batch };
        try {
          await this.post(payload);
          this.pending = null;
          this.failures = 0;
        } catch (err) {
          if (err instanceof SlowDown) {
            // Rate limited: keep the batch and wait as long as the collector says. Not a failure.
            // Past the plan's limit the collector drops it instead, so it isn't sent again.
            this.pausedUntil = Date.now() + err.seconds * 1000;
            if (err.drop) { this.dropped += KINDS.reduce((n, k) => n + p.batch[k].length, 0); this.pending = null; }
            break;
          }
          this.failures++;
          if (this.failures === 1 || this.failures % 20 === 0) this.log(`could not reach collector at ${this.endpoint}: ${(err as Error).message}`);
          if (this.failures >= 10) this.pending = null;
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
          else if (code === 401) { this.once(401, 'collector rejected the app key (401). Check OBZERVER_KEY.'); resolve(); }
          else if (code === 403) { this.once(403, `collector refused this app's telemetry (403): ${errorText(text)}`); resolve(); }
          else if (code === 429) {
            const refused = /"usage"\s*:\s*"refused"/.test(text);
            if (refused) this.once(429, `collector refused telemetry: ${errorText(text)}`);
            reject(new SlowDown(Math.min(300, Math.max(1, Number(res.headers['retry-after']) || 5)), refused));
          }
          else reject(new Error(`HTTP ${code} ${text.slice(0, 200)}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }

  /** Say it once per status code, not on every batch. */
  private once(code: number, msg: string): void {
    if (this.warned.has(code)) return;
    this.warned.add(code);
    this.log(msg);
  }

  close(): Promise<void> { clearInterval(this.timer); this.pausedUntil = 0; return this.flush(); }
}

class SlowDown extends Error {
  /** drop: the collector refused this data for good (plan limit), so it isn't sent again. */
  constructor(readonly seconds: number, readonly drop = false) { super(`rate limited, retry in ${seconds}s`); }
}

function errorText(body: string): string {
  try { return String((JSON.parse(body) as { error?: string }).error ?? body).slice(0, 200); } catch { return body.slice(0, 200); }
}
