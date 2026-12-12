// The demo build: the dashboard, plus the server compiled for the browser with small stand-ins for the
// Node modules it uses. BASE sets the path it is served from (e.g. /obzerver/ on GitHub Pages).
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import fs from 'node:fs';

const here = import.meta.dirname;
const shim = (f: string) => path.resolve(here, 'src/shims', f);
/** The Plus demo (0.28.1): built with the private Plus package's source (OBZERVER_PLUS_DIR), everything shown with Plus tags. */
// A relative OBZERVER_PLUS_DIR is from the repo's root (npm runs this from packages/demo).
const plusDir = process.env.OBZERVER_PLUS_DIR ? path.resolve(here, '../..', process.env.OBZERVER_PLUS_DIR) : null;
const plusAliases = plusDir ? [
  { find: /^obzerver-demo-plus$/, replacement: path.join(plusDir, 'src/index.ts') },
  { find: /^@obzerver\/server\/internal\/(.*)\.js$/, replacement: path.resolve(here, '../server/src/$1.ts') },
  { find: /^@obzerver\/server$/, replacement: path.resolve(here, '../server/src/server.ts') },
] : [{ find: /^obzerver-demo-plus$/, replacement: shim('noplus.ts') }];
const version = (JSON.parse(fs.readFileSync(path.resolve(here, '../server/package.json'), 'utf8')) as { version: string }).version;

/** Node timers have .unref(); browser timers are numbers. */
const noUnref = (): Plugin => ({
  name: 'obzerver-demo-no-unref',
  transform(code, id) {
    if (!id.includes('/packages/server/src/') && !(plusDir && id.startsWith(plusDir))) return null;
    return code.replace(/([\w$.]+)\.unref\(\);/g, '/* $1.unref() */');
  },
});

/** GitHub Pages serves 404.html for unknown paths: make it the app, so deep links work. */
const spaFallback = (): Plugin => ({
  name: 'obzerver-demo-spa-fallback',
  apply: 'build',
  closeBundle() {
    const out = path.resolve(here, 'dist');
    fs.copyFileSync(path.join(out, 'index.html'), path.join(out, '404.html'));
  },
});

export default defineConfig({
  base: process.env.BASE || '/',
  plugins: [react(), tailwindcss(), noUnref(), spaFallback()],
  define: { __OBZERVER_VERSION__: JSON.stringify(version), __OBZERVER_PLUS_DEMO__: JSON.stringify(!!plusDir) },
  resolve: {
    alias: [
      { find: /^node:sqlite$/, replacement: shim('sqlite.ts') },
      { find: /^node:crypto$/, replacement: shim('crypto.ts') },
      { find: /^node:async_hooks$/, replacement: shim('async_hooks.ts') },
      { find: /^node:fs$/, replacement: shim('fs.ts') },
      { find: /^node:path$/, replacement: shim('path.ts') },
      { find: /^node:url$/, replacement: shim('url.ts') },
      { find: /^node:zlib$/, replacement: shim('zlib.ts') },
      { find: /^node:worker_threads$/, replacement: shim('worker_threads.ts') },
      { find: /^node:perf_hooks$/, replacement: shim('perf_hooks.ts') },
      { find: /^\.\/reader\.js$/, replacement: shim('reader.ts') },
      { find: /^fastify$/, replacement: shim('fastify.ts') },
      { find: /^@fastify\/static$/, replacement: shim('fastify-static.ts') },
      { find: /^nodemailer$/, replacement: shim('nodemailer.ts') },
      { find: /^tedious$/, replacement: shim('tedious.ts') },
      ...plusAliases,
      { find: /^@obzerver\/node\/(.*)$/, replacement: path.resolve(here, '../sdk/src/$1.ts') },
    ],
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 4000, target: 'es2022' },
});
