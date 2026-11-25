// In the browser the database lives in memory on the page's own thread: the read worker has nothing to share
// it with, so every read runs inline, as on any in-memory database.
import type { Db } from '../../../server/src/db.ts';

export class Reader {
  constructor(_threads = 0) {}
  run<T>(_file: string | null, _db: Db, _module: string, _fn: string, _args: unknown[], inline: () => T): Promise<T> {
    try { return Promise.resolve(inline()); } catch (e) { return Promise.reject(e); }
  }
  forget(_file: string): void {}
  stats() { return { threads: 0, queued: 0, done: 0, failed: 0, restarts: 0 }; }
  async close(): Promise<void> {}
}
