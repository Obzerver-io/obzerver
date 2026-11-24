// No worker threads for the in-browser server: its database is in memory, so there are no checkpoints to move.
export class Worker {
  constructor() { throw new Error('worker_threads is not available in the demo'); }
}
export const parentPort = null;
export default { Worker, parentPort };
