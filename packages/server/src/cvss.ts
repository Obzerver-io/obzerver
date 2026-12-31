// The base score of a CVSS 3.x vector, as its specification defines it (https://www.first.org/cvss/v3.1/specification-document),
// and what a CVSS 4.0 vector says about exploits. Advisories carry the vectors, not the score.
const W: Record<string, Record<string, number>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }, AC: { L: 0.77, H: 0.44 }, UI: { N: 0.85, R: 0.62 }, C: { H: 0.56, L: 0.22, N: 0 }, I: { H: 0.56, L: 0.22, N: 0 }, A: { H: 0.56, L: 0.22, N: 0 },
};
const metrics = (vector: string): Record<string, string> => Object.fromEntries(vector.split('/').slice(1).map((x) => x.split(':') as [string, string]));

export function cvss3(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const m = metrics(vector), changed = m.S === 'C';
  const pr = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR ?? ''];
  const v = Object.fromEntries(Object.keys(W).map((k) => [k, W[k][m[k]]]));
  if (pr === undefined || (m.S !== 'U' && !changed) || Object.values(v).some((x) => x === undefined)) return null;
  const iss = 1 - (1 - v.C) * (1 - v.I) * (1 - v.A);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const raw = Math.min(10, (changed ? 1.08 : 1) * (impact + 8.22 * v.AV * v.AC * pr * v.UI));
  // Rounded up to one decimal, on integers, so 4.02 isn't 4.1 for a floating point reason.
  const n = Math.round(raw * 100000);
  return n % 10000 === 0 ? n / 100000 : (Math.floor(n / 10000) + 1) / 10;
}

/** CVSS 4.0's exploit maturity: attacks reported, or a proof of concept published. */
export function exploitOf(vector: string): 'attacked' | 'poc' | null {
  if (!vector.startsWith('CVSS:4.0/')) return null;
  const e = metrics(vector).E;
  return e === 'A' ? 'attacked' : e === 'P' ? 'poc' : null;
}
