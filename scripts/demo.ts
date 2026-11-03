// One-command demo: collector + dashboard, the Express shop, the Fastify billing
// service and a traffic generator. Needs Postgres and Redis:
//   DATABASE_URL=postgres://… REDIS_URL=redis://… npm run demo
// Add --seed to also load 24h of synthetic history.
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = process.env.TRACEBEAM_KEY || 'tb_live_demo';
const PORT = process.env.PORT || '4319';
const endpoint = `http://localhost:${PORT}`;
const seed = process.argv.includes('--seed');
const procs: ChildProcess[] = [];

function run(name: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, args, { cwd, env: { ...process.env, TRACEBEAM_KEY: KEY, TRACEBEAM_ENDPOINT: endpoint, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `[${name}]`.padEnd(10);
  const out = (d: Buffer) => String(d).split('\n').filter(Boolean).forEach((l) => process.stdout.write(`${tag} ${l.slice(0, 220)}\n`));
  p.stdout?.on('data', out);
  p.stderr?.on('data', out);
  p.on('exit', (c) => process.stdout.write(`${tag} exited (${c})\n`));
  procs.push(p);
  return p;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const serverArgs = [path.join(root, 'packages/server/dist/cli.js'), '--port', PORT, ...(seed ? ['--seed'] : [])];
run('server', serverArgs, root, { TRACEBEAM_DEFAULT_KEY: KEY });
await wait(seed ? 20000 : 2000);
run('shop', ['--import', './instrument.ts', 'server.ts'], path.join(root, 'examples/express-shop'), { PORT: '3001', BILLING_URL: 'http://localhost:3002' });
run('billing', ['--import', '@tracebeam/node/register', 'server.ts'], path.join(root, 'examples/fastify-billing'), { PORT: '3002', TRACEBEAM_SERVICE: 'billing' });
await wait(4000);
run('traffic', [path.join(root, 'scripts/traffic.ts'), process.env.RPS || '8'], root);
process.stdout.write(`\n  Dashboard: ${endpoint}\n\n`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { for (const p of procs) p.kill('SIGTERM'); setTimeout(() => process.exit(0), 1500); });
}
