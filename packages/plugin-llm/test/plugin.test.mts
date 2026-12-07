// @obzerver/plugin-llm: the plugin model itself (the LLM calls through the real SDKs are in llm.test.mts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

test('0.25.0: @obzerver/node has no LLM code of its own; without the plugin, an app with an LLM SDK is told once how to get it', () => {
  assert.equal(fs.existsSync(path.join(here, '../../sdk/src/llm')), false, 'the built-in copy is gone');
  assert.equal(fs.existsSync(path.join(here, '../../sdk/dist/llm')), false, 'and no stale build of it ships: the build clears dist first');
  const sdkPkg = JSON.parse(fs.readFileSync(path.join(here, '../../sdk/package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  assert.ok(!Object.keys(sdkPkg.dependencies ?? {}).includes('@obzerver/plugin-llm'), 'not pulled in by the SDK');
  const { llmHint } = require('../../sdk/dist/plugins.js') as typeof import('../../sdk/dist/plugins.js');
  // This repo has openai, @anthropic-ai/sdk, @google/genai and ai installed (dev dependencies of these tests).
  assert.match(llmHint(here) ?? '', /^found openai, @anthropic-ai\/sdk, @google\/genai, ai but not @obzerver\/plugin-llm.*npm i @obzerver\/plugin-llm$/);
  // An app without any of them: nothing to say.
  assert.equal(llmHint(fs.mkdtempSync(path.join(os.tmpdir(), 'obz-'))), null);
});

test('its version is the package version, and the package exports the plugin as default', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '../package.json'), 'utf8')) as { version: string; peerDependencies: Record<string, string> };
  const mod = require('../dist/index.js') as { default: () => { name: string; version: string }; llm: unknown; PLUGIN_VERSION: string };
  assert.equal(mod.PLUGIN_VERSION, pkg.version);
  assert.equal(mod.default, mod.llm);
  assert.deepEqual([mod.default().name, mod.default().version], ['llm', pkg.version]);
  assert.equal(pkg.peerDependencies['@obzerver/node'], `^${pkg.version}`, 'released in lockstep with the SDK');
});

test('loading: given in options beats found, one per name, a newer or older plugin is named, a broken one is skipped', () => {
  const { loadPlugins, discover } = require('../../sdk/dist/plugins.js') as typeof import('../../sdk/dist/plugins.js');
  const logs: string[] = [];
  const agent = { options: { instrument: { llm: true }, llm: { captureContent: true, maxContentChars: 32000, detectSecrets: true } }, redactor: { string: (s: string) => s }, transport: null,
    reportSecrets() {}, debug() {}, log: (...a: unknown[]) => logs.push(a.join(' ')) } as never;
  const setups: string[] = [];
  const mk = (name: string, version: string, tag: string, fail = false) => ({ name, version, setup() { if (fail) throw new Error('boom'); setups.push(tag); } });
  // Found in this repo's node_modules: @obzerver/plugin-llm (a workspace link).
  assert.ok(discover(here).some((d) => d.pkg === '@obzerver/plugin-llm' && d.plugin.name === 'llm'));
  const loaded = loadPlugins(agent, '0.24.0', [mk('llm', '0.24.0', 'given'), mk('llm', '0.24.0', 'twice'), mk('x', '0.23.9', 'old'), mk('bad', '0.24.0', 'bad', true)], here);
  assert.deepEqual(loaded.map((p) => p.name), ['llm', 'x']);
  assert.deepEqual(setups, ['given', 'old'], 'the given llm plugin, not the found one or a second given one');
  assert.ok(logs.some((l) => /plugin x 0\.23\.9 is for @obzerver\/node 0\.23\.x, this is 0\.24\.0/.test(l)));
  assert.ok(logs.some((l) => /plugin bad failed to start: boom/.test(l)));
  // plugins: false finds nothing.
  assert.deepEqual(loadPlugins(agent, '0.24.0', false, here), []);
  // Nothing installed: nothing found.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-'));
  assert.deepEqual(discover(empty).filter((d) => d.pkg.startsWith('@obzerver/')).map((d) => d.pkg), []);
});
