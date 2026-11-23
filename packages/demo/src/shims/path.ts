const norm = (p: string) => p.replace(/\/+/g, '/');
export const sep = '/';
export const join = (...p: string[]) => norm(p.filter(Boolean).join('/'));
export const resolve = (...p: string[]) => { const s = join(...p); return s.startsWith('/') ? s : `/${s}`; };
export const dirname = (p: string) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
export const basename = (p: string, ext = '') => { const b = p.slice(p.lastIndexOf('/') + 1); return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b; };
export const extname = (p: string) => { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; };
export default { sep, join, resolve, dirname, basename, extname };
