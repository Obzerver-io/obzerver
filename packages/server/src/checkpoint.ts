// WAL checkpoints off the event loop.
//
// SQLite writes go to the write-ahead log first; a checkpoint copies them into the database file. By default
// that happens inside a commit every ~4 MB, on the thread that committed: under a steady flood of telemetry,
// the event loop stalls for it again and again. Here a worker thread with its own connection checkpoints every
// second instead (PASSIVE: it never blocks the writer or readers), and the main connections turn the automatic
// checkpoint off. If the worker can't start or dies, the automatic checkpoint comes back.
import { Worker } from 'node:worker_threads';

interface Target { file: string; enable(): void; restore(): void }

const WORKER = `
const { parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const dbs = new Map();
parentPort.on('message', (m) => {
  if (m.add && !dbs.has(m.add)) { try { dbs.set(m.add, new DatabaseSync(m.add)); } catch (e) { parentPort.postMessage({ failed: m.add, error: String(e && e.message || e) }); } }
  if (m.remove) { try { dbs.get(m.remove)?.close(); } catch {} dbs.delete(m.remove); }
});
setInterval(() => {
  for (const [file, db] of dbs) {
    try { db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get(); } catch (e) { if (!String(e && e.message).includes('busy')) parentPort.postMessage({ failed: file, error: String(e && e.message || e) }); }
  }
}, 1000);
`;

let worker: Worker | null = null;
let broken = false;
const targets = new Map<string, Target>();

function start(): Worker | null {
  if (worker || broken) return worker;
  try {
    worker = new Worker(WORKER, { eval: true });
    worker.unref();
    worker.on('message', (m: { failed?: string }) => { if (m.failed) targets.get(m.failed)?.restore(); });
    const down = () => { worker = null; broken = true; for (const t of targets.values()) t.restore(); };
    worker.on('error', down);
    worker.on('exit', down);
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
  if (!targets.delete(file)) return;
  worker?.postMessage({ remove: file });
}
