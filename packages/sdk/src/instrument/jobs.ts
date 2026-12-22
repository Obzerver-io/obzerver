import type { JobMeta } from '../agent';

const kPatched = Symbol.for('obzerver.jobs.patched');

type AnyFn = ((...a: any[]) => any) & { [kPatched]?: boolean };

/** What the job instrumentations need from the agent. */
export interface JobRunner {
  /** Run one invocation of fn as its own job trace. */
  runJob<R>(name: string, fn: () => R, meta: JobMeta, auto: boolean): R;
}

interface BullJob { name?: string; queueName?: string; attemptsMade?: number; timestamp?: number; processedOn?: number }
interface BullWorker { name?: string }

/**
 * BullMQ: every processor run becomes a job, inline or sandboxed processors alike.
 * Hooks Worker.prototype.callProcessJob (BullMQ 3–6), which wraps the user's processor.
 */
export function patchBullmq(bullmq: unknown, runner: JobRunner): boolean {
  const Worker = (bullmq as { Worker?: { prototype: Record<string, AnyFn> } }).Worker;
  const proto = Worker?.prototype;
  if (!proto || typeof proto.callProcessJob !== 'function' || proto.callProcessJob[kPatched]) return false;
  const orig = proto.callProcessJob;
  const wrapped: AnyFn = function (this: BullWorker, job: BullJob, ...rest: unknown[]) {
    const queue = this.name || job?.queueName || 'bullmq';
    return runner.runJob(job?.name || queue, () => orig.call(this, job, ...rest), {
      queue,
      attempt: (job?.attemptsMade || 0) + 1,
      queueWait: job?.timestamp ? Math.max(0, (job.processedOn || Date.now()) - job.timestamp) : null,
    }, true);
  };
  wrapped[kPatched] = true;
  proto.callProcessJob = wrapped;
  return true;
}

/** node-cron (v3/v4): every scheduled tick of a function task becomes a job. */
export function patchNodeCron(nodeCron: unknown, runner: JobRunner): boolean {
  const mod = nodeCron as Record<string, AnyFn | Record<string, AnyFn> | undefined>;
  if (typeof mod.schedule !== 'function' || (mod.schedule as AnyFn)[kPatched]) return false;
  const wrapTask = (expression: unknown, func: unknown, options: unknown): unknown => {
    if (typeof func !== 'function') return func; // v4 background tasks take a file path; those run in a child process
    const user = func as AnyFn;
    const name = (options as { name?: string } | undefined)?.name || user.name || `cron ${String(expression)}`;
    const w = function (this: unknown, ...args: unknown[]) {
      return runner.runJob(name, () => user.apply(this, args), { queue: 'cron', attempt: 1, queueWait: null }, true);
    };
    Object.defineProperty(w, 'name', { value: user.name });
    return w;
  };
  const patchFn = (holder: Record<string, unknown>, key: 'schedule' | 'createTask') => {
    const orig = holder[key] as AnyFn | undefined;
    if (typeof orig !== 'function' || orig[kPatched]) return;
    const w: AnyFn = function (this: unknown, expression: unknown, func: unknown, options: unknown, ...rest: unknown[]) {
      return orig.call(this, expression, wrapTask(expression, func, options), options, ...rest);
    };
    w[kPatched] = true;
    holder[key] = w;
  };
  const holders = [mod as Record<string, unknown>];
  // v4 also exposes the same functions on a default/nodeCron object.
  for (const k of ['default', 'nodeCron']) {
    const o = mod[k];
    if (o && typeof o === 'object' && o !== mod) holders.push(o as Record<string, unknown>);
  }
  for (const h of holders) { patchFn(h, 'schedule'); patchFn(h, 'createTask'); }
  return true;
}

interface CronJobLike { name?: string; cronTime?: { source?: unknown } }

/** cron (kelektiv, v2–v4): every onTick callback run becomes a job. */
export function patchCron(cron: unknown, runner: JobRunner): boolean {
  const CronJob = (cron as { CronJob?: { prototype: Record<string, AnyFn> } }).CronJob;
  const proto = CronJob?.prototype;
  if (!proto || typeof proto.addCallback !== 'function' || proto.addCallback[kPatched]) return false;
  const orig = proto.addCallback;
  const wrapped: AnyFn = function (this: CronJobLike, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== 'function') return orig.call(this, callback, ...rest);
    const cronJob = this;
    const user = callback as AnyFn;
    const cb = function (this: unknown, ...args: unknown[]) {
      const name = cronJob.name || (user.name && user.name !== 'bound ' ? user.name.replace(/^bound /, '') : '') || `cron ${String(cronJob.cronTime?.source ?? '')}`;
      return runner.runJob(name, () => user.apply(this, args), { queue: 'cron', attempt: 1, queueWait: null }, true);
    };
    return orig.call(this, cb, ...rest);
  };
  wrapped[kPatched] = true;
  proto.addCallback = wrapped;
  return true;
}
