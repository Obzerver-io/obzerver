// The Obzerver server, running in the page: the same routes, queries, alerts and assistant as a real
// install, on an in-memory SQLite database (WebAssembly). The Mock Service Worker hands it every
// /api request the dashboard makes. Nothing leaves the browser.
import './shims/globals';
import { initSqlite } from './shims/sqlite';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { createServer } from '../../server/src/server';
import { features as plusFeatures } from 'obzerver-demo-plus';
import { generate, seedConfig } from '../../server/src/seed';
import { rebuild, seedHistory } from '../../server/src/history';
import { replay } from '../../server/src/anomalies';
import { replay as replayForecasts, DEMO_REPLAY } from '../../server/src/forecasts';
import { backfillUsage } from '../../server/src/db';
import { DEMO_MODEL_URL } from './model';

export type Server = Awaited<ReturnType<typeof createServer>>;

/** How much history the demo generates on load: a lighter version of `obzerver seed`, so it starts in seconds. */
export const DEMO = { hours: 24, rpm: 8, historyDays: 28 };

let ready: Promise<Server> | null = null;

const marks: [string, number][] = [];
const mark = (l: string) => { marks.push([l, performance.now()]); };

export function startEngine(onProgress: (fraction: number, label: string) => void): Promise<Server> {
  ready ??= (async () => {
    onProgress(0, 'Starting the database');
    mark('start');
    await initSqlite(wasmUrl);
    mark('sqlite');
    // The Free demo runs without Plus (its limits apply, its features don't appear); the Plus demo runs the real Plus
    // features with a demo license.
    const plus = plusFeatures ? { name: 'live-demo', version: 'demo', features: plusFeatures, activate: () => ({ tier: 'plus', licensee: 'Live demo', expires: null, limits: { accounts: null, projects: null, slosPerProject: null, statusPagesPerProject: null, historyDays: 400, statusBranding: true } }) } : undefined;
    const srv = await createServer({ dbFile: ':memory:', host: '127.0.0.1', port: 0, logger: false, alertIntervalMs: 30000, defaultKey: 'obz_live_demo', plus,
      vulnerabilities: { fetch: async () => { throw new Error('the live demo calls nothing outside your browser'); } } } as never);
    const now = Date.now();
    const { release } = await generate(srv.ingest, { hours: DEMO.hours, rpm: DEMO.rpm, now, onProgress: (f) => onProgress(0.05 + f * 0.8, 'Generating 24 hours of telemetry') });
    mark('generate');
    onProgress(0.86, 'Adding SLOs, a status page and history');
    await tick();
    seedConfig(srv.db);
    backfillUsage(srv.db);
    srv.usage.invalidate();
    mark('config');
    rebuild(srv.db, now - DEMO.hours * 3600e3);
    mark('rebuild');
    await tick();
    seedHistory(srv.db, { days: DEMO.historyDays });
    mark('history');
    // The late scenarios come after the history, so they are unusual; then anomaly detection over the last hours.
    await generate(srv.ingest, { hours: DEMO.hours, rpm: DEMO.rpm, now, release, late: true });
    for (const f of srv.features) f.seedLate?.(srv.db, now);
    rebuild(srv.db, now - 2 * 3600e3);
    for (const t of replay(srv.db, now - 4 * 3600e3, now)) await srv.alerts.onAnomaly(t);
    mark('anomalies');
    // 0.30.0: forecasts over the last day, so the demo has one forming and a record of ones that came true.
    for (const t of replayForecasts(srv.db, now - 20 * 3600e3, now, DEMO_REPLAY.stepMs, DEMO_REPLAY.kinds)) await srv.alerts.onForecast(t);
    mark('forecasts');
    onProgress(0.95, 'Checking alerts');
    await tick();
    // Ask Obzeri answers with a small scripted model that runs the real tools (see model.ts).
    await srv.app.inject({ method: 'PUT', url: '/api/settings/ai', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-demo-scripted-model-0000', baseUrl: DEMO_MODEL_URL, model: 'obzeri-demo' }) });
    await srv.alerts.evaluate();
    mark('alerts');
    await srv.listen();
    console.info('[obzerver demo] ' + marks.slice(1).map(([l, t], i) => `${l} ${Math.round(t - marks[i][1])}ms`).join(' · '));
    live(srv, release);
    onProgress(1, 'Ready');
    return srv;
  })();
  return ready;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** New traffic every minute while the page is open, so Live mode and alerts move. */
function live(srv: Server, release: number): void {
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    // A backgrounded tab may skip minutes: fill at most the last ten.
    const from = Math.max(last, now - 10 * 60000);
    last = now;
    void generate(srv.ingest, { hours: (now - from) / 3600e3, rpm: DEMO.rpm, now, release, staging: false });
  }, 60000);
}
