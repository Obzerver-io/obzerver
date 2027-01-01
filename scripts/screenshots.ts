// Regenerates the README screenshots (docs/screenshots/*.png) from a freshly seeded demo, so the docs show
// the dashboard as it is in this release. Run after `npm run build`:
//   npm run screenshots
// Needs Playwright with Chromium (not a dependency of the project):
//   npm i -g playwright && npx playwright install chromium
//
// To keep the repository small, each image is quantized to a 256-color palette (sharp), and an image that looks the
// same as the one already committed (under 0.5% of pixels visibly different) is left alone, so git gets no new copy.
// OBZERVER_SHOTS_FORCE=1 writes every image regardless. The sidebar's version number is hidden for the same reason.
//
// The "Ask Obzeri" shot needs a model. A tiny stand-in model server is started here: it calls the real
// read-only tools (list_operations, list_slow_executions) and words an answer from what they return, so every
// number and link in that screenshot comes from the demo's actual data, checked by the server as usual.
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

/** Writes a screenshot compressed, unless it looks the same as the file already there. Returns what it did. */
async function keep(file: string, png: Buffer): Promise<string> {
  const sharp = (await import('sharp')).default;
  const small = await sharp(png).png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toBuffer();
  if (fs.existsSync(file) && !process.env.OBZERVER_SHOTS_FORCE) {
    const raw = (b: Buffer) => sharp(b).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const [a, b] = await Promise.all([raw(fs.readFileSync(file)), raw(small)]);
    if (a.info.width === b.info.width && a.info.height === b.info.height) {
      let diff = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > 48) diff++;
      }
      const share = diff / (a.data.length / 4);
      if (share < 0.005) return `unchanged (${(share * 100).toFixed(2)}% differs)`;
    }
  }
  fs.writeFileSync(file, small);
  return `${Math.round(png.length / 1024)} → ${Math.round(small.length / 1024)} KB`;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'docs/screenshots');
const PORT = Number(process.env.SCREENSHOT_PORT || 4555);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obzerver-shots-'));
const dbFile = path.join(dir, 'obzerver.db');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Json = Record<string, any>;

async function loadPlaywright(): Promise<any> {
  const name = 'playwright';
  for (const from of [path.join(root, 'package.json'), path.join(process.cwd(), 'package.json')]) {
    try { return createRequire(from)(name); } catch { /* try the next place */ }
  }
  try { return await import(name); } catch { /* fall through */ }
  try {
    const global = spawn('npm', ['root', '-g']);
    const dirOut = await new Promise<string>((r) => { let s = ''; global.stdout.on('data', (d) => { s += d; }); global.on('close', () => r(s.trim())); });
    return createRequire(path.join(dirOut, 'noop.js'))(name);
  } catch { /* not installed */ }
  console.error('Playwright is needed: npm i -g playwright && npx playwright install chromium');
  process.exit(1);
}

/** A stand-in Anthropic Messages API: two real tool calls, then an answer worded from their results. */
function fakeModel(): Promise<string> {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; }).on('end', () => {
      const body = JSON.parse(raw) as Json;
      const results = (body.messages as Json[]).filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => m.content).filter((c: Json) => c.type === 'tool_result');
      // 0.26.2: tool results come wrapped in <obzerver-data> (after a warning line, when there is one).
      const data = (c: Json) => String(c.content).replace(/^[\s\S]*?<obzerver-data>\n/, '').replace(/\n<\/obzerver-data>$/, '');
      // Token counts like a real provider's, so the panel and Usage show what a question costs.
      const send = (j: Json) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ usage: { input_tokens: Math.round(6200 + raw.length / 4), output_tokens: 420 }, ...j })); };
      if (!body.tools?.length) return send({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] });
      const tool = (id: string, name: string, input: Json, text?: string) => send({ stop_reason: 'tool_use', content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id, name, input }] });
      if (results.length === 0) return tool('t1', 'list_operations', { minutes: 1440, sort: 'totalTime', limit: 5 }, 'Looking at which routes spend the most time today.');
      const ops = JSON.parse(data(results[0])) as Json[];
      const top = ops[0];
      if (results.length === 1) return tool('t2', 'list_slow_executions', { minutes: 1440, limit: 3 });
      const exec = (JSON.parse(data(results[1])) as Json[])[0];
      send({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't3', name: 'answer', input: {
        summary: `**${top.name}** (${top.service}) spends the most time today: ${top.calls} calls, p95 ${Math.round(top.p95)} ms.\n\n- It accounts for ${Math.round(top.totalTime / 1000)} s of total server time.\n- ${ops[1] ? `Next is ${ops[1].name} with ${Math.round(ops[1].totalTime / 1000)} s.` : ''}\n\nStart from the slowest execution below.`,
        evidence: [
          { claim: 'Highest total time of all routes', value: `${Math.round(top.totalTime / 1000)} s · ${top.calls} calls`, tool: 'list_operations' },
          { claim: 'Route p95', value: `${Math.round(top.p95)} ms`, tool: 'list_operations' },
        ],
        links: [
          { kind: 'operation', ref: top.name, service: top.service, opKind: 'http', label: top.name },
          ...(exec ? [{ kind: 'execution', ref: String(exec.id), label: `Slowest execution today · ${Math.round(exec.duration)} ms` }] : []),
        ],
        confidence: 'high', confidenceReason: 'Measured directly over the whole day.',
        followUps: ['Which query is slowest in this route?', 'Did it get worse after the last release?'],
      } }] });
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => { srv.unref(); r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`); }));
}

async function main() {
  const pw = await loadPlaywright();
  console.log('seeding a demo server…');
  const server = spawn(process.execPath, [path.join(root, 'packages/server/dist/cli.js'), '--db', dbFile, '--port', String(PORT), '--seed'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // Localhost only, so the demo needs no dashboard password.
    // 0.28.1: Plus's pages (SQL Server, LLM billing and budgets, tenant pages, sign-in, ticket sync) need the Plus
    // package and a license: OBZERVER_PLUS_DIR=../obzerver-plus OBZERVER_LICENSE_FILE=… npm run screenshots.
    env: { ...process.env, HOST: '127.0.0.1', OBZERVER_PASSWORD: '',
      ...(process.env.OBZERVER_PLUS_DIR ? { OBZERVER_PLUS_MODULE: path.resolve(process.env.OBZERVER_PLUS_DIR, 'dist/index.js') } : {}) },
  });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { server.kill(); } catch { /* gone */ } };
  process.on('exit', stop);
  for (let i = 0; i < 240 && !/filled \d+ weeks of history/.test(log); i++) await wait(500);
  if (!/filled/.test(log)) { console.error(log); throw new Error('the demo server did not finish seeding'); }
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${BASE}/api/meta`)).ok) break; } catch { /* starting */ } await wait(250); }

  // Ids for the execution shots: a checkout that called billing, and an unhandled error with source.
  const db = new DatabaseSync(dbFile, { readOnly: true } as never);
  const distributed = db.prepare(`SELECT t.id FROM traces t WHERE t.service = 'shop-api' AND t.name = 'POST /checkout' AND t.failed = 0
    AND EXISTS (SELECT 1 FROM traces b WHERE b.trace_id = t.trace_id AND b.service <> t.service) ORDER BY t.ts DESC LIMIT 1`).get() as Json | undefined;
  const failed = db.prepare(`SELECT t.id FROM traces t JOIN errors e ON e.trace_id = t.trace_id WHERE t.failed = 1 AND e.handled = 0 AND e.frames IS NOT NULL AND e.frames <> '[]'
    ORDER BY t.ts DESC LIMIT 1`).get() as Json | undefined;
  const secret = db.prepare("SELECT fingerprint FROM secret_groups WHERE status = 'open' ORDER BY last_seen DESC LIMIT 1").get() as Json | undefined;
  const gqlRow = db.prepare("SELECT id FROM traces WHERE name = 'QUERY OrderHistory' AND version = '1.5.0' AND sampled = 1 ORDER BY duration DESC LIMIT 1").get() as { id: number } | undefined;
  db.close();

  // Ask Obzeri's cost controls: prices for the model, and a monthly budget in dollars.
  await fetch(`${BASE}/api/ai/usage`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prices: { input: 3, output: 15 }, budgetUnit: 'usd', monthly: 20, daily: 2, thresholds: [50, 80, 100] }) });
  await fetch(`${BASE}/api/settings/ai`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-screenshots-000000000000', baseUrl: await fakeModel() }) });

  const browser = await pw.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  fs.mkdirSync(out, { recursive: true });
  /** The bits of a DOM element used in page.evaluate (the scripts are type-checked without the DOM library). */
  type DomEl = { scrollIntoView(o: object): void; parentElement: DomEl | null; scrollTop: number; scrollBy(x: number, y: number): void };
  const shot = async (name: string, url: string, prepare?: () => Promise<void>) => {
    await page.goto(BASE + url, { waitUntil: 'networkidle' });
    await wait(1200);
    if (prepare) await prepare();
    await page.mouse.move(0, 0);
    // The version is left out, so an image that didn't change doesn't need a new copy each release.
    await page.addStyleTag({ content: '[data-version]{display:none!important}' });
    console.log(`  ${name}.png ${await keep(path.join(out, `${name}.png`), await page.screenshot())}`);
  };

  // Simple mode (the default for new visitors)
  await shot('simple-home', '/?range=24h&mode=simple');
  await shot('simple-alerts', '/alerts?range=24h&mode=simple');
  await shot('simple-security', '/security?range=24h&mode=simple');
  await shot('simple-releases', '/releases?range=24h&mode=simple');
  await shot('simple-metrics', '/metrics?range=24h&mode=simple');
  await shot('simple-logs', '/logs?range=24h&mode=simple&show=problems');
  await shot('simple-ai', '/llm?range=24h&mode=simple');
  // Advanced mode
  await shot('overview', '/?range=24h&mode=advanced');
  await shot('requests', '/requests?range=24h');
  await shot('errors', '/errors?range=24h');
  await shot('anomalies', '/anomalies?range=24h');
  // 0.30.0: forecasts: the Forming tab (billing's memory heading for its container limit), and the card up close.
  await shot('forecasts', '/anomalies?range=24h&tab=forming&mode=advanced');
  await shot('forecast-card', '/anomalies?range=24h&tab=forming&mode=advanced', async () => {
    const card = page.locator('[id^="forecast-"]').filter({ hasText: 'run out of memory' }).first();
    await card.evaluate((el: DomEl) => el.scrollIntoView({ block: 'start' }));
    await wait(300);
  });
  // 0.21.2: a group's evidence (the pool saturation), and an error's "what stands out" and release fix.
  await shot('anomaly-evidence', '/anomalies?range=24h', async () => {
    // The demo's baselines follow the time of day: at some hours the pool saturation is grouped with what rose with
    // it, at others it stands alone. Prefer the group; take it alone otherwise.
    const pool = page.locator('section.card', { hasText: 'Calls are waiting for a free database connection' });
    const grouped = pool.filter({ hasText: 'things unusual together' });
    const card = (await grouped.count()) ? grouped.first() : pool.first();
    // 0.26.0: Investigate opens the investigation page; its evidence is at the bottom.
    await card.getByRole('button', { name: /Investigate/ }).click();
    await page.waitForURL(/\/investigations\//);
    await wait(1500);
    await page.getByText('Evidence', { exact: true }).first().evaluate((el: DomEl) => el.scrollIntoView({ block: 'start' }));
  });
  // 0.26.0: the incident investigation of the 1.5.0 coupon bug: the verdict, six checks, hypotheses; then the suspect line.
  const groups = await (await fetch(`${BASE}/api/anomalies/groups?from=${Date.now() - 86400e3}&to=${Date.now()}`)).json() as Array<{ id: number; members: Array<{ signal: string; name: string }> }>;
  // The seeded one (the 1.5.0 rollout), not one the live detector may also open on the last few minutes: the oldest.
  const coupon = [...groups].sort((a, b) => a.id - b.id).find((g) => g.members.some((m) => m.signal === 'errors' && m.name === 'POST /checkout'));
  if (coupon) {
    await shot('investigation', `/investigations/${coupon.id}?range=24h`);
    await shot('investigation-suspect', `/investigations/${coupon.id}?range=24h`, async () => {
      await page.locator('#suspect').evaluate((el: DomEl) => el.scrollIntoView({ block: 'center' }));
      await wait(300);
    });
    // 0.26.1: Fix with AI, its menu open.
    await shot('investigation-fix', `/investigations/${coupon.id}?range=24h`, async () => {
      await page.locator('#suspect').evaluate((el: DomEl) => el.scrollIntoView({ block: 'center' }));
      await page.getByRole('button', { name: /Fix with AI/ }).click();
      await wait(300);
    });
  }
  await shot('error-stands-out', '/errors/a1c0ffee00000001?range=24h', async () => {
    // The page scrolls inside its main area: centring "What stands out" keeps the chart above and the fixes below.
    await page.getByText('What stands out').first().evaluate((el: DomEl) => {
      el.scrollIntoView({ block: 'center' });
      let p = el.parentElement;
      while (p && p.scrollTop === 0) p = p.parentElement;
      p?.scrollBy(0, -70);
    });
  });
  await shot('rate-limited', `/operations/http/shop-api/${encodeURIComponent('POST /auth/login')}?range=1h`);
  // GraphQL: the operations tab, and one OrderHistory execution (the 1.5.0 N+1 behind Order.items).
  await shot('requests-graphql', '/requests?range=24h&tab=graphql');
  // 0.32.7: the storefront's tRPC procedures, each by name, batches split.
  await shot('requests-trpc', '/requests?range=24h&tab=trpc');
  // 0.32.1: the demo's Next.js storefront: its routes, its server actions (their own tab), and a page error.
  await shot('nextjs-requests', '/requests?range=24h&service=storefront');
  await shot('nextjs-actions', '/requests?range=24h&tab=action');
  await shot('nextjs-error', '/errors/1bc0ffee00000032?range=24h');
  // 0.32.2: inside a Next.js route (middleware, render, data; the data and page caches), and one render's waterfall.
  await shot('nextjs-route', `/operations/http/storefront/${encodeURIComponent('GET /products/[id]')}?range=24h&mode=advanced`, async () => {
    await page.getByText('Inside this Next.js route').first().evaluate((el: DomEl) => {
      el.scrollIntoView({ block: 'center' });
      let p = el.parentElement;
      while (p && p.scrollTop === 0) p = p.parentElement;
      p?.scrollBy(0, -185);
    });
  });
  {
    const tr = await (await fetch(`${BASE}/api/operation?kind=http&service=storefront&name=${encodeURIComponent('GET /products/[id]')}&range=86400000&sort=slowest&filter=all&limit=50`)).json() as { executions: Array<{ trace_id: string; failed: number; sampled: number; duration: number }> };
    const one = tr.executions.find((e) => !e.failed && e.sampled && e.duration > 12 && e.duration < 30);
    if (one) await shot('nextjs-render', `/traces/${one.trace_id}?range=24h&mode=advanced`);
  }
  if (gqlRow) await shot('execution-graphql', `/executions/${gqlRow.id}`, async () => { await page.locator('text=Waterfall').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' })).catch(() => {}); });
  if (distributed) await shot('execution-distributed', `/executions/${distributed.id}`);
  if (failed) await shot('execution-error', `/executions/${failed.id}`, async () => { await page.locator('text=/source|Stack/i').first().scrollIntoViewIfNeeded().catch(() => {}); });
  await shot('operation', `/operations/http/shop-api/${encodeURIComponent('POST /checkout')}?range=24h`);
  // Who called a route: its tenants and users, each a click away from the dashboard narrowed to them (its own tab, 0.32.6).
  await shot('who-called', `/operations/http/shop-api/${encodeURIComponent('POST /checkout')}?range=24h&tab=who`, async () => {
    // The tabs at the top, the card under them.
    await page.getByText('the tenants and users behind').first().evaluate((el: DomEl) => {
      el.scrollIntoView({ block: 'start' });
      let p = el.parentElement;
      while (p && p.scrollTop === 0) p = p.parentElement;
      p?.scrollBy(0, -80);
    });
    await wait(400);
  });
  // 0.32.6: the route's Paths tab: the demo storefront's product pages by id, one archived product standing out.
  await shot('route-paths', `/operations/http/storefront/${encodeURIComponent('GET /products/[id]')}?range=24h&mode=advanced&tab=paths`);
  // Queries: Prisma calls beside plain SQL (with the ORM that sent it), and a Prisma call in a loop with the SQL it runs.
  await shot('queries', '/queries?range=24h');
  // 0.25.3: a cache on Queries: the .NET reports API's Hazelcast reads, with their hit ratio, next to its SQL.
  await shot('queries-cache', '/queries?range=24h&service=reports-api', async () => {
    await page.locator('table').last().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
    await wait(400);
  });
  await shot('query-prisma', '/queries?range=24h&service=accounts-api', async () => {
    await page.locator('tbody tr', { hasText: 'Payment.findFirst' }).first().click();
    await page.locator('text=SQL it runs').first().waitFor();
    await wait(600);
  });
  // SQL Server (0.22.0): who blocks whom right now, each session tied to its request; then what the server waits on.
  await shot('sqlserver', '/sqlserver?range=24h&mode=advanced');
  await shot('sqlserver-waits', '/sqlserver/waits?range=24h&mode=advanced', async () => {
    await page.locator('[role=tablist][aria-label="SQL Server"]').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
    await wait(500);
  });
  // 0.23.1: the LLM calls page (both tabs) and LLM prices in Settings.
  await shot('llm-calls', '/llm/calls?range=24h&mode=advanced');
  await shot('llm-models', '/llm/models?range=24h&mode=advanced');
  // 0.23.2: who spends, budgets on Usage, conversations in Settings, and a leak to an LLM.
  await fetch(`${BASE}/api/llm/budget`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ monthly: 25, perTenant: 4, perUser: 1.5, thresholds: [50, 80, 100] }) });
  await shot('llm-spend', '/llm/spend?range=24h&mode=advanced');
  await shot('usage-llm-spend', '/usage?mode=advanced#llm-budget', async () => {
    await page.locator('#llm-budget').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
    await wait(600);
  });
  await shot('settings-llm-content', '/settings?mode=advanced&tab=llm', async () => {
    await page.locator('#llm-content').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'center' }));
    await wait(400);
  });
  // 0.24.1: real costs from the providers' bills (the demo seeds them).
  await shot('llm-reconcile', '/llm/spend?range=7d&mode=advanced');
  await shot('settings-llm-billing', '/settings?mode=advanced&tab=llm#llm-billing', async () => {
    await page.locator('#llm-billing').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
  });
  await shot('settings-llm-prices', '/settings?mode=advanced&tab=llm#llm-prices', async () => {
    await page.locator('#llm-prices').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
    await wait(400);
  });
  // 0.25.4: Settings → Redaction (the project's rules and what was taken out), and Logs searched by a customer's real
  // email, finding the pseudonyms the app logged instead of it.
  await shot('settings-redaction', '/settings?mode=advanced&tab=data');
  const withUser = await (await fetch(`${BASE}/api/traces?from=${Date.now() - 86400e3}&to=${Date.now()}&q=POST%20%2Fcheckout&limit=50`)).json() as Array<{ user_id: string | null }>;
  const email = withUser.map((t) => t.user_id).find((u) => u && u.includes('@') && !u.startsWith('bot-'));
  if (email) await shot('logs-pseudonym-search', `/logs?range=24h&mode=advanced&q=${encodeURIComponent(email[0].toUpperCase() + email.slice(1))}`);
  await shot('releases', '/releases?range=24h&service=shop-api&version=1.5.0');
  await shot('profiler', '/profiler?range=24h', async () => { await page.locator('h2', { hasText: 'Memory' }).first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' })); await wait(300); });
  await shot('security', '/security?range=24h');
  await shot('vulnerabilities', '/security?tab=vulnerabilities&range=24h');
  await shot('vulnerability', '/security?tab=vulnerabilities&range=24h&package=lodash');
  await shot('secrets', `/security?tab=secrets&range=24h${secret ? `&fp=${secret.fingerprint}` : ''}`);
  // 0.26.4: the line that wrote the leak, its code, and Fix with AI.
  const authLeak = (await (await fetch(`${BASE}/api/secrets?from=${Date.now() - 86400e3}&to=${Date.now()}`)).json() as { groups: Array<{ fingerprint: string; logger: string | null; frame: unknown }> }).groups.find((g) => g.logger === 'AuthService' && g.frame);
  if (authLeak) await shot('secret-line', `/security?tab=secrets&range=24h&fp=${authLeak.fingerprint}`, async () => {
    await page.locator('#leak-line').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'center' }));
    await wait(300);
  });
  await shot('ask-obzeri', '/?range=24h', async () => {
    await page.getByRole('button', { name: 'Ask Obzeri' }).click();
    await page.locator('aside[aria-label="Ask Obzeri"] textarea').fill('Which endpoint spends the most time today?');
    await page.keyboard.press('Enter');
    await page.waitForSelector('text=Data sources', { timeout: 30000 });
    await wait(500);
  });
  // 0.32.10: past chats. A second chat, a question asked while the first answer is still coming (it waits), then the list.
  await shot('ask-obzeri-queue', '/?range=24h', async () => {
    const panel = page.locator('aside[aria-label="Ask Obzeri"]');
    await panel.getByTitle('New chat').click();
    await panel.locator('textarea').fill('Which jobs failed the most today?');
    await page.keyboard.press('Enter');
    await panel.locator('textarea').fill('And which release did they start with?');
    await page.keyboard.press('Enter');
    await page.waitForSelector('aside[aria-label="Ask Obzeri"] [title="Don\'t ask"]', { timeout: 5000 });
  });
  // Both answered: nothing waiting, and Send is back.
  await page.locator('aside[aria-label="Ask Obzeri"] [title="Don\'t ask"]').waitFor({ state: 'detached', timeout: 90000 });
  await page.locator('aside[aria-label="Ask Obzeri"] button[title="Send (Enter)"]').waitFor({ timeout: 90000 });
  await shot('ask-obzeri-chats', '/?range=24h', async () => {
    await page.locator('aside[aria-label="Ask Obzeri"]').getByTitle('Past chats').click();
    await wait(300);
  });
  await page.evaluate(() => { try { sessionStorage.clear(); for (const k of Object.keys(localStorage)) if (k.startsWith('obz.ask.')) localStorage.removeItem(k); } catch { /* ignore */ } });
  await shot('service-map', '/map?range=24h');
  await shot('slo', '/slos?range=24h');
  // 0.23.3: an SLO on LLM calls, LLM alert rules, and a new project's sidebar without LLM calls or SQL Server.
  const slos = await (await fetch(`${BASE}/api/slos`)).json() as Array<{ slo: { id: number; kind: string } }>;
  const llmSlo = slos.find((x) => x.slo.kind === 'llm');
  if (llmSlo) await shot('slo-llm', `/slos?range=24h&id=${llmSlo.slo.id}`);
  await shot('alerts-llm', '/alerts?range=24h&mode=advanced', async () => {
    // The demo's cost-spike rule, opened at its condition.
    await page.locator('text=LLM costs spike').first().click();
    await wait(400);
    await page.locator('text=Condition').first().click().catch(() => {});
    await wait(400);
  });
  await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Marketing site', slug: 'marketing' }) });
  await shot('sidebar-new-project', '/setup?mode=advanced&project=marketing', async () => {
    await page.locator('text=LLM calls').last().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'center' }));
    await wait(400);
  });
  await shot('integrations', '/integrations');
  if (process.env.OBZERVER_PLUS_DIR) {
    // 0.29.0: Jira, connected (saving checks nothing against Jira, so a made-up site works here).
    await fetch(`${BASE}/api/settings/trackers`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jira: {
      url: 'acme.atlassian.net', email: 'kfir@acme.io', token: 'ATATT3xFfGF0-made-up-token-for-the-screenshot', project: 'SHOP', projectName: 'Shop', issueType: 'Bug', labels: 'obzerver' } }) });
    await shot('integrations-jira', '/integrations/jira?mode=advanced');
  }
  // 0.22.2: a deadlock, opened.
  const dls = await (await fetch(`${BASE}/api/sqlserver/deadlocks?range=86400000`)).json() as { groups: Array<{ lastId: number }> };
  if (dls.groups[0]) {
    await shot('sqlserver-deadlock', `/sqlserver/deadlocks?range=24h&mode=advanced&deadlock=${dls.groups[0].lastId}`, async () => {
      // The tabs at the top, the deadlock below them.
      await page.locator('[role=tablist][aria-label="SQL Server"]').evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
      await wait(500);
    });
  }
  if (process.env.OBZERVER_PLUS_DIR) {
    // 0.29.1: IIS (Plus): the pools and sites, why pools restarted, and what HTTP.sys refused.
    await shot('iis', '/iis?mode=advanced&range=24h');
    await shot('iis-events', '/iis/events?mode=advanced&range=24h');
    await shot('iis-errors', '/iis/errors?mode=advanced&range=24h');
  }
  // 0.23.0: an LLM call opened in the waterfall (the agent's answer after its tool call), and the request's LLM cost.
  const calls = await (await fetch(`${BASE}/api/llm/calls?range=86400000&sort=cost`)).json() as Array<{ executionId: number | null; finishReason: string | null }>;
  const agent = calls.find((c) => c.executionId && c.finishReason === 'tool_use');
  if (agent) {
    await shot('llm-call', `/executions/${agent.executionId}?range=24h&mode=advanced`, async () => {
      await page.locator('text=chat claude-sonnet-5-5').last().click();
      await wait(400);
      await page.locator('text=Waterfall').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
      await wait(500);
    });
    // 0.25.1: the agent's run with its tool call (input and output scrubbed in the app), and what was scrubbed out of
    // the conversation.
    await shot('llm-agent-run', `/executions/${agent.executionId}?range=24h&mode=advanced`, async () => {
      await page.locator('text=tool lookupOrder').first().click();
      await wait(400);
      await page.locator('text=Waterfall').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
      await wait(500);
    });
    await shot('llm-scrubbed', `/executions/${agent.executionId}?range=24h&mode=advanced`, async () => {
      await page.locator('text=chat claude-sonnet-5-5').last().click();
      await wait(400);
      await page.locator('text=Scrubbed in the app before sending').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'center' }));
      await wait(500);
    });
  }
  // 0.22.1: connecting an app on its own page, by language and framework.
  await shot('setup', '/setup?mode=advanced');
  await shot('api-keys', '/settings?mode=advanced&tab=keys', async () => {
    // An ingest key for production, as someone just created it (the only moment a key is visible).
    await page.locator('input[placeholder="Name, e.g. prod api"]').fill('prod api');
    await page.locator('input[placeholder="Any environment"]').fill('production');
    await page.getByRole('button', { name: 'Create key' }).click();
    await page.locator('text=/Copy “prod api” now/').waitFor();
    await wait(300);
  });
  await shot('status-page', '/status/acme');
  // 0.32.15: a new status page starts with a component per application, more suggested below.
  await shot('status-page-new', '/status-pages?mode=advanced', async () => {
    await page.getByRole('button', { name: 'New status page' }).click();
    await page.locator('text=Suggested from your applications').waitFor();
    await page.locator('input[placeholder="Acme Status"]').fill('Acme Status');
    await wait(300);
  });
  // Usage on the Free plan, where the demo month sits at about three quarters of the allowance.
  await fetch(`${BASE}/api/usage`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plan: 'free', thresholds: [50, 80, 100] }) });
  await shot('usage', '/usage?mode=advanced');
  await shot('usage-ask-obzeri', '/usage?mode=advanced', async () => {
    await page.locator('text=Tokens on your own model key').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'center' }));
    await wait(300);
  });

  // 0.27.0: accounts. The owner is created here (from now on everything needs signing in), colleagues join by invite;
  // then Team, a viewer's view, your account, and the sign-in page a signed-out browser gets.
  // Back to the demo's own plan (the Usage shots above switched to Free), so these pages look like every other one.
  await fetch(`${BASE}/api/usage`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plan: 'self-hosted' }) });
  const post = (url: string, data: Json) => page.request.post(BASE + url, { data });
  await post('/api/auth/setup', { name: 'Dana Levi', email: 'dana@acme.io', password: 'correct horse battery' });
  // 0.27.1: one of each role, a different role in the Marketing project, and an invite waiting.
  const join = async (email: string, name: string, role: string) => {
    const inv = await (await post('/api/team/invites', { email, role })).json() as { link: string };
    const guest = await browser.newContext({ reducedMotion: 'reduce' });
    const r = await guest.request.post(`${BASE}/api/auth/invite/${inv.link.split('/invite/')[1]}`, { data: { name, password: 'harbor lantern eleven' } });
    const id = ((await r.json()) as { user: { id: number } }).user.id;
    await guest.close();
    return id;
  };
  await join('noa@acme.io', 'Noa Shapiro', 'admin');
  const yossi = await join('yossi@acme.io', 'Yossi Cohen', 'member');
  const vera = await join('vera@acme.io', 'Vera Klein', 'viewer');
  await page.request.put(`${BASE}/api/team/${yossi}/projects`, { data: { project: 'marketing', role: 'admin' } });
  await page.request.put(`${BASE}/api/team/${vera}/projects`, { data: { project: 'marketing', role: 'none' } });
  await post('/api/team/invites', { email: 'eli@acme.io', role: 'member' });
  await shot('team', '/settings?mode=advanced', async () => {
    await page.getByRole('button', { name: /Admin in Marketing site/ }).click();
    await wait(300);
  });
  // 0.27.3: sign-in providers and a domain that may join (the sign-in page below shows their buttons).
  for (const [kind, extra] of [['google', {}], ['microsoft', { tenant: 'acme.io' }]] as const)
    await page.request.post(`${BASE}/api/settings/sso/providers`, { data: { kind, clientId: kind === 'google' ? '81423-obz4k2.apps.googleusercontent.com' : '3f6c1e2a-9b7d-4c51-8a0e-5d2f7c4b9e11', clientSecret: 'demo-client-secret-000', ...extra } });
  await page.request.put(`${BASE}/api/settings/sso/join`, { data: { domains: 'acme.io', role: 'member' } });
  await shot('settings-sign-in', '/settings?mode=advanced&tab=sign-in');
  // What a viewer sees: the banner, and keys they can't change.
  const viewer = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await viewer.request.post(`${BASE}/api/auth/login`, { data: { email: 'vera@acme.io', password: 'harbor lantern eleven' } });
  const vp = await viewer.newPage();
  await vp.goto(`${BASE}/settings?mode=advanced&tab=keys`, { waitUntil: 'networkidle' });
  await wait(1200);
  await vp.addStyleTag({ content: '[data-version]{display:none!important}' });
  await wait(300);
  console.log(`  viewer.png ${await keep(path.join(out, 'viewer.png'), await vp.screenshot())}`);
  await viewer.close();
  // 0.27.4: a personal MCP token (listed on Account), a few changes by others for Activity.
  await post('/api/account/tokens', { name: 'Claude Code on my laptop' });
  if (process.env.OBZERVER_PLUS_DIR) {
    // 0.28.2: with Plus the tab is the audit log; a failed sign-in shows how one looks.
    await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@acme.io', password: 'hunter2' }) });
    await shot('audit-log', '/settings?mode=advanced&tab=activity');
  } else await shot('settings-activity', '/settings?mode=advanced&tab=activity');
  // 0.28.0: Free, with how much of each limit is used.
  await shot('settings-plus', '/settings?mode=advanced&tab=plus');
  await shot('account', '/account?mode=advanced', async () => {
    await page.getByText('MCP tokens').first().evaluate((el: { scrollIntoView(o: object): void }) => el.scrollIntoView({ block: 'start' }));
    await page.mouse.wheel(0, -24);
    await wait(300);
  });
  const out2 = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await out2.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await wait(800);
  console.log(`  sign-in.png ${await keep(path.join(out, 'sign-in.png'), await out2.screenshot())}`);
  await out2.goto(`${BASE}/invite/not-a-real-token`, { waitUntil: 'networkidle' });
  await out2.close();

  await browser.close();
  stop();
  fs.rmSync(dir, { recursive: true, force: true });
  if (errors.length) { console.error('page errors:\n' + errors.join('\n')); process.exit(1); }
  console.log(`done: ${out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
