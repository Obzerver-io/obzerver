// Stack frames mapped back to source by a bundler's source map (0.32.0: Next.js and other bundled apps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseStack } = require('../dist/errors.js');

test('stack frames mapped by a bundler point at the project\'s files; a framework\'s own sources stay outside the app', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-proj-'));
  fs.mkdirSync(path.join(dir, 'app', 'orders', '[id]'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'orders', '[id]', 'page.tsx'), '');
  fs.writeFileSync(path.join(dir, 'app', 'page.tsx'), '');
  const frames = parseStack([
    'Error: order exploded',
    '    at <anonymous> (../../../../app/orders/%5Bid%5D/page.tsx:2:146)',
    '    at Home (webpack://shop/./app/page.tsx:5:9)',
    '    at handleAction (../../src/server/app-render/action-handler.ts:1559:3)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
  ].join('\n'), dir);
  assert.deepEqual(frames.map((f: any) => [f.rel, f.line, f.inApp]), [
    [path.join('app', 'orders', '[id]', 'page.tsx'), 2, true],
    [path.join('app', 'page.tsx'), 5, true],
    ['../../src/server/app-render/action-handler.ts', 1559, false],
    ['node:internal/process/task_queues', 103, false],
  ]);
});


test('a frame still in a built file is mapped through the .map next to it (Next.js 15 turns Node\'s own mapping off)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-built-'));
  fs.mkdirSync(path.join(dir, 'app', 'orders'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'orders', 'page.tsx'), '');
  const built = path.join(dir, '.next', 'server', 'page.js');
  fs.mkdirSync(path.dirname(built), { recursive: true });
  fs.writeFileSync(built, 'x\n');
  // Line 1, column 0 of page.js is line 4, column 2 of the page.
  fs.writeFileSync(built + '.map', JSON.stringify({ version: 3, sources: ['webpack://app/./app/orders/page.tsx'], names: [], mappings: 'AAGE' }));
  const [f, other] = parseStack(`Error: x\n    at Order (${built}:1:1)\n    at y (${path.join(dir, 'nomap.js')}:7:3)`, dir);
  assert.equal(f.rel, path.join('app', 'orders', 'page.tsx'));
  assert.deepEqual([f.line, f.col, f.inApp], [4, 3, true]);
  assert.deepEqual([other.rel, other.line, other.col], ['nomap.js', 7, 3]);
});
