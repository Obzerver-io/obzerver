#!/usr/bin/env node
/**
 * `npx @obzerver/node init`: connects an app to Obzerver.
 *
 * 1. Installs @obzerver/node with the project's package manager (unless it is already a dependency).
 * 2. Adds `import '@obzerver/node/register'` as the first line of the app's entry file, so the SDK starts before
 *    express, pg or bullmq are loaded. Under tsx, ts-node, nodemon and `nest start` alike, with no change to scripts.
 * 3. Writes OBZERVER_ENDPOINT, OBZERVER_SERVICE and OBZERVER_KEY to .env (never overwriting a value that is there),
 *    and makes sure .env is git-ignored.
 *
 * Safe to run twice: whatever is already in place is left as it is. `--dry-run` shows the plan and changes nothing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface InitOptions {
  cwd: string;
  url?: string;
  key?: string;
  service?: string;
  entry?: string;
  install?: boolean;
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface InitResult {
  entry: string | null;
  packageManager: PackageManager;
  framework: string | null;
  changes: string[];
  skipped: string[];
  next: string[];
}

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
const MARK = '@obzerver/node/register';
const ENTRY_GUESSES = ['src/main.ts', 'src/server.ts', 'src/index.ts', 'src/app.ts', 'server.ts', 'index.ts', 'app.ts', 'main.ts',
  'src/main.js', 'src/server.js', 'src/index.js', 'src/app.js', 'server.js', 'index.js', 'app.js', 'main.js', 'src/server.mjs', 'server.mjs', 'index.mjs'];

function readJson(file: string): Record<string, any> | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function packageManagerOf(cwd: string): PackageManager {
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) return 'bun';
  return 'npm';
}

export function frameworkOf(pkg: Record<string, any>): string | null {
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  if (deps['@nestjs/core']) return 'NestJS';
  if (deps.fastify) return 'Fastify';
  if (deps.express) return 'Express';
  if (deps.koa) return 'Koa';
  if (deps.hono) return 'Hono';
  return null;
}

/** A compiled path (dist/server.js) mapped back to its source (src/server.ts) when that exists. */
function toSource(cwd: string, file: string): string {
  const rel = file.replace(/^\.\//, '');
  const m = /^(?:dist|build|out|lib)\/(.+)\.(?:c|m)?js$/.exec(rel);
  if (m) for (const ext of ['.ts', '.mts', '.js']) {
    for (const dir of ['src/', '']) { const cand = `${dir}${m[1]}${ext}`; if (fs.existsSync(path.join(cwd, cand))) return cand; }
  }
  return rel;
}

/** The app's entry file: --entry, then package.json main, then the start/dev script, then common names. */
export function findEntry(cwd: string, pkg: Record<string, any>, explicit?: string): string | null {
  const ok = (f: string | undefined | null) => !!f && fs.existsSync(path.join(cwd, f)) && fs.statSync(path.join(cwd, f)).isFile();
  if (explicit) return ok(explicit) ? explicit.replace(/^\.\//, '') : null;
  const fromMain = pkg.main ? toSource(cwd, String(pkg.main)) : null;
  if (ok(fromMain)) return fromMain;
  for (const script of ['start', 'dev', 'start:dev', 'serve']) {
    const cmd = pkg.scripts?.[script];
    if (typeof cmd !== 'string') continue;
    const f = scriptFile(cmd);
    if (f) { const src = toSource(cwd, f); if (ok(src)) return src; }
  }
  return ENTRY_GUESSES.find((f) => ok(f)) ?? null;
}

const RUNNERS = new Set(['node', 'tsx', 'ts-node', 'ts-node-dev', 'ts-node-esm', 'nodemon', 'bun']);
const TAKES_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '-e', '--eval', '--watch-path', '--exec', '-x', '--project', '-P']);

/** The script file a command runs: "node --import ./instrument.ts server.ts" → server.ts. */
export function scriptFile(cmd: string): string | null {
  for (const part of cmd.split(/&&|\|\||;/)) {
    const tokens = part.trim().split(/\s+/);
    const at = tokens.findIndex((t) => RUNNERS.has(t.replace(/^.*\//, '')));
    if (at < 0) continue;
    for (let i = at + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (TAKES_VALUE.has(t)) { i++; continue; }
      if (t.startsWith('-')) continue;
      if (/\.(?:[cm]?[jt]s|tsx)$/.test(t)) return t.replace(/^\.\//, '');
    }
  }
  return null;
}

/** Whether the file loads modules with require() rather than import. */
function isCommonJs(file: string, text: string, pkg: Record<string, any>): boolean {
  if (/\.(?:m[jt]s|ts|tsx)$/.test(file) && !/\.cts$/.test(file)) return false;
  if (/\.cjs$/.test(file)) return true;
  if (/^\s*import\s[^(]/m.test(text) || /^\s*export\s/m.test(text)) return false;
  if (/\brequire\(/.test(text)) return true;
  return pkg.type !== 'module';
}

/** The text with the register line first (after a shebang and any leading 'use strict'). */
export function withRegister(text: string, commonJs: boolean): string {
  const line = commonJs
    ? `require('${MARK}'); // Obzerver: keep this first, so it starts before the libraries it traces`
    : `import '${MARK}'; // Obzerver: keep this first, so it starts before the libraries it traces`;
  const lines = text.split('\n');
  let at = 0;
  if (lines[0]?.startsWith('#!')) at = 1;
  while (at < lines.length && /^\s*(['"])use strict\1;?\s*$/.test(lines[at])) at++;
  lines.splice(at, 0, line);
  return lines.join('\n');
}

/** The .env text with the keys that aren't there yet appended; existing values are never changed. */
export function mergeEnv(text: string, values: Record<string, string>): { text: string; added: string[] } {
  const have = new Set(text.split('\n').map((l) => /^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=/.exec(l)?.[1]).filter(Boolean) as string[]);
  const add = Object.entries(values).filter(([k]) => !have.has(k));
  if (!add.length) return { text, added: [] };
  const block = ['# Obzerver', ...add.map(([k, v]) => `${k}=${v}`)].join('\n');
  return { text: `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${block}\n`, added: add.map(([k]) => k) };
}

function installCommand(pm: PackageManager): [string, string[]] {
  return pm === 'npm' ? ['npm', ['install', '@obzerver/node']] : [pm, ['add', '@obzerver/node']];
}

export function init(o: InitOptions): InitResult {
  const log = o.log ?? (() => {});
  const cwd = path.resolve(o.cwd);
  const pkgFile = path.join(cwd, 'package.json');
  const pkg = readJson(pkgFile);
  if (!pkg) throw new Error(`No package.json in ${cwd}. Run this in your app's folder.`);
  const pm = packageManagerOf(cwd);
  const framework = frameworkOf(pkg);
  const r: InitResult = { entry: null, packageManager: pm, framework, changes: [], skipped: [], next: [] };
  const write = (file: string, text: string) => { if (!o.dryRun) fs.writeFileSync(path.join(cwd, file), text); };

  // 1. The package
  const installed = !!(pkg.dependencies?.['@obzerver/node'] || pkg.devDependencies?.['@obzerver/node']);
  if (installed) r.skipped.push('@obzerver/node is already a dependency');
  else if (o.install === false) r.next.push(`Install the SDK: ${installCommand(pm).flat().join(' ')}`);
  else {
    const [cmd, args] = installCommand(pm);
    r.changes.push(`Installed @obzerver/node (${cmd} ${args.join(' ')})`);
    if (!o.dryRun) {
      log(`Installing @obzerver/node with ${cmd}…`);
      const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
      if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed. Install it yourself, then run this again with --no-install.`);
    }
  }

  // 2. The entry file
  const entry = findEntry(cwd, pkg, o.entry);
  r.entry = entry;
  if (!entry) {
    r.next.push(o.entry ? `${o.entry} wasn't found. Pass the file your app starts from: --entry src/server.ts`
      : "Couldn't tell which file your app starts from. Run again with --entry src/server.ts, or add this as its first line: import '@obzerver/node/register';");
  } else {
    const text = fs.readFileSync(path.join(cwd, entry), 'utf8');
    if (text.includes(MARK) || /@obzerver\/node['"]\s*\)?;?\s*$/m.test(text) && /\binit\s*\(/.test(text)) r.skipped.push(`${entry} already starts Obzerver`);
    else {
      const cjs = isCommonJs(entry, text, pkg);
      write(entry, withRegister(text, cjs));
      r.changes.push(`Added ${cjs ? `require('${MARK}')` : `import '${MARK}'`} as the first line of ${entry}`);
    }
  }

  // 3. Settings
  const envFile = '.env';
  const envText = fs.existsSync(path.join(cwd, envFile)) ? fs.readFileSync(path.join(cwd, envFile), 'utf8') : '';
  const service = (o.service || String(pkg.name || path.basename(cwd))).replace(/^@[^/]+\//, '').slice(0, 100);
  const values: Record<string, string> = { OBZERVER_ENDPOINT: o.url || 'http://localhost:4319', OBZERVER_SERVICE: service };
  if (o.key) values.OBZERVER_KEY = o.key;
  const env = mergeEnv(envText, values);
  if (env.added.length) { write(envFile, env.text); r.changes.push(`Wrote ${env.added.join(', ')} to .env`); }
  else r.skipped.push('.env already has the Obzerver settings');
  if (!o.key && !/^\s*OBZERVER_KEY\s*=/m.test(envText)) r.next.push('Add your ingest key to .env: OBZERVER_KEY=… (the server prints it on its first start, and the Connect an app page in the dashboard creates one)');

  const ignoreFile = path.join(cwd, '.gitignore');
  const ignore = fs.existsSync(ignoreFile) ? fs.readFileSync(ignoreFile, 'utf8') : '';
  if (!/^\s*\/?\.env\s*$/m.test(ignore) && !/^\s*\/?\.env\*\s*$/m.test(ignore)) {
    write('.gitignore', `${ignore}${ignore && !ignore.endsWith('\n') ? '\n' : ''}.env\n`);
    r.changes.push('Added .env to .gitignore');
  }

  if (framework === 'NestJS') r.next.push('NestJS runs on Express or Fastify underneath, so requests, queries and jobs are traced; class-level spans per provider come with the NestJS adapter later.');
  r.next.push(`Start your app as usual${pkg.scripts?.dev ? ` (${pm} run dev)` : pkg.scripts?.start ? ` (${pm} start)` : ''}, then open the Obzerver dashboard.`);
  return r;
}

function parseArgs(argv: string[]): { cmd: string | null; opts: Omit<InitOptions, 'cwd'> & { cwd?: string }; help: boolean } {
  const opts: Omit<InitOptions, 'cwd'> & { cwd?: string } = {};
  let cmd: string | null = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const [, v] = a.split('='); return v ?? argv[++i]; };
    if (a === '-h' || a === '--help') help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-install') opts.install = false;
    else if (a.startsWith('--url')) opts.url = val();
    else if (a.startsWith('--key')) opts.key = val();
    else if (a.startsWith('--service')) opts.service = val();
    else if (a.startsWith('--entry')) opts.entry = val();
    else if (a.startsWith('--cwd')) opts.cwd = val();
    else if (!a.startsWith('-') && !cmd) cmd = a;
  }
  return { cmd, opts, help };
}

const HELP = `Connect an app to Obzerver.

  npx @obzerver/node init [options]

Installs @obzerver/node, adds import '@obzerver/node/register' as the first line of your app's entry file,
and writes the settings to .env. Safe to run again.

Options
  --url <url>        Your Obzerver server (default http://localhost:4319)
  --key <key>        Your ingest key (otherwise add OBZERVER_KEY to .env yourself)
  --service <name>   The app's name in the dashboard (default: package.json name)
  --entry <file>     The file your app starts from, if it isn't found
  --no-install       Don't install the package
  --dry-run          Show what would change, change nothing
`;

export function main(argv = process.argv.slice(2), out: (s: string) => void = (s) => process.stdout.write(`${s}\n`)): number {
  const { cmd, opts, help } = parseArgs(argv);
  if (help || !cmd) { out(HELP); return help ? 0 : 1; }
  if (cmd !== 'init') { out(`Unknown command "${cmd}".\n\n${HELP}`); return 1; }
  try {
    const r = init({ ...opts, cwd: opts.cwd || process.cwd(), log: out });
    out(`${opts.dryRun ? 'Would connect' : 'Connected'} ${r.framework ? `this ${r.framework} app` : 'this app'} to Obzerver${opts.dryRun ? ' (dry run: nothing changed)' : ''}.\n`);
    for (const c of r.changes) out(`  ${opts.dryRun ? '•' : '✓'} ${c}`);
    for (const s of r.skipped) out(`  – ${s}`);
    if (r.next.length) { out('\nNext:'); for (const n of r.next) out(`  → ${n}`); }
    return 0;
  } catch (e) {
    out(`Error: ${(e as Error).message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
