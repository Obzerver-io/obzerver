import * as fs from 'node:fs';
import * as path from 'node:path';

/** Where the release identifier came from (shown with `debug: true`). */
export type ReleaseSource = 'option' | 'disabled' | 'env' | 'ci' | 'git' | 'container' | 'package.json' | 'none';

export interface Release {
  version: string | null;
  source: ReleaseSource;
  /** The env var or file it was read from, when there is one. */
  from?: string;
  /** `serviceVersion` was passed but empty (undefined, null or blank): worth a warning at startup. */
  emptyOption?: boolean;
}

/** Commit SHAs exposed by CI systems and hosting platforms, most specific first. */
export const CI_COMMIT_VARS = [
  'GIT_COMMIT_SHA', 'GIT_SHA', 'GIT_COMMIT',
  'GITHUB_SHA', // GitHub Actions
  'CI_COMMIT_SHA', // GitLab CI
  'VERCEL_GIT_COMMIT_SHA',
  'RENDER_GIT_COMMIT',
  'RAILWAY_GIT_COMMIT_SHA',
  'CF_PAGES_COMMIT_SHA',
  'COMMIT_REF', // Netlify
  'SOURCE_VERSION', 'HEROKU_SLUG_COMMIT', // Heroku
  'KOYEB_GIT_SHA',
  'BITBUCKET_COMMIT',
  'CIRCLE_SHA1',
  'BUILDKITE_COMMIT',
  'DRONE_COMMIT_SHA',
  'CODEBUILD_RESOLVED_SOURCE_VERSION', // AWS CodeBuild
] as const;

/** Revision names set by container platforms. */
export const CONTAINER_REVISION_VARS = [
  'K_REVISION', // Cloud Run, Knative
  'CONTAINER_APP_REVISION', // Azure Container Apps
] as const;

export const MAX_RELEASE_LENGTH = 50;

const FULL_SHA = /^[0-9a-f]{40}$/i;

/** Full commit SHAs are shortened to 12 characters; every value is capped at 50. */
export function normaliseRelease(value: string): string {
  const v = value.trim();
  return (FULL_SHA.test(v) ? v.slice(0, 12) : v).slice(0, MAX_RELEASE_LENGTH);
}

function readFile(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** The git directory for `cwd` or its nearest ancestor: a `.git` folder, or a `.git` file (worktrees, submodules). */
export function findGitDir(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFile(dotGit) || '');
        if (m) return path.resolve(dir, m[1].trim());
      }
    } catch { /* keep walking up */ }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The checked-out commit, read straight from `.git` (no git binary needed). */
export function readGitCommit(cwd: string): { sha: string; gitDir: string } | null {
  const gitDir = findGitDir(cwd);
  if (!gitDir) return null;
  const head = readFile(path.join(gitDir, 'HEAD'))?.trim();
  if (!head) return null;
  if (/^[0-9a-f]{40}$/i.test(head)) return { sha: head, gitDir }; // detached HEAD
  const ref = /^ref:\s*(.+)$/.exec(head)?.[1].trim();
  if (!ref) return null;
  // A worktree keeps shared refs in its common dir.
  const common = readFile(path.join(gitDir, 'commondir'))?.trim();
  const dirs = [gitDir, ...(common ? [path.resolve(gitDir, common)] : [])];
  for (const d of dirs) {
    const loose = readFile(path.join(d, ref))?.trim();
    if (loose && /^[0-9a-f]{40}$/i.test(loose)) return { sha: loose, gitDir };
  }
  for (const d of dirs) {
    const packed = readFile(path.join(d, 'packed-refs'));
    if (!packed) continue;
    for (const line of packed.split('\n')) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && /^[0-9a-f]{40}$/i.test(sha)) return { sha, gitDir };
    }
  }
  return null;
}

/**
 * Release identifier, from the first of:
 * 1. `serviceVersion` passed to init (`false` reports none)
 * 2. `OBZERVER_VERSION`
 * 3. `version` in package.json
 * 4. a commit exposed by CI or the hosting platform (`GITHUB_SHA`, `VERCEL_GIT_COMMIT_SHA`, …)
 * 5. the commit checked out in `.git`
 * 6. a container platform revision (`K_REVISION`, …)
 * 0.32.14: package.json before commits, so a release is named by its version (`1.2.5`), not a commit, whenever there
 * is one. A commit names it only in an app without a package.json version.
 */
export function inferRelease(option: string | false | null | undefined, env: NodeJS.ProcessEnv, cwd: string, pkgVersion: string | undefined): Release {
  if (option === false) return { version: null, source: 'disabled' };
  if (typeof option === 'string' && option.trim()) return { version: normaliseRelease(option), source: 'option' };
  const fromEnv = (names: readonly string[]) => {
    for (const n of names) { const v = env[n]?.trim(); if (v) return { v, n }; }
    return null;
  };
  const own = fromEnv(['OBZERVER_VERSION']);
  if (own) return { version: normaliseRelease(own.v), source: 'env', from: own.n };
  if (pkgVersion?.trim()) return { version: normaliseRelease(pkgVersion), source: 'package.json' };
  const ci = fromEnv(CI_COMMIT_VARS);
  if (ci) return { version: normaliseRelease(ci.v), source: 'ci', from: ci.n };
  const git = readGitCommit(cwd);
  if (git) return { version: normaliseRelease(git.sha), source: 'git', from: git.gitDir };
  const rev = fromEnv(CONTAINER_REVISION_VARS);
  if (rev) return { version: normaliseRelease(rev.v), source: 'container', from: rev.n };
  return { version: null, source: 'none' };
}
