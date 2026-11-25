// Group commit for ingest, and the signals for shedding load.
//
// Every SDK batch used to be its own SQLite transaction, and the commit was most of the cost. Batches are now
// queued and written together: one transaction per project per flush, a savepoint per batch (so a batch that
// fails is undone alone and its sender gets the error). A flush stops after a time budget and yields, so the
// dashboard, health checks and new requests keep getting turns while a backlog drains.
//
// Under more load than the disk can take, the queue would grow without end. Instead the ingest route asks
// shouldShed() first and answers 429 with Retry-After when the queue is long or the event loop lags; the SDK
// keeps the batch and sends it again later, so nothing is lost and the server stays responsive.
import { monitorEventLoopDelay } from 'node:perf_hooks';

interface Item { slug: string; work: () => unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void }

export interface IngestQueueOptions {
  /** Runs fn inside one transaction on the project's database (with the project as the current one). */
  runInTx: (slug: string, fn: () => void) => void;
  /** Longest a flush may block the event loop before yielding, ms. */
  budgetMs?: number;
  /** Batches waiting to be written before new ones are refused (OBZERVER_INGEST_QUEUE). */
  maxQueued?: number;
  /** Event-loop delay (p99 over the last half second) past which new batches are refused, ms. */
  maxLagMs?: number;
  /** Whether a project's database takes no writes for now (its log is being truncated): its batches wait. */
  isPaused?: (slug: string) => boolean;
}

export class IngestQueue {
  private items: Item[] = [];
  private scheduled = false;
  private readonly budgetMs: number;
  readonly maxQueued: number;
  readonly maxLagMs: number;
  private lag = 0;
  private readonly histogram = monitorEventLoopDelay({ resolution: 20 });
  private readonly timer: NodeJS.Timeout;
  /** Batches refused because the server was busy, since start. */
  shed = 0;
  /** Batches written, and flushes they took. */
  written = 0;
  flushes = 0;

  constructor(private readonly opts: IngestQueueOptions) {
    this.budgetMs = opts.budgetMs ?? 150;
    this.maxQueued = opts.maxQueued ?? 100;
    this.maxLagMs = opts.maxLagMs ?? 500;
    this.histogram.enable();
    this.timer = setInterval(() => {
      this.lag = this.histogram.percentile(99) / 1e6;
      this.histogram.reset();
    }, 500);
    this.timer.unref();
  }

  get queued(): number { return this.items.length; }
  get lagMs(): number { return this.lag; }

  /** Seconds to tell a sender to wait, or 0 to take the batch. */
  shouldShed(): number {
    const full = this.items.length >= this.maxQueued;
    const lagging = this.lag >= this.maxLagMs;
    if (!full && !lagging) return 0;
    this.shed++;
    // Longer waits for a longer backlog, with jitter so the senders don't all come back at once.
    const backlog = Math.ceil(this.items.length / Math.max(1, this.maxQueued / 4));
    return Math.min(30, 2 + backlog + Math.floor(Math.random() * 4));
  }

  /** Queue a write; resolves with its result once its transaction has committed. */
  submit<T>(slug: string, work: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.items.push({ slug, work, resolve: resolve as (v: unknown) => void, reject });
      if (!this.scheduled) { this.scheduled = true; setImmediate(() => this.flush()); }
    });
  }

  private flush(): void {
    this.scheduled = false;
    const start = performance.now();
    const paused = new Set<string>();
    while (this.items.length && performance.now() - start < this.budgetMs) {
      // One project at a time: its database, one transaction, as many batches as fit in the budget.
      let next: Item | undefined;
      for (const it of this.items) {
        if (paused.has(it.slug)) continue;
        if (this.opts.isPaused?.(it.slug)) { paused.add(it.slug); continue; }
        next = it;
        break;
      }
      if (!next) break;
      const slug = next.slug;
      const done: { item: Item; out?: unknown; err?: unknown }[] = [];
      try {
        this.opts.runInTx(slug, () => {
          for (let i = 0; i < this.items.length && performance.now() - start < this.budgetMs; ) {
            const item = this.items[i];
            if (item.slug !== slug) { i++; continue; }
            this.items.splice(i, 1);
            try { done.push({ item, out: item.work() }); } catch (err) { done.push({ item, err }); }
          }
        });
      } catch (err) {
        // The commit itself failed (disk full, I/O error): none of these were written.
        for (const d of done) d.item.reject(err);
        continue;
      }
      this.flushes++;
      for (const d of done) {
        if ('err' in d && d.err !== undefined) d.item.reject(d.err);
        else { this.written++; d.item.resolve(d.out); }
      }
    }
    if (this.items.length && !this.scheduled) {
      this.scheduled = true;
      // Only paused projects left: look again shortly rather than spinning.
      if (paused.size && this.items.every((it) => paused.has(it.slug))) setTimeout(() => this.flush(), 50);
      else setImmediate(() => this.flush());
    }
  }

  close(): void { clearInterval(this.timer); this.histogram.disable(); }
}
