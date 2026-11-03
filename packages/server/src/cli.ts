#!/usr/bin/env node
// node:sqlite still prints an ExperimentalWarning on some Node 22 releases; hide just that one.
const origEmit = process.emitWarning.bind(process);
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  if (String(typeof w === 'string' ? w : w?.message).includes('SQLite is an experimental feature')) return;
  return (origEmit as (...a: unknown[]) => void)(w, ...rest);
}) as typeof process.emitWarning;

const { createServer } = await import('./server.js');
const { generate } = await import('./seed.js');
const { VERSION } = await import('./version.js');

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'start';
function flag(name: string): string | true | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const flagStr = (name: string): string | undefined => { const v = flag(name); return typeof v === 'string' ? v : undefined; };

if (cmd === 'help' || flag('help')) {
  console.log(`tracebeam ${VERSION} — zero-config observability for Express & Fastify

Usage:
  tracebeam [start] [--port 4319] [--db ./.tracebeam/tracebeam.db] [--seed]
  tracebeam seed [--hours 24] [--rpm 40]     fill the database with a realistic demo history
  tracebeam keys                             print ingest keys and the MCP token
  tracebeam version

Environment:
  PORT, TRACEBEAM_DB, TRACEBEAM_PASSWORD (protect the dashboard), TRACEBEAM_RETENTION_DAYS (7),
  TRACEBEAM_PUBLIC_URL (links in alerts), TRACEBEAM_OPEN_INGEST=true (accept telemetry without a key),
  TRACEBEAM_DEFAULT_KEY (fixed key on first run)`);
  process.exit(0);
}

if (cmd === 'version' || flag('version')) {
  console.log(VERSION);
  process.exit(0);
}

const srv = await createServer({ port: flagStr('port'), dbFile: flagStr('db'), alertIntervalMs: Number(flagStr('alert-interval') ?? 30000) });
const keys = srv.db.all<{ key: string }>('SELECT key FROM keys WHERE revoked = 0 ORDER BY id');
const mcpToken = srv.db.get<{ v: string }>("SELECT v FROM settings WHERE k = 'mcp_token'")?.v;

async function seed(): Promise<void> {
  const hours = Number(flagStr('hours') ?? 24);
  const rpm = Number(flagStr('rpm') ?? 40);
  process.stdout.write(`[tracebeam] generating ${hours}h of demo telemetry…`);
  const t = Date.now();
  const r = await generate(srv.ingest, { hours, rpm, onProgress: () => process.stdout.write('.') });
  process.stdout.write(` done: ${r.requests} requests in ${((Date.now() - t) / 1000).toFixed(1)}s\n`);
  await srv.alerts.evaluate();
}

if (cmd === 'keys') {
  console.log('Ingest keys:');
  for (const k of keys) console.log(`  ${k.key}`);
  console.log(`MCP token: ${mcpToken}`);
  await srv.app.close();
  process.exit(0);
}

if (cmd === 'seed') {
  await seed();
  await srv.app.close();
  process.exit(0);
}

await srv.listen();
if (flag('seed')) await seed();
const url = srv.config.publicUrl || `http://localhost:${srv.config.port}`;
console.log(`
  ▁▂▅█▅▂▁ tracebeam ${VERSION} is running

  Dashboard   ${url}
  Ingest      ${url}/v1/ingest
  MCP         ${url}/mcp
  Database    ${srv.config.dbFile}
  ${srv.config.password ? 'Dashboard is password protected.' : 'Dashboard is open (set TRACEBEAM_PASSWORD to protect it).'}

  Connect an Express or Fastify app:

    npm i @tracebeam/node
    TRACEBEAM_KEY=${keys[0]?.key ?? '<key>'} TRACEBEAM_ENDPOINT=${url} \\
      node --import @tracebeam/node/register server.ts
`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { void srv.app.close().then(() => process.exit(0)); });
