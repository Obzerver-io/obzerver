// One-off: a GitHub release for every version tag before the first one the release workflow made (v0.32.7), with its
// notes from CHANGELOG.md. Run from an up-to-date clone with the GitHub CLI signed in (`gh auth status`):
//
//   node scripts/backfill-releases.ts            # what it would do, nothing changed
//   node scripts/backfill-releases.ts --run      # retag v1–v3 as v0.1.0–v0.3.0, then create the releases
//   node scripts/backfill-releases.ts --run --delete-old-tags   # and remove the v1, v2, v3 tags from GitHub
//
// The first three releases were tagged v1, v2, v3; they become v0.1.0, v0.2.0, v0.3.0 (the same commits). Releases are
// created oldest first, so GitHub lists the newest on top, and none takes the "Latest" badge (v0.32.7 keeps it).
// A tag with a release already gets its notes and title updated. Safe to run again.
import { execFileSync } from 'node:child_process';

const run = process.argv.includes('--run');
const deleteOld = process.argv.includes('--delete-old-tags');
const STOP = 'v0.32.7';
const RENAME: Array<[string, string]> = [['v1', 'v0.1.0'], ['v2', 'v0.2.0'], ['v3', 'v0.3.0']];

const sh = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => execFileSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryIt = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
// owner/repo from the clone's origin (github.com:Obzerver-io/obzerver.git, https://github.com/Obzerver-io/obzerver).
const repo = process.env.REPO || (/github\.com[:/]([^/]+\/[^/.]+?)(\.git)?$/.exec(sh('git', ['remote', 'get-url', 'origin']))?.[1] ?? 'Obzerver-io/obzerver');
const cmp = (a: string, b: string) => {
  const p = (t: string) => t.slice(1).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const x = p(a), y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    if (x[i] !== y[i]) return typeof x[i] === 'number' && typeof y[i] === 'number' ? (x[i] as number) - (y[i] as number) : String(x[i]) < String(y[i]) ? -1 : 1;
  }
  return 0;
};

console.log(`${repo}${run ? '' : ' (dry run: add --run to change anything)'}`);
sh('git', ['fetch', '--tags', '--force', 'origin']);

// 1. v1, v2, v3 → v0.1.0, v0.2.0, v0.3.0 on the same commits.
for (const [old, now] of RENAME) {
  const commit = tryIt(() => sh('git', ['rev-list', '-n', '1', old])) ?? tryIt(() => sh('git', ['rev-list', '-n', '1', now]));
  if (!commit) { console.log(`  ${old}: no such tag, skipped`); continue; }
  const has = tryIt(() => sh('git', ['rev-parse', '-q', '--verify', `refs/tags/${now}`]));
  console.log(`  ${old} → ${now} (${commit.slice(0, 7)})${has ? ', already there' : ''}`);
  if (!run) continue;
  if (!has) sh('git', ['tag', now, commit]);
  sh('git', ['push', 'origin', `refs/tags/${now}`]);
  if (deleteOld && tryIt(() => sh('git', ['rev-parse', '-q', '--verify', `refs/tags/${old}`]))) {
    const rel = tryIt(() => sh('gh', ['api', `repos/${repo}/releases/tags/${old}`, '--jq', '.id']));
    if (rel) sh('gh', ['api', '-X', 'DELETE', `repos/${repo}/releases/${rel}`]);
    sh('git', ['push', 'origin', `:refs/tags/${old}`]);
    sh('git', ['tag', '-d', old]);
    console.log(`    removed ${old}`);
  }
}

// 2. The releases, oldest first.
const renamed = new Set(RENAME.map(([o]) => o));
const tags = sh('git', ['tag', '--list', 'v*']).split('\n').filter((t) => /^v\d+\.\d+\.\d+(-[\w.]+)?$/.test(t) && !renamed.has(t) && cmp(t, STOP) < 0).sort(cmp);
if (!run) for (const [, now] of RENAME) if (!tags.includes(now)) tags.unshift(now);
tags.sort(cmp);
// Existing releases by tag, drafts included (the tag lookup doesn't return a draft).
const existing = new Map<string, string>();
for (const line of (tryIt(() => sh('gh', ['api', '--paginate', `repos/${repo}/releases?per_page=100`, '--jq', '.[] | "\\(.tag_name) \\(.id)"'])) ?? '').split('\n')) {
  const [t, i] = line.split(' ');
  if (t && i) existing.set(t, i);
}
let made = 0, updated = 0, failed = 0;
for (const tag of tags) {
  // Notes from CHANGELOG.md (pictures from main: old tags don't have docs/brand/plus.svg); else the tag's commit.
  let notes = tryIt(() => sh('node', ['scripts/release-notes.ts', tag, repo], { PICTURES_REF: 'main' }));
  if (!notes) notes = (tryIt(() => sh('git', ['log', '-1', '--format=%s', tag])) ?? tag).replace(new RegExp(`^${tag.replace(/\./g, '\\.')}:\\s*`), '');
  const lead = notes.split('\n')[0].replace(/\.$/, '');
  const title = lead && !/^[#*-]/.test(lead) && lead.length <= 80 ? `${tag} — ${lead}` : tag;
  const pre = tag.includes('-');
  const id = existing.get(tag) ?? null;
  console.log(`  ${id ? 'update' : 'create'} ${title}`);
  if (!run) continue;
  const fields = ['-f', `name=${title}`, '-f', `body=${notes}`, '-F', `prerelease=${pre}`, '-F', 'draft=false', '-f', 'make_latest=false'];
  const ok = tryIt(() => (id
    ? sh('gh', ['api', '-X', 'PATCH', `repos/${repo}/releases/${id}`, ...fields])
    : sh('gh', ['api', '-X', 'POST', `repos/${repo}/releases`, '-f', `tag_name=${tag}`, ...fields])));
  if (ok === null) { failed++; console.log('    FAILED'); } else if (id) updated++; else made++;
}
console.log(run ? `created ${made}, updated ${updated}, failed ${failed}` : `${tags.length} releases to create or update`);
