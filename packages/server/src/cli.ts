#!/usr/bin/env node
// node:sqlite still prints an ExperimentalWarning on some Node 22 releases; hide just that one.
const origEmit = process.emitWarning.bind(process);
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  if (String(typeof w === 'string' ? w : w?.message).includes('SQLite is an experimental feature')) return;
  return (origEmit as (...a: unknown[]) => void)(w, ...rest);
}) as typeof process.emitWarning;

const { createServer } = await import('./server.js');
const { generate, seedConfig } = await import('./seed.js');
const { rebuild, seedHistory } = await import('./history.js');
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
  console.log(`obzerver ${VERSION} — zero-config observability for Express & Fastify

Usage:
  obzerver [start] [--port 4319] [--db ./.obzerver/obzerver.db] [--seed]
  obzerver seed [--hours 24] [--rpm 40]     fill the database with a realistic demo history
  obzerver keys [--project <slug>]          print ingest keys and the MCP token (all projects by default)
  obzerver projects                         list projects
  obzerver version

Environment:
  PORT, OBZERVER_DB, OBZERVER_PASSWORD (protect the dashboard), OBZERVER_RETENTION_DAYS (7, raw data),
  OBZERVER_HISTORY_DAYS (400, long-term roll-ups), OBZERVER_HISTORY_HOURLY_DAYS (90, then daily),
  OBZERVER_PUBLIC_URL (links in alerts), OBZERVER_OPEN_INGEST=true (accept telemetry without a key),
  OBZERVER_DEFAULT_KEY (fixed key on first run)`);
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
  process.stdout.write(`[obzerver] generating ${hours}h of demo telemetry…`);
  const t = Date.now();
  const r = await generate(srv.ingest, { hours, rpm, onProgress: () => process.stdout.write('.') });
  process.stdout.write(` done: ${r.requests} requests in ${((Date.now() - t) / 1000).toFixed(1)}s\n`);
  seedConfig(srv.db);
  // Long-term memory for the demo: roll up what was generated, then replay it over the 8 weeks before.
  rebuild(srv.db, Date.now() - hours * 3600e3);
  const n = seedHistory(srv.db, { days: 56 });
  process.stdout.write(`[obzerver] filled 8 weeks of history for baselines (${n} roll-up rows)\n`);
  await srv.alerts.evaluate();
}

if (cmd === 'keys') {
  const only = flagStr('project');
  const list = srv.projects.list().filter((p) => !only || p.slug === only);
  if (!list.length) { console.error(`Unknown project "${only}". Run \`obzerver projects\` to list them.`); process.exit(1); }
  for (const p of list) {
    const pdb = srv.projects.db(p.slug);
    console.log(`${p.name} (${p.slug})`);
    for (const k of pdb.all<{ key: string }>('SELECT key FROM keys WHERE revoked = 0 ORDER BY id')) console.log(`  ingest key  ${k.key}`);
    console.log(`  MCP token   ${pdb.get<{ v: string }>("SELECT v FROM settings WHERE k = 'mcp_token'")?.v ?? '—'}`);
  }
  await srv.app.close();
  process.exit(0);
}

if (cmd === 'projects') {
  for (const p of srv.projects.list()) {
    const n = srv.projects.db(p.slug).get<{ n: number }>('SELECT COUNT(*) n FROM services')!.n;
    console.log(`${p.slug.padEnd(24)} ${p.name}${p.isDefault ? ' (default)' : ''} · ${n} app${n === 1 ? '' : 's'}`);
  }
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
  ▁▂▅█▅▂▁ obzerver ${VERSION} is running

  Dashboard   ${url}
  Ingest      ${url}/v1/ingest
  MCP         ${url}/mcp
  Database    ${srv.config.dbFile}
  ${srv.config.password ? 'Dashboard is password protected.' : 'Dashboard is open (set OBZERVER_PASSWORD to protect it).'}

  Connect an Express or Fastify app:

    npm i @obzerver/node
    OBZERVER_KEY=${keys[0]?.key ?? '<key>'} OBZERVER_ENDPOINT=${url} \\
      node --import @obzerver/node/register server.ts
`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { void srv.app.close().then(() => process.exit(0)); });
