// WAL checkpoints off the event loop, and a cap on the size of the log.
//
// SQLite writes go to the write-ahead log first; a checkpoint copies them into the database file. By default
// that happens inside a commit every ~4 MB, on the thread that committed: under a steady flood of telemetry,
// the event loop stalls for it again and again. Here a worker thread with its own connection checkpoints every
// second instead (PASSIVE: it never blocks the writer or readers), and the main connections turn the automatic
// checkpoint off. If the worker can't start or dies, the automatic checkpoint comes back.
//
// The log only starts over when a checkpoint has caught up and nothing still reads an older snapshot. Under a
// steady flood of writes, with dashboard reads running on their own thread, that moment may never come and the
// log grows without end (gigabytes in a minute). So past OBZERVER_WAL_LIMIT_MB the server pauses writes to that
// database (batches wait in the ingest queue, or are told to retry later; the event loop is never blocked),
// the worker truncates the log once the readers are done, and writes resume. A pause gives up after a few
// two seconds if readers keep the log busy, and is tried again on the next tick.
import { Worker } from 'node:worker_threads';

interface Target {
  file: string; enable(): void; restore(): void;
  /** Stop writing to this database until resume() (the log is being truncated). */
  pause?(): void; resume?(): void;
}

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const dbs = new Map();
const limit = workerData.limitBytes;
parentPort.on('message', (m) => {
  if (m.add && !dbs.has(m.add)) {
    try {
      const db = new DatabaseSync(m.add);
      // Truncating waits for readers to finish; not longer than this per try.
      db.exec('PRAGMA busy_timeout = 2000');
      dbs.set(m.add, { db, page: db.prepare('PRAGMA page_size').get().page_size, paused: false, since: 0 });
    } catch (e) { parentPort.postMessage({ failed: m.add, error: String(e && e.message || e) }); }
  }
  if (m.remove) { try { dbs.get(m.remove)?.db.close(); } catch {} dbs.delete(m.remove); }
  if (m.paused && dbs.has(m.paused)) { const d = dbs.get(m.paused); d.paused = true; d.since = Date.now(); truncate(m.paused, d); }
});
function truncate(file, d) {
  let ok = false;
  try { ok = d.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy === 0; } catch {}
  if (ok || Date.now() - d.since > 2000) { d.paused = false; parentPort.postMessage({ resume: file, truncated: ok }); }
}
setInterval(() => {
  for (const [file, d] of dbs) {
    try {
      if (d.paused) { truncate(file, d); continue; }
      const r = d.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      if (limit > 0 && r.log * d.page > limit) parentPort.postMessage({ full: file });
    } catch (e) { if (!String(e && e.message).includes('busy')) parentPort.postMessage({ failed: file, error: String(e && e.message || e) }); }
  }
}, 1000);
`;

let worker: Worker | null = null;
let broken = false;
const targets = new Map<string, Target>();
/** Log truncations since start: done, and given up on because readers kept the log busy. */
export const walStats = { truncated: 0, gaveUp: 0, paused: false };

function start(): Worker | null {
  if (worker || broken) return worker;
  try {
    const mb = Number(process.env.OBZERVER_WAL_LIMIT_MB ?? 1024);
    worker = new Worker(WORKER, { eval: true, workerData: { limitBytes: Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0 } });
    worker.on('message', (m: { failed?: string; full?: string; resume?: string; truncated?: boolean }) => {
      if (m.failed) targets.get(m.failed)?.restore();
      const full = m.full ? targets.get(m.full) : undefined;
      if (full?.pause) {
        full.pause();
        walStats.paused = true;
        worker?.postMessage({ paused: m.full });
      }
      if (m.resume) {
        if (m.truncated) walStats.truncated++; else walStats.gaveUp++;
        walStats.paused = false;
        targets.get(m.resume)?.resume?.();
      }
    });
    const down = () => {
      worker = null; broken = true;
      for (const t of targets.values()) { t.restore(); t.resume?.(); }
    };
    worker.on('error', down);
    worker.on('exit', down);
    // After the listeners: adding a 'message' listener holds the process open again.
    worker.unref();
  } catch {
    broken = true;
    worker = null;
  }
  return worker;
}

/** Checkpoint this database from the worker; returns false when it has to keep checkpointing itself. */
export function checkpointInBackground(target: Target): boolean {
  if (process.env.OBZERVER_BACKGROUND_CHECKPOINT === 'false') return false;
  const w = start();
  if (!w) return false;
  targets.set(target.file, target);
  w.postMessage({ add: target.file });
  target.enable();
  return true;
}

export function stopCheckpointing(file: string): void {
  const t = targets.get(file);
  if (!t) return;
  targets.delete(file);
  t.resume?.();
  worker?.postMessage({ remove: file });
}
