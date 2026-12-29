// Release inference (serviceVersion): option, env, CI/platform commits, .git, container revision, package.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { inferRelease, readGitCommit, normaliseRelease } = require('../dist/release.js') as typeof import('../dist/release.js');

const SHA = '81536c2152e2fcac4d3dcc053d7bc0cf5e3ff322';
const OTHER = 'abcdef0123456789abcdef0123456789abcdef01';

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'obz-release-')); }
function write(file: string, content: string): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }

test('reads the checked-out commit from .git in every layout', () => {
  const loose = tmp();
  write(path.join(loose, '.git/HEAD'), 'ref: refs/heads/main\n');
  write(path.join(loose, '.git/refs/heads/main'), `${SHA}\n`);
  assert.equal(readGitCommit(loose)?.sha, SHA, 'loose ref');

  const nested = path.join(loose, 'apps/api/src');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(readGitCommit(nested)?.sha, SHA, 'found from a subfolder');

  const packed = tmp();
  write(path.join(packed, '.git/HEAD'), 'ref: refs/heads/release\n');
  write(path.join(packed, '.git/packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${OTHER} refs/heads/main\n${SHA} refs/heads/release\n`);
  assert.equal(readGitCommit(packed)?.sha, SHA, 'packed-refs');

  const detached = tmp();
  write(path.join(detached, '.git/HEAD'), `${SHA}\n`);
  assert.equal(readGitCommit(detached)?.sha, SHA, 'detached HEAD');

  // A worktree: .git is a file pointing at <main>/.git/worktrees/<name>, refs live in the common dir.
  const main = tmp();
  write(path.join(main, '.git/refs/heads/feature'), `${OTHER}\n`);
  const wtGit = path.join(main, '.git/worktrees/wt');
  write(path.join(wtGit, 'HEAD'), 'ref: refs/heads/feature\n');
  write(path.join(wtGit, 'commondir'), '../..\n');
  const wt = tmp();
  write(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
  assert.equal(readGitCommit(wt)?.sha, OTHER, 'worktree');

  assert.equal(readGitCommit(tmp()), null, 'no repository');
});

test('serviceVersion is inferred: package.json version before any commit', () => {
  const repo = tmp();
  write(path.join(repo, '.git/HEAD'), `${SHA}\n`);
  const none = tmp();

  assert.deepEqual(inferRelease('v2.1.0', { OBZERVER_VERSION: 'x', GITHUB_SHA: OTHER }, repo, '1.0.0'), { version: 'v2.1.0', source: 'option' });
  assert.deepEqual(inferRelease(false, { OBZERVER_VERSION: 'x' }, repo, '1.0.0'), { version: null, source: 'disabled' }, 'false reports none');
  assert.deepEqual(inferRelease(undefined, { OBZERVER_VERSION: '3.0.0', GITHUB_SHA: OTHER }, repo, '1.0.0'), { version: '3.0.0', source: 'env', from: 'OBZERVER_VERSION' });
  assert.deepEqual(inferRelease(undefined, { GITHUB_SHA: OTHER, K_REVISION: 'rev-1' }, repo, '1.2.5'), { version: '1.2.5', source: 'package.json' }, 'package.json beats a CI commit');
  assert.deepEqual(inferRelease(undefined, {}, repo, '1.2.5'), { version: '1.2.5', source: 'package.json' }, 'package.json beats .git');
  assert.deepEqual(inferRelease(undefined, { GITHUB_SHA: OTHER, K_REVISION: 'rev-1' }, repo, undefined), { version: 'abcdef012345', source: 'ci', from: 'GITHUB_SHA' }, 'no package.json version: CI commit beats .git');
  assert.deepEqual(inferRelease(undefined, { VERCEL_GIT_COMMIT_SHA: OTHER }, none, undefined).from, 'VERCEL_GIT_COMMIT_SHA');
  assert.equal(inferRelease(undefined, { K_REVISION: 'rev-1' }, repo, undefined).source, 'git', '.git beats a container revision');
  assert.deepEqual(inferRelease(undefined, { K_REVISION: 'api-00042-xyz' }, none, undefined), { version: 'api-00042-xyz', source: 'container', from: 'K_REVISION' });
  assert.deepEqual(inferRelease(undefined, {}, none, undefined), { version: null, source: 'none' });
  assert.equal(inferRelease('   ', { OBZERVER_VERSION: '' }, repo, '1.0.0').source, 'package.json', 'blank values count as unset');
  assert.equal(inferRelease(undefined, {}, repo, '  ').source, 'git', 'a blank package.json version counts as none');
});

test('versions are normalised: full SHAs shortened, everything capped at 50', () => {
  assert.equal(normaliseRelease(SHA), '81536c2152e2');
  assert.equal(normaliseRelease('x'.repeat(80)).length, 50);
  assert.equal(normaliseRelease('  1.2.3 '), '1.2.3');
});
