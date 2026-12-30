#!/usr/bin/env node
// node:sqlite still prints an ExperimentalWarning on some Node 22 releases; hide just that one.
const origEmit = process.emitWarning.bind(process);
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  if (String(typeof w === 'string' ? w : w?.message).includes('SQLite is an experimental feature')) return;
  return (origEmit as (...a: unknown[]) => void)(w, ...rest);
}) as typeof process.emitWarning;

const { createServer, newPassword } = await import('./server.js');
const { hashSecret, setSetting, newMcpToken } = await import('./db.js');
const { createKey, listKeys, revokeKey } = await import('./keys.js');
const { generate, seedConfig } = await import('./seed.js');
const { rebuild, seedHistory } = await import('./history.js');
const { backfillUsage } = await import('./db.js');
const { VERSION } = await import('./version.js');
const { VaultError, encryptionKeyId, encryptionSource, KEY_FILE } = await import('./vault.js');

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
  obzerver keys [--project <slug>]          list keys (all projects by default)
  obzerver keys create [--project <slug>] [--name ci] [--kind ingest|read] [--env production] [--days 90]
                                            create a key and print it (only shown once)
  obzerver keys revoke <id> [--project <slug>]
  obzerver mcp-token [--project <slug>]     replace a project's MCP token and print the new one
  obzerver password [--set <password>]      set a new dashboard password (a generated one by default; before the first account)
  obzerver users                            list the accounts
  obzerver users reset <email>              print a link to set a new password (when someone is locked out)
  obzerver encryption                       are stored credentials encrypted, and with which key
  obzerver encryption forget                clear stored credentials whose key is lost, to enter them again (stop the server first)
  obzerver projects                         list projects
  obzerver version

Environment:
  PORT, HOST, OBZERVER_DB, OBZERVER_PASSWORD (the dashboard password; unset: one is generated and printed
  on first start unless HOST is localhost; "off" leaves the dashboard open), OBZERVER_RETENTION_DAYS (7, raw data),
  OBZERVER_HISTORY_DAYS (400, long-term roll-ups), OBZERVER_HISTORY_HOURLY_DAYS (90, then daily),
  OBZERVER_ENCRYPTION_KEY (encrypts stored tokens and passwords: your own key, auto or off; a new server makes one), OBZERVER_ENCRYPTION_KEY_PREVIOUS
  (the old key, for one start, when changing it), OBZERVER_PUBLIC_URL (links in alerts), OBZERVER_OPEN_INGEST=true (accept telemetry without a key),
  OBZERVER_DEFAULT_KEY (fixed key on first run), OBZERVER_INGEST_RATE (20 requests/s per key, 0 = no limit),
  OBZERVER_TRUST_PROXY (who may set X-Forwarded-For: private networks by default; true, false or CIDRs),
  OBZERVER_PLAN (usage plan on first start: self-hosted (default, no limits), free, pro, scale or enterprise),
  OBZERVER_INGEST_QUEUE (batches waiting to be written before senders are told to retry later, default 100),
  OBZERVER_SHED_LAG_MS (event-loop lag that does the same, default 500), OBZERVER_BACKGROUND_CHECKPOINT (true),
  OBZERVER_READ_THREADS (dashboard reads and roll-ups off the event loop, default 1), OBZERVER_WAL_LIMIT_MB (write-ahead log cap, default 1024),
  OBZERVER_READ_CACHE_MB (cache of window slots that are over, default 256)`);
  process.exit(0);
}

if (cmd === 'version' || flag('version')) {
  console.log(VERSION);
  process.exit(0);
}

const srv = await createServer({ port: flagStr('port'), dbFile: flagStr('db'), alertIntervalMs: Number(flagStr('alert-interval') ?? 30000), requirePassword: cmd === 'start', forgetSecrets: cmd === 'encryption' && args[1] === 'forget' })
  .catch((e: unknown): never => { if (!(e instanceof VaultError)) throw e; console.error(`[obzerver] Not started. ${e.message}`); process.exit(1); });
const done = async (code = 0): Promise<never> => { await srv.app.close(); process.exit(code); };
const projectDb = (): ReturnType<typeof srv.projects.db> => {
  const slug = flagStr('project') ?? 'default';
  if (!srv.projects.has(slug)) { console.error(`Unknown project "${slug}". Run \`obzerver projects\` to list them.`); process.exit(1); }
  return srv.projects.db(slug);
};
const ago = (t: number | null) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : 'never');

async function seed(): Promise<void> {
  const hours = Number(flagStr('hours') ?? 24);
  const rpm = Number(flagStr('rpm') ?? 40);
  process.stdout.write(`[obzerver] generating ${hours}h of demo telemetry…`);
  const t = Date.now();
  const r = await generate(srv.ingest, { hours, rpm, onProgress: () => process.stdout.write('.') });
  process.stdout.write(` done: ${r.requests} requests in ${((Date.now() - t) / 1000).toFixed(1)}s\n`);
  seedConfig(srv.db);
  srv.redaction.noteKey('default', 'demo', 'obz_demo');
  // Usage by the day each event happened (live ingest counts by arrival).
  backfillUsage(srv.db);
  srv.usage.invalidate();
  // Long-term memory for the demo: roll up what was generated, then replay it over the 8 weeks before.
  rebuild(srv.db, Date.now() - hours * 3600e3);
  const n = seedHistory(srv.db, { days: 56 });
  // Then the late scenarios (unusual against that history), and anomaly detection over the demo's last hours.
  const now = Date.now();
  await generate(srv.ingest, { hours, rpm, now, release: r.release, late: true });
  // Features' demo data that needs all the demo's calls (0.28.1: Plus's provider bills).
  for (const f of srv.features) f.seedLate?.(srv.db, now);
  rebuild(srv.db, now - 2 * 3600e3);
  const { replay } = await import('./anomalies.js');
  const opened = replay(srv.db, now - 4 * 3600e3, now);
  for (const t of opened) await srv.alerts.onAnomaly(t);
  // 0.30.0: forecasts over the last day (one forming now, and a record of ones that came true).
  const { replay: replayForecasts, DEMO_REPLAY } = await import('./forecasts.js');
  const fc = replayForecasts(srv.db, now - 20 * 3600e3, now, DEMO_REPLAY.stepMs, DEMO_REPLAY.kinds);
  for (const t of fc) await srv.alerts.onForecast(t);
  process.stdout.write(`[obzerver] filled 8 weeks of history for baselines (${n} roll-up rows), ${opened.filter((t) => t.kind === 'opened').length} anomalies found, ${srv.db.get<{ n: number }>("SELECT COUNT(*) n FROM forecasts WHERE state = 'forming'")?.n ?? 0} forecasts forming\n`);
  await srv.alerts.evaluate();
}

if (cmd === 'keys' && args[1] === 'create') {
  try {
    const kind = flagStr('kind') ?? 'ingest';
    const { key, info } = createKey(projectDb(), { name: flagStr('name'), kind, environment: flagStr('env') ?? null, expiresInDays: flagStr('days') ? Number(flagStr('days')) : null });
    console.log(`${info.kind} key "${info.name}"${info.environment ? ` for ${info.environment}` : ''}${info.expires ? `, expires ${ago(info.expires)}` : ''}:\n\n  ${key}\n\nCopy it now: only its hash is stored.`);
  } catch (e) { console.error((e as Error).message); await done(1); }
  await done();
}

if (cmd === 'keys' && args[1] === 'revoke') {
  const id = Number(args[2]);
  if (!id) { console.error('Usage: obzerver keys revoke <id> [--project <slug>]'); await done(1); }
  console.log(revokeKey(projectDb(), id) ? `Key ${id} revoked.` : `No active key ${id}.`);
  await done();
}

if (cmd === 'keys') {
  const only = flagStr('project');
  const list = srv.projects.list().filter((p) => !only || p.slug === only);
  if (!list.length) { console.error(`Unknown project "${only}". Run \`obzerver projects\` to list them.`); await done(1); }
  for (const p of list) {
    const pdb = srv.projects.db(p.slug);
    console.log(`${p.name} (${p.slug})`);
    for (const k of listKeys(pdb)) {
      const state = k.revoked ? 'revoked' : k.expired ? 'expired' : 'active';
      console.log(`  #${String(k.id).padEnd(3)} ${k.kind.padEnd(6)} ${`${k.prefix}…`.padEnd(18)} ${k.name.padEnd(16)} ${(k.environment ?? 'any env').padEnd(12)} ${state.padEnd(8)} last used ${ago(k.lastUsed)}`);
    }
    console.log(`  MCP token ${pdb.get<{ v: string }>("SELECT v FROM settings WHERE k = 'mcp_token_prefix'")?.v ?? '—'}…`);
  }
  console.log('\nKeys are stored as hashes. Create a new one with `obzerver keys create`.');
  await done();
}

if (cmd === 'mcp-token') {
  console.log(`New MCP token (the old one stops working):\n\n  ${newMcpToken(projectDb())}\n`);
  await done();
}

// 0.27.0: the people who sign in, and a way back in for anyone locked out (the server's owner runs this on the server).
if (cmd === 'users') {
  const sub = args[1];
  const base = srv.config.publicUrl || `http://localhost:${srv.config.port}`;
  if (sub === 'reset') {
    const email = args[2];
    const u = email ? srv.accounts.byEmail(email) : null;
    if (!u) { console.error(email ? `No account for ${email}. \`obzerver users\` lists them.` : 'Usage: obzerver users reset <email>'); await done(1); }
    console.log(`Link to set a new password for ${u!.email} (works once, for 24 hours):\n\n  ${base}/reset/${srv.accounts.resetLink(u!.id, null)}\n`);
    await done();
  }
  const users = srv.accounts.list();
  if (!users.length) console.log('No accounts yet: the first person to open the dashboard creates the owner account.');
  for (const u of users) console.log(`${u.email.padEnd(32)} ${u.name.padEnd(24)} ${u.role}${u.disabled ? ' (disabled)' : ''}${u.lastLogin ? `  last sign-in ${new Date(u.lastLogin).toISOString().slice(0, 16).replace('T', ' ')}` : ''}`);
  await done();
}

if (cmd === 'password') {
  if (srv.accounts.count() > 0) { console.error('People sign in with their own accounts now. For a way back in: obzerver users reset <email>'); await done(1); }
  const pw = flagStr('set') ?? newPassword();
  if (pw.length < 8) { console.error('Use at least 8 characters.'); await done(1); }
  setSetting(srv.projects.root, 'password_hash', hashSecret(pw));
  console.log(`Dashboard password set${flagStr('set') ? '' : ':\n\n  ' + pw + '\n'}. Restart the server to use it.`);
  if (process.env.OBZERVER_PASSWORD) console.log('Note: OBZERVER_PASSWORD is set and takes precedence over this password.');
  await done();
}

if (cmd === 'encryption') {
  if (args[1] === 'forget') {
    const lost = srv.projects.forgotten;
    console.log(lost.length ? `Cleared ${lost.length} stored credential${lost.length === 1 ? '' : 's'} that could not be opened:\n${lost.map((w) => `  ${w}`).join('\n')}\nEnter them again in the dashboard.` : 'Nothing to clear: every stored credential can be opened.');
    await done();
  }
  const id = encryptionKeyId(srv.db);
  console.log(id ? `Stored credentials are encrypted (key ${id}, from ${encryptionSource(srv.db) === 'env' ? 'OBZERVER_ENCRYPTION_KEY' : `${KEY_FILE} next to the database: back it up`}).` : 'Stored credentials are plain text. Set OBZERVER_ENCRYPTION_KEY to a key (openssl rand -base64 32), or to `auto` to have one made, to encrypt them.');
  await done();
}

if (cmd === 'projects') {
  for (const p of srv.projects.list()) {
    const n = srv.projects.db(p.slug).get<{ n: number }>('SELECT COUNT(*) n FROM services')!.n;
    console.log(`${p.slug.padEnd(24)} ${p.name}${p.isDefault ? ' (default)' : ''} · ${n} app${n === 1 ? '' : 's'}`);
  }
  await done();
}

if (cmd === 'seed') {
  await seed();
  await srv.app.close();
  process.exit(0);
}

await srv.listen();
if (flag('seed')) await seed();
const url = srv.config.publicUrl || `http://localhost:${srv.config.port}`;
const first = srv.projects.firstSecrets('default');
const pw = srv.accounts.count() > 0
  ? `Sign in with your account (${srv.accounts.count()} account${srv.accounts.count() === 1 ? '' : 's'}; locked out? obzerver users reset <email>).${process.env.OBZERVER_PASSWORD ? '\n  OBZERVER_PASSWORD is no longer used for signing in now that accounts exist.' : ''}`
  : srv.generatedPassword
  ? `Dashboard password  ${srv.generatedPassword}
  (generated and shown once; set your own with OBZERVER_PASSWORD, or run \`obzerver password\`)`
  : srv.passwordSource === 'none'
    ? (srv.config.host && /^(127\.|::1$|localhost$)/.test(srv.config.host) ? 'Dashboard is open to this machine only (HOST is localhost).' : 'Dashboard is OPEN to anyone who can reach it (OBZERVER_PASSWORD=off).')
    : 'Dashboard is password protected.';
console.log(`
  ▁▂▅█▅▂▁ obzerver ${VERSION} is running

  Dashboard   ${url}
  Ingest      ${url}/v1/ingest
  MCP         ${url}/mcp
  Database    ${srv.config.dbFile}
  Credentials ${encryptionKeyId(srv.db) ? `encrypted (${encryptionSource(srv.db) === 'env' ? 'OBZERVER_ENCRYPTION_KEY' : `${KEY_FILE} next to the database: back it up too`})` : 'stored as plain text; set OBZERVER_ENCRYPTION_KEY=auto to encrypt them'}

  ${pw}
${first.ingestKey ? `
  Your ingest key (shown once; keys are stored as hashes):

    ${first.ingestKey}
` : ''}${first.mcpToken ? `
  MCP token (shown once):  ${first.mcpToken}
` : ''}
  Connect an Express or Fastify app:

    npm i @obzerver/node
    OBZERVER_KEY=${first.ingestKey ?? '<your ingest key>'} OBZERVER_ENDPOINT=${url} \\
      node --import @obzerver/node/register server.ts
${first.ingestKey ? '' : `
  Lost the key? Create one in Settings → API keys, or run \`obzerver keys create\`.
`}`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { void srv.app.close().then(() => process.exit(0)); });
