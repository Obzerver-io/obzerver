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
}
