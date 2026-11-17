/**
 * Minimal glob → RegExp for file paths with forward slashes.
 * Supports `**` (any depth, including none), `*` (within a segment), `?` and `{a,b}`.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        if (glob.charAt(i + 2) === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; depth++; }
    else if (c === '}' && depth > 0) { re += ')'; depth--; }
    else if (c === ',' && depth > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** A matcher over paths relative to `root`. Files inside node_modules never match. */
export function fileMatcher(globs: readonly string[], root: string, relative: (from: string, to: string) => string): (file: string) => boolean {
  const res = globs.map(globToRegExp);
  return (file: string) => {
    const norm = file.replace(/\\/g, '/');
    if (norm.includes('/node_modules/')) return false;
    const rel = relative(root, file).replace(/\\/g, '/');
    return res.some((r) => r.test(rel));
  };
}
