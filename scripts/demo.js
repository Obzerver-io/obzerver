#!/usr/bin/env node
// One command demo: collector + dashboard, the Express shop, the Fastify billing
// service and a traffic generator. Needs Postgres and Redis:
//   DATABASE_URL=postgres://… REDIS_URL=redis://… npm run demo
// Add --seed to also load 24h of synthetic history.
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const KEY = process.env.TRACEBEAM_KEY || 'tb_live_demo';
const PORT = process.env.PORT || '4319';
const endpoint = `http://localhost:${PORT}`;
const env = { ...process.env, TRACEBEAM_KEY: KEY, TRACEBEAM_ENDPOINT: endpoint };
const procs = [];

function run(name, args, cwd, extraEnv = {}) {
  const p = spawn(process.execPath, args, { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `[${name}]`.padEnd(10);
  const out = (d) => String(d).split('\n').filter(Boolean).forEach((l) => process.stdout.write(`${tag} ${l.slice(0, 220)}\n`));
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  p.on('exit', (c) => process.stdout.write(`${tag} exited (${c})\n`));
  procs.push(p);
  return p;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const serverArgs = [path.join(root, 'packages/server/bin/tracebeam.js'), '--port', PORT];
  if (process.argv.includes('--seed')) serverArgs.push('--seed');
  run('server', serverArgs, root, { TRACEBEAM_DEFAULT_KEY: KEY });
  await wait(process.argv.includes('--seed') ? 20000 : 2000);
  run('shop', ['server.js'], path.join(root, 'examples/express-shop'), { PORT: '3001', BILLING_URL: 'http://localhost:3002' });
  run('billing', ['-r', '@tracebeam/node/register', 'server.js'], path.join(root, 'examples/fastify-billing'), { PORT: '3002', TRACEBEAM_SERVICE: 'billing' });
  await wait(4000);
  run('traffic', [path.join(root, 'scripts/traffic.js'), process.env.RPS || '8'], root);
  process.stdout.write(`\n  Dashboard: ${endpoint}\n\n`);
})();

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const p of procs) p.kill('SIGTERM'); setTimeout(() => process.exit(0), 1500); });
