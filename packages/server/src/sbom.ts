// 0.33.4: reading an SBOM (a list of what is inside an app or its image) down to the packages OSV.dev knows, for the
// languages Obzerver covers. CycloneDX and SPDX, as JSON, which is what Syft, Trivy, docker buildx and the CycloneDX
// plugins write. What counts is each entry's purl (pkg:pypi/requests@2.31.0): names alone don't say which registry.
import { ecosystem, keyOf, type PackageKind } from './ecosystems.js';

type Json = Record<string, any>;
/** [key, version, the key of the package that brings it in; '' = the app itself; null = the file doesn't say]. */
export type SbomItem = [string, string, string | null];
export interface Sbom { format: string; items: SbomItem[]; /** The file says what the app asks for itself; without that, a package another one needs may be the app's own choice too. */ direct: boolean; /** Packages by language, and what was left out. */ found: Partial<Record<PackageKind, number>>; skipped: { system: number; private: number; other: number; noVersion: number } }

export class SbomError extends Error { statusCode = 400; }
const PACKAGES_MAX = 20000;
const TYPES: Record<string, PackageKind> = { npm: 'npm', pypi: 'pypi', maven: 'maven', nuget: 'nuget', golang: 'go' };
const SYSTEM = new Set(['deb', 'apk', 'rpm', 'alpm', 'oci', 'docker', 'qpkg', 'portage', 'nix', 'bitnami', 'generic', 'github', 'githubactions']);
const decode = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/** pkg:type/namespace/name@version?qualifiers#subpath */
export function parsePurl(purl: unknown): { type: string; name: string; version: string; private: boolean } | null {
  if (typeof purl !== 'string' || !purl.startsWith('pkg:') || purl.length > 2000) return null;
  const [main, query = ''] = purl.slice(4).replace(/^\/+/, '').split('#')[0].split('?');
  const slash = main.indexOf('/');
  if (slash < 1) return null;
  const type = main.slice(0, slash).toLowerCase(), rest = main.slice(slash + 1), at = rest.lastIndexOf('@');
  // A scope may be written with a bare @: pkg:npm/@babel/core.
  const named = at > 0 && !rest.slice(at).includes('/') ? [rest.slice(0, at), rest.slice(at + 1)] : [rest, ''];
  const path = named[0].split('/').filter(Boolean).map(decode);
  if (!path.length) return null;
  const name = type === 'maven' ? `${path.slice(0, -1).join('.')}:${path.at(-1)}` : path.join('/');
  // From a registry of one's own, or a repository: nothing OSV.dev would know, and not its business.
  const from = [...new URLSearchParams(query)].filter(([k]) => k === 'repository_url' || k === 'vcs_url').map(([, v]) => v);
  return { type, name, version: decode(named[1]), private: from.some((u) => !/^(?:https?:\/\/)?(?:repo\.maven\.apache\.org|repo1\.maven\.org|central\.sonatype\.com|registry\.npmjs\.org|pypi\.org|files\.pythonhosted\.org|(?:api|www)\.nuget\.org|proxy\.golang\.org)(?:[/:]|$)/.test(u)) };
}

/** One entry: where it is in the file's own graph, and what it is. */
interface Entry { ref: string; purl: string | null }
function cyclonedx(o: Json): { entries: Entry[]; edges: Array<[string, string]>; root: string | null } {
  const entries: Entry[] = [];
  const walk = (list: unknown, depth = 0) => {
    for (const c of Array.isArray(list) ? list as Json[] : []) {
      if (!c || typeof c !== 'object' || entries.length > PACKAGES_MAX * 5) continue;
      entries.push({ ref: String(c['bom-ref'] ?? c.purl ?? ''), purl: typeof c.purl === 'string' ? c.purl : null });
      if (c.components && depth < 10) walk(c.components, depth + 1);
    }
  };
  walk(o.components);
  const edges = (Array.isArray(o.dependencies) ? o.dependencies as Json[] : []).flatMap((d) => (Array.isArray(d?.dependsOn) ? d.dependsOn as unknown[] : []).map((to): [string, string] => [String(d.ref), String(to)]));
  return { entries, edges, root: o.metadata?.component?.['bom-ref'] != null ? String(o.metadata.component['bom-ref']) : null };
}
function spdx(o: Json): ReturnType<typeof cyclonedx> {
  const entries = (o.packages as Json[]).filter((p) => p && typeof p === 'object').map((p): Entry => ({
    ref: String(p.SPDXID ?? ''), purl: (Array.isArray(p.externalRefs) ? p.externalRefs as Json[] : []).find((r) => r?.referenceType === 'purl' && typeof r.referenceLocator === 'string')?.referenceLocator ?? null,
  }));
  const rel = Array.isArray(o.relationships) ? o.relationships as Json[] : [];
  const edges = rel.flatMap((r): Array<[string, string]> => (r?.relationshipType === 'DEPENDS_ON' ? [[String(r.spdxElementId), String(r.relatedSpdxElement)]] : r?.relationshipType === 'DEPENDENCY_OF' ? [[String(r.relatedSpdxElement), String(r.spdxElementId)]] : []));
  const top = rel.find((r) => r?.relationshipType === 'DESCRIBES')?.relatedSpdxElement ?? (Array.isArray(o.documentDescribes) ? o.documentDescribes[0] : null);
  return { entries, edges, root: top != null ? String(top) : null };
}

export function readSbom(input: unknown): Sbom {
  let o = input as Json;
  if (typeof o === 'string') {
    if (/^\s*</.test(o)) throw new SbomError('This SBOM is XML. Send it as JSON: -o cyclonedx-json in Syft, --format cyclonedx in Trivy');
    try { o = JSON.parse((o as string).replace(/^\uFEFF/, '')) as Json; } catch { throw new SbomError('The body isn\'t JSON. Send the SBOM file itself: --data-binary @sbom.json'); }
  }
  // docker buildx wraps the SPDX document in an attestation, or in { SPDX: … }.
  for (let i = 0; i < 3 && o && typeof o === 'object'; i++) o = o.predicate && typeof o.predicate === 'object' ? o.predicate : o.SPDX && typeof o.SPDX === 'object' ? o.SPDX : o;
  const isCdx = o?.bomFormat === 'CycloneDX', isSpdx = typeof o?.spdxVersion === 'string' && Array.isArray(o.packages);
  if (!isCdx && !isSpdx) throw new SbomError(Array.isArray(o?.artifacts) ? 'This is Syft\'s own format. Write it with -o cyclonedx-json' : 'This is neither a CycloneDX nor an SPDX 2 document (JSON)');
  const { entries, edges, root } = isCdx ? cyclonedx(o) : spdx(o);

  const found: Sbom['found'] = {}, skipped = { system: 0, private: 0, other: 0, noVersion: 0 };
  const byRef = new Map<string, string>(), items = new Map<string, SbomItem>();
  for (const e of entries) {
    const p = parsePurl(e.purl);
    if (!p) continue;
    const kind = TYPES[p.type];
    if (!kind) { skipped[SYSTEM.has(p.type) ? 'system' : 'other']++; continue; }
    if (p.private) { skipped.private++; continue; }
    const name = p.name.slice(0, 300), version = (kind === 'go' ? p.version.replace(/^v/, '') : p.version).slice(0, 100);
    if (!/^[@\w][\w.~+:/@-]*$/.test(name) || !/^[\w.+!~-]+$/.test(version) || !ecosystem(kind).valid(version)) { skipped.noVersion++; continue; }
    const key = keyOf(kind, name), id = `${key}@${version}`;
    byRef.set(e.ref, key);
    if (items.has(id)) continue;
    if (items.size >= PACKAGES_MAX) throw new SbomError(`More than ${PACKAGES_MAX.toLocaleString('en-US')} packages: that is not one app`);
    items.set(id, [key, version, null]);
    found[kind] = (found[kind] ?? 0) + 1;
  }
  // Who brings each one in, where the file says: the app itself first.
  const via = new Map<string, string>();
  for (const [from, to] of edges) {
    const key = byRef.get(to), by = from === root ? '' : byRef.get(from);
    if (!key || by === undefined || by === key) continue;
    if (by === '' || !via.has(key)) via.set(key, by);
  }
  for (const it of items.values()) it[2] = via.get(it[0]) ?? null;
  return { format: isCdx ? `CycloneDX ${o.specVersion ?? ''}`.trim() : String(o.spdxVersion), items: [...items.values()], direct: [...via.values()].includes(''), found, skipped };
}
