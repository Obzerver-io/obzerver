// No disk in the browser: the database is in memory, and the only file read is the package version.
declare const __OBZERVER_VERSION__: string;
export function readFileSync(file: string): string {
  if (String(file).endsWith('package.json')) return JSON.stringify({ version: __OBZERVER_VERSION__ });
  throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
}
export const existsSync = (): boolean => false;
export const mkdirSync = (): void => {};
export const rmSync = (): void => {};
export const readdirSync = (): string[] => [];
export const writeFileSync = (): void => {};
export default { readFileSync, existsSync, mkdirSync, rmSync, readdirSync, writeFileSync };
