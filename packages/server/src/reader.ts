// Dashboard reads and long-term roll-ups run in a worker thread with its own database connection, so a slow
// page or an hour being rolled up never stalls ingest, /healthz or the other pages on the main event loop.
// In-memory databases (tests, the browser demo) can't be shared with a thread: they run inline instead.
import { Worker } from 'node:worker_threads';
import type { Db } from './db.js';
import type { Job, Reply } from './readworker.js';

type Module = Job['module'];

export interface ReaderStats { threads: number; queued: number; done: number; failed: number; restarts: number }

export class Reader {
  private readonly workers: Array<{ w: Worker; busy: number }> = [];
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; worker: number }>();
  private seq = 0;
  private done = 0;
  private failed = 0;
  private restarts = 0;
  private closed = false;

  /** `threads` 0 runs everything inline (the 0.15 behaviour). Threads start on first use. */
  constructor(private readonly threads = 1) {}

  private spawn(i: number): Worker {
    const w = new Worker(new URL('./readworker.js', import.meta.url));
    w.unref();
    w.on('message', (r: Reply) => {
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id);
      this.workers[p.worker].busy--;
      if (r.ok) { this.done++; p.resolve(r.value); } else {
        this.failed++;
        const e = new Error(r.error);
        if (r.stack) e.stack = r.stack;
        p.reject(e);
      }
    });
    // A crashed worker fails what it was running and is replaced.
    w.on('error', (e) => this.lost(i, e));
    w.on('exit', (code) => { if (!this.closed) this.lost(i, new Error(`The read worker stopped (${code})`)); });
    return w;
  }

  private lost(i: number, e: Error): void {
    for (const [id, p] of this.pending) if (p.worker === i) { this.pending.delete(id); this.failed++; p.reject(e); }
    if (this.closed || this.workers[i]?.busy === -1) return;
    const old = this.workers[i];
    old.busy = -1;
    old.w.removeAllListeners();
    void old.w.terminate();
    this.restarts++;
    this.workers[i] = { w: this.spawn(i), busy: 0 };
  }

  /**
   * Run `module.fn(db, ...args)`: in the worker when the database is a file, inline otherwise.
   * Arguments and results cross threads as structured clones (plain data).
   */
  run<T>(file: string | null, db: Db, module: Module, fn: string, args: unknown[], inline: () => T | Promise<T>, path?: string): Promise<T> {
    if (!file || !this.threads || this.closed) {
      try { return Promise.resolve(inline()); } catch (e) { return Promise.reject(e); }
    }
    while (this.workers.length < this.threads) this.workers.push({ w: this.spawn(this.workers.length), busy: 0 });
    // The least busy thread.
    let k = 0;
    for (let i = 1; i < this.workers.length; i++) if (this.workers[i].busy < this.workers[k].busy) k = i;
    const id = ++this.seq;
    this.workers[k].busy++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, worker: k });
      this.workers[k].w.postMessage({ id, file, module, fn, args, path } satisfies Job);
    });
  }

  /** Let the workers drop their connection to a database that is being deleted. */
  forget(file: string): void {
    for (const { w } of this.workers) w.postMessage({ close: file });
  }

  stats(): ReaderStats {
    return { threads: this.threads, queued: this.pending.size, done: this.done, failed: this.failed, restarts: this.restarts };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [, p] of this.pending) p.reject(new Error('The server is shutting down'));
    this.pending.clear();
    await Promise.all(this.workers.map(({ w }) => w.terminate()));
  }
}
