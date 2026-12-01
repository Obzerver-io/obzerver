import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Fill OBZERVER_* settings from a .env file in `dir`, for any the environment doesn't set. Only OBZERVER_* lines are
 * read: the app's own variables stay the app's business. Returns the names it set.
 */
export function loadObzerverEnv(dir = process.cwd(), env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, '.env'), 'utf8'); } catch { return []; }
  const set: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?(OBZERVER_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || env[m[1]] !== undefined) continue;
    let v = m[2];
    const q = /^(['"])(.*)\1$/.exec(v);
    if (q) v = q[2]; else v = v.replace(/\s+#.*$/, '');
    env[m[1]] = v;
    set.push(m[1]);
  }
  return set;
}
