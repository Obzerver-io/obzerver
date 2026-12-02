// pino and winston with no setup: lines are forwarded with their trace, once, at the levels that are printed.
// Runs the compiled SDK (dist/) and the real loggers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { IngestPayload, WireLog, WireTrace } from '../dist/protocol.js';
import type { Obzerver } from '../dist/index.js';

const require = createRequire(import.meta.url);
const received = { logs: [] as WireLog[], traces: [] as WireTrace[] };
let collector: http.Server;
let collectorUrl = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString()) as IngestPayload;
      received.logs.push(...(body.logs || []));
      received.traces.push(...(body.traces || []));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, () => r()));
  collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
});
after(() => { collector.close(); });

/** A stream that keeps what the logger printed, so the app's own output can be checked too. */
function sink(): { stream: Writable; lines: string[] } {
  const lines: string[] = [];
  return { lines, stream: new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } }) };
}

test('pino and winston are forwarded without any setup', async (t) => {
  const { default: sdk } = require('../dist/index.js') as { default: Obzerver };
  const obzerver = sdk.init({ appKey: 'k', endpoint: collectorUrl, serviceId: 'log-svc', flushInterval: 60000, runtimeMetricsInterval: 60000 });
  // Loaded after init, through the CommonJS loader the SDK hooks: the app passes no Obzerver options.
  const pino = require('pino') as typeof import('pino').default;
  const winston = require('winston') as typeof import('winston');
  const express = require('express') as typeof import('express');
  const Fastify = require('fastify') as typeof import('fastify').default;

  const pinoOut = sink();
  const plog = pino({ name: 'orders', level: 'info' }, pinoOut.stream);
  const child = plog.child({ module: 'payments' });
  const explicit = pino({ ...obzerver.pino(), name: 'explicit' }, sink().stream);

  const winOut = sink();
  const wlog = winston.createLogger({
    level: 'info',
    defaultMeta: { service: 'billing' },
    format: winston.format.combine(winston.format.splat(), winston.format.colorize({ all: true }), winston.format.simple()),
    transports: [new winston.transports.Stream({ stream: winOut.stream })],
  });
  const wchild = wlog.child({ requestKind: 'checkout' });
  const syslog = winston.createLogger({ levels: winston.config.syslog.levels, level: 'debug', transports: [new winston.transports.Stream({ stream: sink().stream })] });
  const verbose = winston.createLogger({ level: 'info', transports: [new winston.transports.Stream({ stream: sink().stream, level: 'silly' })] });

  const app = express();
  app.get('/checkout/:id', (req, res) => {
    plog.info({ orderId: req.params.id }, 'loading order %s', req.params.id);
    child.warn('card declined');
    plog.debug('below the level: not printed, not sent');
    plog.error(new Error('pino boom'));
    explicit.info('explicit options');
    wlog.info('charging %s', req.params.id, { amount: 42 });
    wlog.debug('below the level: not printed, not sent');
    wchild.error('payment failed');
    syslog.warning('disk almost full');
    syslog.crit('database down');
    verbose.silly('a transport that prints everything');
    res.json({ ok: true });
  });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/checkout/77`);
  server.close();

  const fastifyOut = sink();
  const fastify = Fastify({ logger: { level: 'info', stream: fastifyOut.stream } });
  fastify.get('/ping', async (req) => { req.log.info('handler line'); return { pong: 1 }; });
  await fastify.listen({ port: 0, host: '127.0.0.1' });
  await fetch(`http://127.0.0.1:${(fastify.server.address() as AddressInfo).port}/ping`);
  await fastify.close();

  plog.info('outside a request');
  await sleep(50);
  await obzerver.flush();
  const checkout = received.traces.find((x) => x.name === 'GET /checkout/:id')!;
  const by = (m: string) => received.logs.filter((l) => l.message === m);
  const one = (m: string) => { const l = by(m); assert.equal(l.length, 1, `"${m}" sent once (got ${l.length})`); return l[0]; };

  await t.test('pino: message, level, logger name, fields and the trace', () => {
    const l = one('loading order 77');
    assert.equal(l.level, 'info');
    assert.equal(l.logger, 'orders');
    assert.equal((l.attrs as Record<string, unknown>).orderId, '77');
    assert.equal(l.traceId, checkout.traceId);
    const c = one('card declined');
    assert.equal(c.level, 'warn');
    assert.equal(c.logger, 'orders', 'a child keeps the parent name');
    assert.equal((c.attrs as Record<string, unknown> | undefined)?.module, undefined, 'bindings stay in the printed line, not repeated as fields');
    assert.equal(c.traceId, checkout.traceId);
    const e = one('pino boom');
    assert.equal(e.level, 'error');
    assert.match(String(((e.attrs as Record<string, any>).err).stack), /pino boom/);
    assert.equal(by('below the level: not printed, not sent').length, 0);
    assert.equal(one('outside a request').traceId, null);
  });

  await t.test('pino: the printed line gets the traceId, and obzerver.pino() does not send twice', () => {
    const printed = JSON.parse(pinoOut.lines.find((x) => x.includes('loading order'))!);
    assert.equal(printed.traceId, checkout.traceId);
    assert.equal(printed.orderId, '77', 'the app\'s fields are unchanged');
    assert.ok(!pinoOut.lines.find((x) => x.includes('outside a request'))!.includes('traceId'));
    assert.equal(one('explicit options').logger, 'explicit');
  });

  await t.test('Fastify\'s logger: handler lines are sent, its per-request lines are not', () => {
    const h = one('handler line');
    assert.ok(h.traceId, 'inside the request');
    assert.equal(by('incoming request').length + by('request completed').length, 0);
    assert.ok(fastifyOut.lines.some((x) => x.includes('incoming request')), 'Fastify still prints them');
  });

  await t.test('winston: interpolated, colours removed, meta as fields, children and the trace', () => {
    const l = one('charging 77');
    assert.equal(l.level, 'info');
    assert.equal(l.logger, 'winston');
    assert.equal((l.attrs as Record<string, unknown>).amount, 42);
    assert.equal((l.attrs as Record<string, unknown>).service, 'billing', 'defaultMeta');
    assert.equal(l.traceId, checkout.traceId);
    assert.ok(winOut.lines.some((x) => x.includes('\u001b[')), 'the app\'s output keeps its colours');
    const c = one('payment failed');
    assert.equal(c.level, 'error');
    assert.equal((c.attrs as Record<string, unknown>).requestKind, 'checkout');
    assert.equal(c.traceId, checkout.traceId);
    assert.equal(by('below the level: not printed, not sent').length, 0, 'winston passes every entry on; only printed levels are sent');
  });

  await t.test('winston: syslog and npm levels map onto the standard ones', () => {
    assert.equal(one('disk almost full').level, 'warn');
    assert.equal(one('database down').level, 'fatal');
    assert.equal(one('a transport that prints everything').level, 'trace', 'printed by a transport with a lower level, so sent');
  });
});

test('an ESM app started with --import gets pino and winston too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obz-esm-log-'));
  fs.mkdirSync(path.join(dir, 'node_modules/@obzerver'), { recursive: true });
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
  fs.symlinkSync(path.join(root, 'packages/sdk'), path.join(dir, 'node_modules/@obzerver/node'));
  for (const m of ['pino', 'winston']) fs.symlinkSync(path.join(root, 'node_modules', m), path.join(dir, 'node_modules', m));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'esm-logs', type: 'module' }));
  fs.writeFileSync(path.join(dir, 'app.mjs'), `
    import pino from 'pino';
    import winston from 'winston';
    import { Writable } from 'node:stream';
    import obzerver from '@obzerver/node';
    const quiet = new Writable({ write(_c, _e, cb) { cb(); } });
    pino(quiet).info('esm pino line');
    winston.createLogger({ transports: [new winston.transports.Stream({ stream: quiet })] }).warn('esm winston line');
    await obzerver.flush();
  `);
  const env = { ...process.env, OBZERVER_ENDPOINT: collectorUrl, OBZERVER_KEY: 'k', OBZERVER_SERVICE: 'esm-logs' };
  const code = await new Promise<number | null>((r) => spawn(process.execPath, ['--import', '@obzerver/node/register', 'app.mjs'], { cwd: dir, env, stdio: 'inherit' }).on('exit', r));
  assert.equal(code, 0);
  assert.equal(received.logs.filter((l) => l.message === 'esm pino line').length, 1);
  assert.equal(received.logs.filter((l) => l.message === 'esm winston line' && l.level === 'warn').length, 1);
});
