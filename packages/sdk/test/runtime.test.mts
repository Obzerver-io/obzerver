// Runtime sampler: CPU time split, limits for utilization (V8 heap limit, cores, container quotas).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import v8 from 'node:v8';
import { RuntimeSampler, cpuLimit, memLimit } from '../dist/runtime.js';

test('a runtime sample carries CPU time and the limits utilization is measured against', async () => {
  const pushed: any[] = [];
  const agent = { transport: { push: (_kind: string, item: unknown) => pushed.push(item) }, inflight: 3 } as any;
  const s = new RuntimeSampler(agent, 60000);
  const until = Date.now() + 60; while (Date.now() < until) Math.sqrt(Math.random()); // burn a little CPU
  s.sample();
  s.stop();
  const r = pushed[0];
  assert.ok(r.cpuUser > 0, 'user CPU time in ms');
  assert.ok(r.cpuSystem >= 0);
  assert.ok(r.intervalMs > 0);
  assert.equal(r.cores, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  assert.equal(r.heapLimit, v8.getHeapStatistics().heap_size_limit);
  assert.ok(r.heapUsed < r.heapLimit);
  assert.equal(r.inflight, 3);
  const cl = cpuLimit();
  assert.ok(cl === null || cl > 0);
  const ml = memLimit();
  assert.ok(ml === null || (ml > 0 && ml < os.totalmem()), 'a limit above the machine memory is no limit');
  assert.equal(r.memLimit, ml);
});
