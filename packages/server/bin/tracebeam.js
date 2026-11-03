#!/usr/bin/env node
// node:sqlite still prints an ExperimentalWarning on some Node 22 releases; it is stable enough here.
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (String(w && w.message ? w.message : w).includes('SQLite is an experimental feature')) return;
  return origEmit.call(this, w, ...rest);
};

const { createServer } = await import('../src/server.js');
const { generate } = await import('../src/seed.js');

const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'start';
const flag = (name, fb) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fb;
  const v = args[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

if (cmd === 'help' || flag('help')) {
  console.log(`tracebeam — zero-config observability for Express & Fastify

Usage:
  tracebeam [start] [--port 4319] [--db ./.tracebeam/tracebeam.db] [--seed]
  tracebeam seed [--hours 24] [--rpm 40]     fill the database with a realistic demo history
  tracebeam keys                             print ingest keys and the MCP token

Environment:
  PORT, TRACEBEAM_DB, TRACEBEAM_PASSWORD (protect the dashboard), TRACEBEAM_RETENTION_DAYS (7),
  TRACEBEAM_PUBLIC_URL (links in alerts), TRACEBEAM_OPEN_INGEST=true (accept telemetry without a key),
  TRACEBEAM_DEFAULT_KEY (fixed key on first run)`);
  process.exit(0);
}

const srv = await createServer({ port: flag('port'), dbFile: flag('db'), alertIntervalMs: Number(flag('alert-interval', 30000)) });
const keys = srv.db.prepare('SELECT key FROM keys WHERE revoked = 0 ORDER BY id').all();
const mcpToken = srv.db.prepare("SELECT v FROM settings WHERE k = 'mcp_token'").get().v;

async function seed() {
  const hours = Number(flag('hours', 24));
  const rpm = Number(flag('rpm', 40));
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
const port = srv.config.port;
const url = srv.config.publicUrl || `http://localhost:${port}`;
console.log(`
  ▁▂▅█▅▂▁ tracebeam is running

  Dashboard   ${url}
  Ingest      ${url}/v1/ingest
  MCP         ${url}/mcp
  Database    ${srv.config.dbFile}
  ${srv.config.password ? 'Dashboard is password protected.' : 'Dashboard is open (set TRACEBEAM_PASSWORD to protect it).'}

  Connect an Express or Fastify app:

    npm i @tracebeam/node
    TRACEBEAM_KEY=${keys[0] ? keys[0].key : '<key>'} TRACEBEAM_ENDPOINT=${url} \\
      node -r @tracebeam/node/register server.js
`);

for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { await srv.app.close(); process.exit(0); });
