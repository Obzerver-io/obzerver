// The Mock Service Worker: every /api, /mcp and /v1 request the dashboard makes goes to the server
// running in this page instead of the network. Ask Obzeri's model calls go to the scripted demo model.
import { setupWorker } from 'msw/browser';
import { http, HttpResponse } from 'msw';
import type { Server } from './engine';
import type { InjectResult } from './shims/fastify';
import { DEMO_MODEL_URL, respond } from './model';

export async function startWorker(server: () => Promise<Server>): Promise<void> {
  const toServer = async ({ request }: { request: Request }) => {
    const srv = await server();
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    const payload = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
    // Typed as Fastify's inject; in the demo it is the shim's, which can also return a stream.
    const r = await srv.app.inject({ method: request.method as never, url: url.pathname + url.search, headers, payload }) as unknown as InjectResult;
    const out = new Headers();
    for (const [k, v] of Object.entries(r.headers)) if (k !== 'content-length' && k !== 'connection') out.set(k, v);
    out.set(MARK, '1');
    return new HttpResponse(r.stream ?? (r.body === '' ? null : r.body), { status: r.statusCode, headers: out });
  };
  const worker = setupWorker(
    // The scripted model first: its URL also ends in /v1/….
    http.post(`${DEMO_MODEL_URL}/v1/messages`, async ({ request }) => {
      await new Promise((r) => setTimeout(r, 350 + Math.random() * 400)); // feel like a model
      return HttpResponse.json(respond(await request.json() as Record<string, unknown>));
    }),
    http.all('*/api/*', toServer),
    http.all('*/mcp', toServer),
    http.post('*/v1/ingest', toServer),
  );
  await worker.start({ onUnhandledRequest: 'bypass', quiet: true, serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` } });
  keepMocking();
}

/** On every response from the in-page server, so a response from the network can be told apart. */
const MARK = 'x-obzerver-demo';

/**
 * The browser stops an idle service worker (Chrome after ~30 s with no events, sooner in a background tab) and
 * starts it again on the next request. The worker keeps the pages it mocks for only in memory, so after a
 * restart it lets /api requests through to the network: GitHub Pages answers 404, and the dashboard shows an
 * empty error. So: tell the worker about this page again whenever the tab comes back, and if an /api response
 * comes from the network anyway, do it and ask once more.
 */
function keepMocking(): void {
  const activate = () => new Promise<void>((resolve) => {
    const sw = navigator.serviceWorker;
    if (!sw?.controller) return resolve();
    const done = (e: MessageEvent) => { if ((e.data as { type?: string })?.type === 'MOCKING_ENABLED') finish(); };
    const finish = () => { sw.removeEventListener('message', done); clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, 1000);
    sw.addEventListener('message', done);
    sw.controller.postMessage('MOCK_ACTIVATE');
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void activate(); });
  const mocked = (u: string) => { const p = new URL(u, location.href); return p.origin === location.origin && /\/(api\/|mcp$|v1\/ingest$)/.test(p.pathname); };
  const native = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (!mocked(req.url)) return native(req);
    const again = req.clone();
    const res = await native(req);
    if (res.headers.has(MARK)) return res;
    await activate();
    const retry = await native(again);
    if (retry.headers.has(MARK)) return retry;
    return new Response(JSON.stringify({ error: 'The demo stopped answering in this tab. Reload the page to start it again.' }), { status: 503, headers: { 'content-type': 'application/json' } });
  };
}
