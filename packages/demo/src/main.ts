// The demo: start the Mock Service Worker, generate a day of telemetry in an in-browser Obzerver server,
// then load the real dashboard on top of it.
import { startEngine } from './engine';
import { startWorker } from './mocks';
import { showLoader, showBadge } from './chrome';

const loader = showLoader();
const ready = startEngine((f, label) => loader.progress(f, label));
try {
  await startWorker(() => ready);
  const srv = await ready;
  // A public status page is HTML the server renders, not a dashboard route: show it as the server would.
  const status = new RegExp(`^${import.meta.env.BASE_URL}status/([^/]+)/?$`).exec(location.pathname);
  if (status) {
    // A reload would generate the data again, so the page updates in place instead of <meta refresh>.
    const page = async () => (await srv.app.inject({ method: 'GET', url: `/status/${status[1]}` })).body.replace(/<meta http-equiv="refresh"[^>]*>/i, '');
    document.open();
    document.write(await page());
    document.close();
    setInterval(async () => { document.body.innerHTML = new DOMParser().parseFromString(await page(), 'text/html').body.innerHTML; }, 60000);
  } else {
    loader.done();
    showBadge();
    await import('../../dashboard/src/main.tsx');
  }
} catch (e) {
  loader.fail((e as Error).message);
  console.error(e);
}
