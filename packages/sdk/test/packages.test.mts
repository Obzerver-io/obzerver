// 0.33.2: the packages a process has loaded: what is reported, who loaded it, and what is left out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WirePackages } from '../dist/protocol.js';

const require = createRequire(import.meta.url);
const { PackageReporter, packageRoot, publicPackage } = require('../dist/packages.js') as typeof import('../dist/packages.js');

function app(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-pkgs-')));
  const lib = (at: string, pkg: object, files: Record<string, string>) => {
    fs.mkdirSync(path.join(dir, 'node_modules', at), { recursive: true });
    for (const [f, text] of Object.entries({ 'package.json': JSON.stringify(pkg), ...files })) { const to = path.join(dir, 'node_modules', at, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text); }
  };
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"shop","type":"module","dependencies":{"early-lib":"7"}}');
  // A nested package.json (as dual packages have in dist/) is not the package's.
  lib('old-lib', { name: 'old-lib', version: '1.2.3', main: 'dist/i.js' }, { 'dist/i.js': "require('deep-lib')", 'dist/package.json': '{"type":"commonjs","version":"9.9.9","name":"wrong"}' });
  lib('old-lib/node_modules/deep-lib', { name: 'deep-lib', version: '0.1.7' }, { 'index.js': '' });
  lib('esm-lib', { name: 'esm-lib', version: '2.0.0', type: 'module', exports: './i.js' }, { 'i.js': "import 'esm-dep'" });
  lib('esm-dep', { name: 'esm-dep', version: '3.0.0', type: 'module', exports: './i.js' }, { 'i.js': 'export {}' });
  lib('secret-lib', { name: 'secret-lib', version: '1.0.0', private: true }, { 'index.js': '' });
  lib('@acme/ui', { name: '@acme/ui', version: '1.0.0', publishConfig: { registry: 'https://npm.acme.io/' } }, { 'index.js': '' });
  lib('early-lib', { name: 'early-lib', version: '7.0.0', type: 'module', exports: './i.js', dependencies: { 'early-dep': '1' } }, { 'i.js': "import 'early-dep'" });
  lib('early-dep', { name: 'early-dep', version: '8.0.0', type: 'module', exports: './i.js' }, { 'i.js': 'export {}' });
  lib('late-lib', { name: 'late-lib', version: '5.0.0' }, { 'index.js': '' });
  lib('never-lib', { name: 'never-lib', version: '6.0.0' }, { 'index.js': '' });
  fs.writeFileSync(path.join(dir, 'sdk-line.mjs'), `import { createRequire } from 'node:module';
const [,, collector, mode] = process.argv;
createRequire(import.meta.url)(process.env.SDK).default.init({ appKey: 'obz_live_x', endpoint: collector, serviceId: 'shop', flushInterval: 1000, runtimeMetricsInterval: 60000, ...(mode === 'off' ? { packages: false } : {}) });`);
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/packages-app.mjs', import.meta.url)), path.join(dir, 'app.mjs'));
  return dir;
}
async function run(mode: string): Promise<WirePackages[]> {
  const got: WirePackages[] = [];
  const collector = http.createServer((req, res) => {
    const c: Buffer[] = [];
    req.on('data', (d: Buffer) => c.push(d));
    req.on('end', () => { got.push(...((JSON.parse(zlib.gunzipSync(Buffer.concat(c)).toString()) as IngestPayload).packages ?? [])); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', () => r()));
  const dir = app();
  const p = spawn(process.execPath, [path.join(dir, 'app.mjs'), `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, mode], { cwd: dir, env: { ...process.env, SDK: fileURLToPath(new URL('../dist/index.js', import.meta.url)) } });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => p.on('close', r));
  collector.close();
  assert.equal(code, 0, err);
  return got;
}
const esm = typeof (require('node:module') as { registerHooks?: unknown }).registerHooks === 'function';
const find = (r: WirePackages, name: string) => r.list.find((x) => x[0] === name);

test('what is loaded, by require and import, with who loaded it; private packages and unused ones are left out', async () => {
  const [r, ...more] = await run('stay');
  assert.deepEqual(find(r, 'old-lib'), ['old-lib', '1.2.3', '']);
  assert.deepEqual(find(r, 'deep-lib'), ['deep-lib', '0.1.7', 'old-lib']);
  assert.deepEqual(find(r, 'early-lib'), ['early-lib', '7.0.0', ''], 'imported on the line after the SDK, resolved before it');
  assert.deepEqual(find(r, 'early-dep'), ['early-dep', '8.0.0', 'early-lib']);
  if (esm) {
    assert.deepEqual(find(r, 'esm-lib'), ['esm-lib', '2.0.0', '']);
    assert.deepEqual(find(r, 'esm-dep'), ['esm-dep', '3.0.0', 'esm-lib']);
    assert.equal(r.imports, undefined);
  } else assert.equal(r.imports, false);
  for (const n of ['secret-lib', '@acme/ui', 'never-lib', 'wrong', 'late-lib']) assert.equal(find(r, n), undefined, n);
  assert.equal(r.node, process.versions.node);
  assert.equal(r.platform, process.platform);
  assert.equal(r.bun, undefined);
  assert.equal(more.length, 0, 'nothing new within a minute, nothing sent');
});

test('a script that ends at once still reports, and packages: false sends nothing', async () => {
  const [r] = await run('exit');
  assert.ok(find(r, 'old-lib') && find(r, 'deep-lib'));
  assert.equal((await run('off')).length, 0);
});

test('one report until something changes or an hour passes', async () => {
  const t0 = Date.now(), sent: WirePackages[] = [];
  const p = new PackageReporter(t0);
  const tick = async (at: number) => { p.tick((r) => sent.push(r), at); await new Promise((r) => setTimeout(r, 60)); };
  p.imported(`file://${require.resolve('express')}`, undefined);
  await tick(t0 + 1000); assert.equal(sent.length, 0, 'the app is still starting');
  await tick(t0 + 5000); assert.equal(sent.length, 1);
  await tick(t0 + 20_000); await tick(t0 + 120_000); assert.equal(sent.length, 1);
  p.imported(`file://${require.resolve('ioredis')}`, `file://${require.resolve('express')}`);
  await tick(t0 + 240_000); assert.equal(sent.length, 2);
  assert.notEqual(sent[1].hash, sent[0].hash);
  assert.equal(sent[1].list.find((x) => x[0] === 'ioredis')![2], 'express');
  await tick(t0 + 4_000_000); assert.equal(sent.length, 3); assert.equal(sent[2].hash, sent[1].hash);
});

test('folders and package.json files', () => {
  const p = (s: string) => s.split('/').join(path.sep);
  assert.equal(packageRoot(p('/a/node_modules/x/lib/i.js')), p('/a/node_modules/x'));
  assert.equal(packageRoot(p('/a/node_modules/@s/x/i.js')), p('/a/node_modules/@s/x'));
  assert.equal(packageRoot(p('/a/node_modules/.pnpm/x@1.0.0/node_modules/x/i.js')), p('/a/node_modules/.pnpm/x@1.0.0/node_modules/x'));
  assert.equal(packageRoot(p('/a/node_modules/.prisma/client/index.js')), null, 'generated, not a package');
  assert.equal(packageRoot(p('/a/src/i.js')), null);
  assert.deepEqual(publicPackage('{"name":"a","version":"1.0.0","publishConfig":{"access":"public","registry":"https://registry.npmjs.org/"}}'), { name: 'a', version: '1.0.0' });
  for (const j of ['', '{', '{"name":"a"}', '{"name":"a","version":"1.0.0","private":true}', '{"name":"a","version":"1.0.0","publishConfig":{"access":"restricted"}}']) assert.equal(publicPackage(j), null, j);
});
