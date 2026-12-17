// The background worker's side: its own connections to the project databases, and the read queries and
// roll-ups it runs on them, so they never hold up ingest on the server's event loop.
import { parentPort } from 'node:worker_threads';
import * as queries from './queries.js';
import * as simple from './simple.js';
import * as history from './history.js';
import * as anomalies from './anomalies.js';
import * as forecasts from './forecasts.js';
import * as correlate from './correlate.js';
import * as investigate from './investigate.js';
import * as investigation from './investigation.js';
import * as forecastInvestigation from './forecast-investigation.js';
import * as dbservers from './dbservers.js';
import * as llm from './llm.js';
import { Db, retention } from './db.js';
import { pruneSpanTrees } from './usage.js';

/** `path`: a module that isn't built in (Obzerver Plus's, 0.28.1), imported here on first use. */
export interface Job { id: number; file: string; module: string; fn: string; args: unknown[]; path?: string }
export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string; stack?: string };

const MODULES = { queries, simple, history, anomalies, forecasts, correlate, investigate, investigation, forecastInvestigation, dbservers, llm, maintenance: { retention, pruneSpanTrees } } as const;
const open = new Map<string, Db>();
const dbFor = (file: string): Db => {
  let d = open.get(file);
  if (!d) open.set(file, (d = Db.attach(file)));
  return d;
};

const imported = new Map<string, Promise<Record<string, unknown>>>();
const moduleOf = async (job: Job): Promise<Record<string, unknown>> => {
  const built = (MODULES as Record<string, unknown>)[job.module];
  if (built) return built as Record<string, unknown>;
  if (!job.path) throw new Error(`No module ${job.module}`);
  let m = imported.get(job.path);
  if (!m) imported.set(job.path, (m = import(job.path) as Promise<Record<string, unknown>>));
  return m;
};

parentPort?.on('message', async (job: Job | { close: string }) => {
  if ('close' in job) { open.get(job.close)?.close(); open.delete(job.close); return; }
  let reply: Reply;
  try {
    const fn = (await moduleOf(job))[job.fn];
    if (typeof fn !== 'function') throw new Error(`No ${job.module}.${job.fn}`);
    reply = { id: job.id, ok: true, value: (fn as (db: Db, ...a: unknown[]) => unknown)(dbFor(job.file), ...job.args) };
  } catch (e) {
    reply = { id: job.id, ok: false, error: (e as Error).message, stack: (e as Error).stack };
  }
  parentPort!.postMessage(reply);
});
