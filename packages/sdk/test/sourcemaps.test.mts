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

