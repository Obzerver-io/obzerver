// autoInstrument: classes exported from *.service / *.repository files become spans with no code,
// through ESM import (TypeScript included) and require(). Each case runs a real app in a child process.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sdkDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);
const esmHooks = major > 22 || (major === 22 && minor >= 15);
let app = '';

function write(file: string, content: string): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }

before(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-auto-'));
  fs.mkdirSync(path.join(app, 'node_modules/@obzerver'), { recursive: true });
  fs.symlinkSync(sdkDir, path.join(app, 'node_modules/@obzerver/node'), 'dir');
  write(path.join(app, 'package.json'), JSON.stringify({ name: 'auto-app', version: '1.0.0', type: 'module' }));
  write(path.join(app, 'src/orders/orders.service.ts'), [
    'export class OrdersService { async list(): Promise<number[]> { return [1, 2]; } }',
    'export abstract class BaseRepo { find(id: string) { return id; } }',
    'export default class DefaultSvc { run() { return 1; } }',
    'class Internal { go() { return 1; } }',
    'export const notAClass = () => 1;',
    'export class AppError extends Error { code() { return 1; } }',
  ].join('\n'));
  write(path.join(app, 'src/users.repository.cjs'), 'class UsersRepository { byId(id) { return { id }; } }\nmodule.exports = { UsersRepository };\n');
  write(path.join(app, 'src/helpers.ts'), 'export class Helper { help() { return 1; } }\n');
  write(path.join(app, 'node_modules/lib/package.json'), JSON.stringify({ name: 'lib', type: 'module', main: 'lib.service.js' }));
  write(path.join(app, 'node_modules/lib/lib.service.js'), 'export class Lib { go() {} }\n');
  write(path.join(app, 'src/main.ts'), `
import { createRequire } from 'node:module';
import { OrdersService, BaseRepo, AppError } from './orders/orders.service.ts';
import DefaultSvc from './orders/orders.service.ts';
import { Helper } from './helpers.ts';
import { Lib } from 'lib';
const require = createRequire(import.meta.url);
const { UsersRepository } = require('./users.repository.cjs');
const w = (C: any, m: string): boolean => !!C.prototype[m].__obzerver;
const obz = (await import('@obzerver/node')).default;
await obz.span('root', async () => { await new OrdersService().list(); });
console.log(JSON.stringify({
  OrdersService: w(OrdersService, 'list'), BaseRepo: w(BaseRepo, 'find'), DefaultSvc: w(DefaultSvc, 'run'), AppError: w(AppError, 'code'),
  UsersRepository: w(UsersRepository, 'byId'), Helper: w(Helper, 'help'), Lib: w(Lib, 'go'),
  errorToString: !!(Error.prototype.toString as any).__obzerver,
  result: await new OrdersService().list(),
}));
`);
});

function run(env: Record<string, string> = {}): Record<string, unknown> {
  const out = execFileSync(process.execPath, ['--import', '@obzerver/node/register', 'src/main.ts'], {
    cwd: app, encoding: 'utf8',
    env: { ...process.env, OBZERVER_KEY: 'k', OBZERVER_ENDPOINT: 'http://127.0.0.1:9', OBZERVER_DEBUG: '', OBZERVER_AUTO_INSTRUMENT: '', ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return JSON.parse(out.trim().split('\n').filter((l) => l.startsWith('{')).at(-1)!) as Record<string, unknown>;
}

test('default globs: *.service and *.repository classes, ESM (TypeScript) and CommonJS', { skip: !esmHooks && 'ESM auto-instrument needs Node.js 22.15+' }, () => {
  const r = run();
  assert.equal(r.OrdersService, true, 'exported class from orders.service.ts');
  assert.equal(r.BaseRepo, true, 'exported abstract class');
  assert.equal(r.DefaultSvc, true, 'default-exported class');
  assert.equal(r.AppError, true, 'methods of an Error subclass');
  assert.equal(r.errorToString, false, 'built-in Error.prototype is never wrapped');
  assert.equal(r.UsersRepository, true, 'CommonJS users.repository.cjs via require()');
  assert.equal(r.Helper, false, 'helpers.ts does not match');
  assert.equal(r.Lib, false, 'node_modules never matches');
  assert.deepEqual(r.result, [1, 2], 'methods still return their values');
});

test('custom globs and opt-out through OBZERVER_AUTO_INSTRUMENT', { skip: !esmHooks && 'ESM auto-instrument needs Node.js 22.15+' }, () => {
  const custom = run({ OBZERVER_AUTO_INSTRUMENT: 'src/helpers.ts' });
  assert.equal(custom.Helper, true, 'custom glob matches helpers.ts');
  assert.equal(custom.OrdersService, false, 'defaults replaced by the custom list');
  const off = run({ OBZERVER_AUTO_INSTRUMENT: 'false' });
  assert.ok(['OrdersService', 'BaseRepo', 'DefaultSvc', 'UsersRepository', 'Helper'].every((k) => off[k] === false), 'nothing wrapped when off');
  assert.deepEqual(off.result, [1, 2]);
});

test('glob matching', async () => {
  const { globToRegExp } = await import('../dist/glob.js');
  const g = (p: string, f: string) => globToRegExp(p).test(f);
  assert.ok(g('**/*.service.{ts,js}', 'orders.service.ts'), '** matches zero folders');
  assert.ok(g('**/*.service.{ts,js}', 'src/a/b/orders.service.js'));
  assert.ok(!g('**/*.service.{ts,js}', 'src/orders.services.ts'));
  assert.ok(!g('src/*.ts', 'src/a/b.ts'), '* stays within a folder');
  assert.ok(g('src/**', 'src/a/b.ts'));
});
