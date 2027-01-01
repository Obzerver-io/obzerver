// 0.33.4: the languages packages come from: what OSV.dev calls each, how names are written, and how versions are ordered.
// Inside Obzerver a package is known by its key: the bare name for npm (as before 0.33.4), "pypi:requests" for the rest.
import { compareVersions, parseVersion } from './semver.js';

export type PackageKind = 'npm' | 'pypi' | 'maven' | 'nuget' | 'go';
interface Ecosystem {
  /** OSV.dev's name for it, and ours. */
  osv: string; label: string;
  /** Names that mean the same package, written the same. */
  norm?: (name: string) => string;
  valid: (version: string) => boolean;
  compare: (a: string, b: string) => number;
}

// ---------------------------------------------------------------- Python (PEP 440)

const PEP = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/;
/** A version as a list that compares in order: epoch, release, pre, post, dev, local. */
function pep(s: string): { epoch: number; release: number[]; pre: [number, number]; post: number; dev: number; local: string[] } | null {
  const m = PEP.exec(s.trim().toLowerCase());
  if (!m) return null;
  const release = m[2].split('.').map(Number);
  while (release.length > 1 && release.at(-1) === 0) release.pop();
  const post = m[5] !== undefined ? Number(m[5]) : m[6] ? Number(m[7] || 0) : -1, dev = m[8] ? Number(m[9] || 0) : Infinity;
  const letter = m[3] ? (m[3].startsWith('a') ? 1 : m[3].startsWith('b') ? 2 : 3) : null;
  // 1.0.dev1 comes before 1.0a1; 1.0 and 1.0.post1 after every pre-release.
  return { epoch: Number(m[1] ?? 0), release, pre: letter ? [letter, Number(m[4] || 0)] : post < 0 && dev !== Infinity ? [0, 0] : [9, 0], post, dev, local: m[10] ? m[10].split(/[-_.]/) : [] };
}
function comparePep(a: string, b: string): number {
  const x = pep(a), y = pep(b);
  if (!x || !y) return x ? 1 : y ? -1 : a < b ? -1 : a > b ? 1 : 0;
  if (x.epoch !== y.epoch) return x.epoch - y.epoch;
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) { const d = (x.release[i] ?? 0) - (y.release[i] ?? 0); if (d) return d; }
  const d = x.pre[0] - y.pre[0] || x.pre[1] - y.pre[1] || x.post - y.post || (x.dev === y.dev ? 0 : x.dev - y.dev);
  if (d) return d;
  for (let i = 0; i < Math.max(x.local.length, y.local.length); i++) {
    const p = x.local[i], q = y.local[i];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    return pn && qn ? Number(p) - Number(q) || 0 : pn ? 1 : qn ? -1 : p < q ? -1 : 1;
  }
  return 0;
}

// ---------------------------------------------------------------- .NET: semantic, with an optional fourth number

const NUGET = /^v?(\d+(?:\.\d+){0,3})(-[0-9a-z.-]+)?(?:\+.*)?$/i;
function compareNuget(a: string, b: string): number {
  const x = NUGET.exec(a), y = NUGET.exec(b);
  if (!x || !y) return x ? 1 : y ? -1 : a < b ? -1 : a > b ? 1 : 0;
  const p = x[1].split('.').map(Number), q = y[1].split('.').map(Number);
  for (let i = 0; i < 4; i++) { const d = (p[i] ?? 0) - (q[i] ?? 0); if (d) return d; }
  return compareVersions(`0.0.0${(x[2] ?? '').toLowerCase()}`, `0.0.0${(y[2] ?? '').toLowerCase()}`);
}

// ---------------------------------------------------------------- Java: Maven's own order (ComparableVersion)

type Item = number | string | Item[];
const QUALIFIERS = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
function mavenItems(s: string): Item[] {
  const root: Item[] = [];
  let list = root;
  const trim = (l: Item[]) => { for (let i = l.length - 1; i >= 0; i--) { const x = l[i]; if (x === 0 || x === '' || (Array.isArray(x) && !x.length)) l.splice(i, 1); else if (!Array.isArray(x)) break; } };
  const stack = [root];
  const nest = () => { const n: Item[] = []; list.push(n); list = n; stack.push(n); };
  const tokens = s.toLowerCase().match(/\d+|[a-z_+]+|[.-]/g) ?? [];
  tokens.forEach((t, i) => {
    const before = tokens[i - 1], after = tokens[i + 1];
    if (t === '-') { nest(); return; }
    if (t === '.') return;
    if (/^\d/.test(t)) { if (before && /^[a-z_+]/.test(before)) nest(); list.push(Number(t)); return; }
    if (before && /^\d/.test(before)) nest();
    const short = after && /^\d/.test(after) ? ({ a: 'alpha', b: 'beta', m: 'milestone' } as Record<string, string>)[t] : undefined;
    list.push(short ?? (t === 'cr' ? 'rc' : t === 'ga' || t === 'final' || t === 'release' ? '' : t));
  });
  for (const l of stack.reverse()) trim(l);
  return root;
}
const rankOf = (q: string): [number, string] => { const i = QUALIFIERS.indexOf(q); return i >= 0 ? [i, ''] : [QUALIFIERS.length, q]; };
function compareItem(a: Item | undefined, b: Item | undefined): number {
  if (a === undefined) return b === undefined ? 0 : -compareItem(b, undefined);
  if (b === undefined) {
    if (typeof a === 'number') return a;
    if (typeof a === 'string') return rankOf(a)[0] - rankOf('')[0];
    for (const x of a) { const d = compareItem(x, undefined); if (d) return d; }
    return 0;
  }
  if (typeof a === 'number') return typeof b === 'number' ? a - b : 1;
  if (typeof b === 'number') return -1;
  if (typeof a === 'string') { if (Array.isArray(b)) return -1; const p = rankOf(a), q = rankOf(b); return p[0] - q[0] || (p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0); }
  if (typeof b === 'string') return 1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = compareItem(a[i], b[i]); if (d) return d; }
  return 0;
}

// ----------------------------------------------------------------

const ECOSYSTEMS: Record<PackageKind, Ecosystem> = {
  npm: { osv: 'npm', label: 'JavaScript', valid: (v) => !!parseVersion(v), compare: compareVersions },
  pypi: { osv: 'PyPI', label: 'Python', norm: (n) => n.toLowerCase().replace(/[-_.]+/g, '-'), valid: (v) => !!pep(v), compare: comparePep },
  maven: { osv: 'Maven', label: 'Java', valid: (v) => /\d/.test(v), compare: (a, b) => compareItem(mavenItems(a), mavenItems(b)) },
  nuget: { osv: 'NuGet', label: '.NET', valid: (v) => NUGET.test(v), compare: compareNuget },
  go: { osv: 'Go', label: 'Go', valid: (v) => !!parseVersion(v), compare: compareVersions },
};
const BY_OSV = new Map(Object.entries(ECOSYSTEMS).map(([k, e]) => [e.osv, k as PackageKind]));
export const kindOfOsv = (ecosystem: unknown): PackageKind | undefined => BY_OSV.get(String(ecosystem));
export const ecosystem = (kind: PackageKind): Ecosystem => ECOSYSTEMS[kind];

export const keyOf = (kind: PackageKind, name: string): string => (kind === 'npm' ? name : `${kind}:${ECOSYSTEMS[kind].norm?.(name) ?? name}`);
/** npm names have no colon, so a key says by itself what it is. */
export function partsOf(key: string): { kind: PackageKind; name: string } {
  const at = key.indexOf(':'), kind = key.slice(0, at);
  return at > 0 && kind in ECOSYSTEMS ? { kind: kind as PackageKind, name: key.slice(at + 1) } : { kind: 'npm', name: key };
}
/** NuGet names don't tell case apart; the one written in the SBOM is kept for showing and asking. */
export const sameKey = (a: string, b: string): boolean => a === b || (a.startsWith('nuget:') && a.toLowerCase() === b.toLowerCase());
export const compareFor = (key: string): ((a: string, b: string) => number) => ECOSYSTEMS[partsOf(key).kind].compare;
export const validFor = (key: string): ((v: string) => boolean) => ECOSYSTEMS[partsOf(key).kind].valid;
/** The first number: a change there may break code. */
export const majorFor = (v: string): number => Number(/^v?(?:\d+!)?(\d+)/.exec(v.trim())?.[1] ?? 0);
