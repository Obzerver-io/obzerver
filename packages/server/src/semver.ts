// Just enough of semantic versioning for advisories: order (with pre-releases), OSV's introduced/fixed events, and the
// few range forms Node.js's own advisory list uses.
interface V { n: [number, number, number]; pre: string[] }
export function parseVersion(s: string): V | null {
  const m = /^\s*[v=]*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?\s*$/.exec(s);
  return m ? { n: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], pre: m[4] ? m[4].split('.') : [] } : null;
}
/** Below 0 when `a` comes before `b`. A text that is no version comes first. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (!x.pre.length || !y.pre.length) return x.pre.length ? -1 : y.pre.length ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    return pn ? -1 : qn ? 1 : p < q ? -1 : 1;
  }
  return 0;
}
export const majorOf = (v: string): number => parseVersion(v)?.n[0] ?? 0;

export interface RangeEvent { introduced?: string; fixed?: string; last_affected?: string }
/** Is this version inside the range, and if so which version fixes it (null: none yet, or the advisory doesn't say)? */
export function inRange(version: string, events: RangeEvent[], compare = compareVersions, valid: (v: string) => boolean = (v) => !!parseVersion(v)): { fixed: string | null } | null {
  if (!valid(version)) return null;
  const at = (e: RangeEvent) => e.introduced ?? e.fixed ?? e.last_affected ?? '0';
  const sorted = [...events].sort((a, b) => compare(at(a), at(b)) || (a.introduced ? -1 : 1));
  let inside = false;
  for (const e of sorted) {
    if (e.introduced !== undefined) { if (e.introduced === '0' || compare(version, e.introduced) >= 0) inside = true; else if (inside) return { fixed: null }; }
    else if (e.fixed !== undefined) { if (inside && compare(version, e.fixed) < 0) return { fixed: e.fixed }; inside = false; }
    else if (e.last_affected !== undefined) { if (inside && compare(version, e.last_affected) <= 0) return { fixed: null }; inside = false; }
  }
  return inside ? { fixed: null } : null;
}

/** `22.x || ^20.3.1 || >=18.1.0 <= 18.5.0`, as Node.js's advisories write them. */
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  return range.split('||').some((part) => {
    const terms = part.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    return terms.length > 0 && terms.every((t) => {
      const m = /^(>=|<=|>|<|=|\^|~)?v?(.+)$/.exec(t)!;
      const op = m[1] ?? '', nums = m[2].split('.'), wild = nums.findIndex((x) => /^[x*]$/i.test(x));
      const given = wild >= 0 ? nums.slice(0, wild) : nums.length < 3 && !op ? nums : null;
      if (given) return given.every((x, i) => Number(x) === v.n[i]);
      const c = compareVersions(version, m[2]), base = parseVersion(m[2]);
      if (!base) return false;
      if (op === '>=') return c >= 0;
      if (op === '<=') return c <= 0;
      if (op === '>') return c > 0;
      if (op === '<') return c < 0;
      if (op === '~') return c >= 0 && v.n[0] === base.n[0] && v.n[1] === base.n[1];
      if (op === '^') return c >= 0 && v.n[0] === base.n[0] && (base.n[0] > 0 || (v.n[1] === base.n[1] && (base.n[1] > 0 || v.n[2] === base.n[2])));
      return c === 0;
    });
  });
}
