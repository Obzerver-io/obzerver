/**
 * Publishes the public packages to npm, in dependency order:
 *   @obzerver/node → @obzerver/plugin-llm → @obzerver/next → @obzerver/server
 *
 *   npm run publish:all                 # build, test, publish
 *   npm run publish:all -- --dry-run    # everything except the upload
 *   npm run publish:all -- --otp=123456 # 2FA code for the first package (you're asked again if it expires)
 *
 * Checks first: logged in, clean git tree, all three on the same version, HEAD tagged v<version>.
 * A version already on npm is skipped, so a run that stopped halfway can just be run again.
 * Builds and tests once up front, then publishes with --ignore-scripts so the 2FA code doesn't expire during
 * each package's prepublishOnly.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const ORDER = [
  { name: '@obzerver/node', dir: 'packages/sdk' },
  { name: '@obzerver/plugin-llm', dir: 'packages/plugin-llm' },
  { name: '@obzerver/next', dir: 'packages/next' },
  { name: '@obzerver/server', dir: 'packages/server' },
];

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
let otp = args.find((a) => a.startsWith('--otp='))?.slice(6) ?? '';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const out = (cmd: string, a: string[]): string => {
  try { return execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }).trim(); }
  catch { return ''; }
};
const run = (a: string[]): boolean => spawnSync(npm, a, { stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
const fail = (msg: string): never => { console.error(`\n✗ ${msg}`); process.exit(1); };
const ask = async (q: string): Promise<string> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(q)).trim(); } finally { rl.close(); }
};
const onNpm = (name: string, version: string): boolean => out(npm, ['view', `${name}@${version}`, 'version']) === version;

// ------------------------------------------------------------ checks
const versions = ORDER.map((p) => (JSON.parse(readFileSync(`${p.dir}/package.json`, 'utf8')) as { version: string }).version);
const version = versions[0];
if (versions.some((v) => v !== version)) fail(`versions differ: ${ORDER.map((p, i) => `${p.name}@${versions[i]}`).join(', ')}`);

const user = out(npm, ['whoami']);
if (!user && !dry) fail('not logged in to npm: run `npm login` first');
if (out('git', ['status', '--porcelain'])) fail('uncommitted changes: commit or stash them first');
const tags = out('git', ['tag', '--points-at', 'HEAD']).split('\n');
if (!tags.includes(`v${version}`)) fail(`HEAD isn't tagged v${version}`);

const todo = ORDER.filter((p) => !onNpm(p.name, version));
console.log(`Obzerver ${version}${dry ? ' (dry run)' : ''}, as ${user || '(not logged in)'}`);
for (const p of ORDER) console.log(`  ${todo.includes(p) ? '→ publish' : '✓ already on npm'}  ${p.name}@${version}`);
if (!todo.length) { console.log('\nNothing to publish.'); process.exit(0); }

// ------------------------------------------------------------ build and test once
console.log('\nBuilding and testing…');
if (!run(['run', 'build'])) fail('build failed');
if (!run(['test'])) fail('tests failed');

// ------------------------------------------------------------ publish, in order
for (const p of todo) {
  console.log(`\nPublishing ${p.name}@${version}…`);
  for (;;) {
    const a = ['publish', '-w', p.name, '--access', 'public', '--ignore-scripts'];
    if (dry) a.push('--dry-run');
    if (otp) a.push(`--otp=${otp}`);
    if (run(a)) break;
    if (dry) fail(`${p.name}: dry run failed`);
    if (onNpm(p.name, version)) break; // it got through despite the error
    otp = await ask('Publish failed. 2FA code to retry (empty to stop): ');
    if (!otp) fail(`stopped at ${p.name}. Run again to carry on from here.`);
  }
  otp = ''; // codes are single-use: ask for a fresh one if the next package needs it
  if (dry) continue;
  // Wait until the registry serves it, so the next package's dependency on it resolves.
  for (let i = 0; i < 30 && !onNpm(p.name, version); i++) await new Promise((r) => setTimeout(r, 2000));
  console.log(onNpm(p.name, version) ? `✓ ${p.name}@${version}` : `! ${p.name}@${version} isn't showing on npm yet; carrying on`);
}

console.log(dry ? '\nDry run done: nothing was uploaded.' : `\nDone. npm i @obzerver/node@${version} @obzerver/plugin-llm@${version} @obzerver/next@${version} / npx @obzerver/server@${version}`);
