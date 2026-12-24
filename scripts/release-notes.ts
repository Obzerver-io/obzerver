// The notes of one release, from CHANGELOG.md: everything under `## v<version>` up to the next release's heading.
// Used by the release workflow to create the GitHub release when a tag is pushed.
//
//   node scripts/release-notes.ts v0.32.7 [owner/repo]
//
// Relative links and pictures (docs/trpc.md, docs/brand/plus.svg) point at the tagged files, since a release page has
// no repository around it to resolve them against (pictures from PICTURES_REF instead, when set: an old tag may not have
// them). Exits 1 when the changelog has no section for that version.
import { readFileSync } from 'node:fs';

const tag = process.argv[2];
const repo = process.argv[3] || process.env.GITHUB_REPOSITORY || 'Obzerver-io/obzerver';
if (!tag || !/^v\d+(\.\d+)*(-[\w.]+)?$/.test(tag)) {
  console.error('usage: node scripts/release-notes.ts v<version> [owner/repo]');
  process.exit(2);
}

const pics = process.env.PICTURES_REF || tag;
const lines = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split('\n');
const heading = (l: string) => /^## v\d/.test(l);
const start = lines.findIndex((l) => l.trim() === `## ${tag}`);
if (start < 0) {
  console.error(`CHANGELOG.md has no "## ${tag}" section`);
  process.exit(1);
}
let end = lines.findIndex((l, i) => i > start && heading(l));
if (end < 0) end = lines.length;

const body = lines.slice(start + 1, end).join('\n').trim()
  // Pictures from the tagged files, links to them on GitHub.
  .replace(/(src=")(?!https?:|#)([^"]+)"/g, (_m, a: string, p: string) => `${a}https://raw.githubusercontent.com/${repo}/${pics}/${p.replace(/^\.\//, '')}"`)
  .replace(/(!?\[[^\]]*\]\()(?!https?:|#|mailto:)([^)\s]+)\)/g, (_m, a: string, p: string) => {
    const file = p.replace(/^\.\//, '');
    return a.startsWith('!') ? `${a}https://raw.githubusercontent.com/${repo}/${pics}/${file})` : `${a}https://github.com/${repo}/blob/${tag}/${file})`;
  });

process.stdout.write(`${body}\n`);
