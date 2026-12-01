// `npx @obzerver/node init` against throwaway projects. Runs the compiled CLI (dist/), as published.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cli = require('../dist/cli.js') as typeof import('../dist/cli.js');
const { loadObzerverEnv } = require('../dist/register-env.js') as typeof import('../dist/register-env.js');

function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-init-'));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  return dir;
}
const read = (dir: string, f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
const run = (dir: string, ...args: string[]) => { const out: string[] = []; const code = cli.main(['init', '--no-install', '--cwd', dir, ...args], (s) => out.push(s)); return { code, out: out.join('\n') }; };

test('a TypeScript Express app: the entry gets the import first, .env gets the settings, a second run changes nothing', () => {
  const dir = project({
    'package.json': JSON.stringify({ name: '@acme/shop-api', main: 'dist/server.js', scripts: { dev: 'tsx watch src/server.ts' }, dependencies: { express: '^5' } }),
    'src/server.ts': "import express from 'express';\nconst app = express();\napp.listen(3000);\n",
  });
  const first = run(dir, '--key', 'obz_live_abc', '--url', 'http://obz.internal:4319');
  assert.equal(first.code, 0);
  assert.match(first.out, /Connected this Express app/);
  const text = read(dir, 'src/server.ts');
  assert.ok(text.startsWith("import '@obzerver/node/register';"), 'dist/server.js maps to src/server.ts, and the import is first');
  assert.ok(text.includes("import express from 'express';"), 'the rest is unchanged');
  assert.equal(read(dir, '.env'), '# Obzerver\nOBZERVER_ENDPOINT=http://obz.internal:4319\nOBZERVER_SERVICE=shop-api\nOBZERVER_KEY=obz_live_abc\n');
  assert.equal(read(dir, '.gitignore'), '.env\n');
  assert.match(first.out, /Install the SDK: npm install @obzerver\/node/, 'with --no-install it says how');

  const second = run(dir, '--key', 'obz_live_other');
  assert.equal(read(dir, 'src/server.ts'), text, 'not added twice');
  assert.ok(read(dir, '.env').includes('OBZERVER_KEY=obz_live_abc') && !read(dir, '.env').includes('obz_live_other'), 'an existing value is never overwritten');
  assert.match(second.out, /already starts Obzerver/);
  assert.match(second.out, /\.env already has the Obzerver settings/);
});

test('a CommonJS app: require() after the shebang and "use strict"; an existing .env and .gitignore are kept', () => {
  const dir = project({
    'package.json': JSON.stringify({ name: 'billing', scripts: { start: 'node --env-file=.env -r ./tracing.js index.js' }, dependencies: { fastify: '^5' } }),
    'tracing.js': '',
    'index.js': "#!/usr/bin/env node\n'use strict';\nconst fastify = require('fastify')();\n",
    '.env': 'PORT=3000\nOBZERVER_ENDPOINT=http://keep.me:4319',
    '.gitignore': 'node_modules\n.env*\n',
    'pnpm-lock.yaml': '',
  });
  const r = run(dir);
  assert.equal(r.code, 0);
  assert.equal(read(dir, 'index.js'), "#!/usr/bin/env node\n'use strict';\nrequire('@obzerver/node/register'); // Obzerver: keep this first, so it starts before the libraries it traces\nconst fastify = require('fastify')();\n");
  assert.equal(read(dir, '.env'), 'PORT=3000\nOBZERVER_ENDPOINT=http://keep.me:4319\n\n# Obzerver\nOBZERVER_SERVICE=billing\n');
  assert.equal(read(dir, '.gitignore'), 'node_modules\n.env*\n', '.env* already covers it');
  assert.match(r.out, /pnpm add @obzerver\/node/, 'the package manager comes from the lockfile');
  assert.match(r.out, /OBZERVER_KEY=/, 'without --key it says to add the key');
});

test('--dry-run changes nothing; no entry file says what to do', () => {
  const dir = project({ 'package.json': JSON.stringify({ name: 'x', dependencies: { '@nestjs/core': '^11' } }), 'src/main.ts': "import { NestFactory } from '@nestjs/core';\n" });
  const before = read(dir, 'src/main.ts');
  const r = run(dir, '--dry-run');
  assert.equal(r.code, 0);
  assert.match(r.out, /Would connect this NestJS app.*dry run/);
  assert.equal(read(dir, 'src/main.ts'), before);
  assert.ok(!fs.existsSync(path.join(dir, '.env')) && !fs.existsSync(path.join(dir, '.gitignore')));

  const none = project({ 'package.json': JSON.stringify({ name: 'empty' }) });
  const n = run(none);
  assert.equal(n.code, 0);
  assert.match(n.out, /--entry src\/server\.ts/);
  assert.equal(run(project({}), '--dry-run').code, 1, 'no package.json is an error');
});

test('the script file a command runs', () => {
  assert.equal(cli.scriptFile('node --import ./instrument.ts server.ts'), 'server.ts');
  assert.equal(cli.scriptFile('NODE_ENV=production node -r dotenv/config dist/main.js'), 'dist/main.js');
  assert.equal(cli.scriptFile('npm run build && node --env-file .env build/index.js'), 'build/index.js');
  assert.equal(cli.scriptFile('nodemon --exec ts-node src/app.ts'), 'src/app.ts');
  assert.equal(cli.scriptFile('nest start --watch'), null);
});

test('register reads OBZERVER_* from .env when the environment does not set it, and nothing else', () => {
  const dir = project({ '.env': 'SECRET=nope\nOBZERVER_KEY="obz_live_q"\nexport OBZERVER_SERVICE=api # comment\nOBZERVER_ENDPOINT=http://env.file\n' });
  const env: NodeJS.ProcessEnv = { OBZERVER_ENDPOINT: 'http://from.environment' };
  assert.deepEqual(loadObzerverEnv(dir, env).sort(), ['OBZERVER_KEY', 'OBZERVER_SERVICE']);
  assert.deepEqual(env, { OBZERVER_ENDPOINT: 'http://from.environment', OBZERVER_KEY: 'obz_live_q', OBZERVER_SERVICE: 'api' });
});

test('the published binary runs', () => {
  const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '../dist/cli.js');
  const r = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /npx @obzerver\/node init/);
  assert.ok(fs.readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node'), 'keeps its shebang');
});
