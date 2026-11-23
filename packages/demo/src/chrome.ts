// The demo's own bits around the dashboard: a loading screen while the data is generated, and a bar
// that says this is a demo, with a reset and a link to the project.
const MARK = `<svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true"><defs><linearGradient id="dg" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ff3d7f"/><stop offset="1" stop-color="#a855f7"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#dg)"/><path d="M7 32 H14 L20 20 H44 L20 44 H44 L50 32 H57" fill="none" stroke="#fff" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const REPO = 'https://github.com/kfiross/obzerver';
const BAR = 30;

const css = `
#obz-loader{position:fixed;inset:0;z-index:100;display:grid;place-items:center;background:#0c0c11;color:#f4f4f8;font:14px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;transition:opacity .35s}
#obz-loader .box{display:flex;flex-direction:column;align-items:center;gap:14px;width:min(360px,86vw);text-align:center}
#obz-loader h1{margin:4px 0 0;font:600 26px/1.1 "Space Grotesk",Inter,sans-serif;letter-spacing:-.04em}
#obz-loader h1 b{color:#ff3d7f;font-weight:600}
#obz-loader p{margin:0;color:#a3a3b5;font-size:13px}
#obz-loader .track{width:100%;height:6px;border-radius:99px;background:#1d1d27;overflow:hidden}
#obz-loader .fill{height:100%;width:0;border-radius:99px;background:linear-gradient(90deg,#ff3d7f,#a855f7);transition:width .2s}
#obz-loader .label{color:#8b8b9e;font-size:12px;min-height:18px}
#obz-loader .err{color:#f2a0a0}
#obz-bar{position:fixed;left:0;right:0;bottom:0;height:${BAR}px;z-index:90;display:flex;align-items:center;justify-content:center;gap:10px;padding:0 12px;
  background:#15111b;border-top:1px solid #2a2234;color:#c9c3d6;font:12px/1 Inter,ui-sans-serif,system-ui,sans-serif;white-space:nowrap;overflow:hidden}
#obz-bar b{color:#ff5c93;font-weight:600;letter-spacing:.02em}
#obz-bar a,#obz-bar button{color:#f4f4f8;background:none;border:0;padding:0;font:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px;text-decoration-color:#5a4a6a}
#obz-bar a:hover,#obz-bar button:hover{text-decoration-color:#ff5c93}
#obz-bar .dim{color:#8b8299}
@media (max-width:640px){#obz-bar .wide{display:none}}
/* The dashboard fills the screen; leave room for the bar. */
body.obz-demo #root{height:calc(100% - ${BAR}px)}
`;

function style() {
  if (document.getElementById('obz-demo-css')) return;
  const s = document.createElement('style');
  s.id = 'obz-demo-css';
  s.textContent = css;
  document.head.appendChild(s);
}

export function showLoader() {
  style();
  const el = document.createElement('div');
  el.id = 'obz-loader';
  el.innerHTML = `<div class="box">${MARK}<h1>ob<b>z</b>erver</h1><p>Live demo. Everything runs in your browser: the server, its database and a day of telemetry from a small online shop.</p><div class="track"><div class="fill"></div></div><div class="label">Starting…</div></div>`;
  document.body.appendChild(el);
  const fill = el.querySelector<HTMLElement>('.fill')!;
  const label = el.querySelector<HTMLElement>('.label')!;
  return {
    progress(f: number, text: string) { fill.style.width = `${Math.round(f * 100)}%`; label.textContent = text; },
    done() { el.style.opacity = '0'; setTimeout(() => el.remove(), 400); },
    fail(msg: string) { label.innerHTML = `<span class="err">The demo couldn't start: ${msg.replace(/</g, '&lt;')}</span><br>It needs a browser with Service Workers and WebAssembly.`; },
  };
}

export function showBadge() {
  style();
  document.body.classList.add('obz-demo');
  const el = document.createElement('div');
  el.id = 'obz-bar';
  el.innerHTML = `<b>DEMO</b><span class="wide dim">Generated telemetry, running in your browser. Change anything; reload to start over.</span>`
    + `<button type="button" data-reset>Reset</button><span class="dim">·</span><a href="${REPO}#quick-start" target="_blank" rel="noopener">Run it on your app</a><span class="dim">·</span><a href="${REPO}" target="_blank" rel="noopener">GitHub</a>`;
  el.querySelector('[data-reset]')!.addEventListener('click', () => {
    try { localStorage.clear(); sessionStorage.clear(); } catch { /* private mode */ }
    location.href = import.meta.env.BASE_URL;
  });
  document.body.appendChild(el);
}
