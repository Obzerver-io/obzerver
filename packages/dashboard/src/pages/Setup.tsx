// Setup (0.22.1): connecting an app, on its own page (it used to open Settings). Pick a language and a framework, copy
// the environment and the code, and watch for the app's first data. Node apps use the Obzerver SDK; every other
// language (and Next.js) reports through the official OpenTelemetry SDKs over OTLP/HTTP.
import { FEATURES, available } from '../features';
import { useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plug, KeyRound, CircleCheck, Loader2, BookOpen, Sparkles } from 'lucide-react';
import { SetupCheckQuestion } from './Vulnerabilities';
import { NewKeyBanner, type KeyInfo } from '../components/Keys';
import { api, useApi, serverOrigin } from '../lib/api';
import { Can } from '../lib/auth';
import { useLinkQS, useWin } from '../lib/ctx';
import { Card, Spinner, ErrorBox, PageHeader, CopyButton, Seg, Ago } from '../components/ui';

const DOCS = 'https://github.com/kfiross/obzerver/blob/main';

export type Lang = 'node' | 'python' | 'dotnet' | 'java' | 'go' | 'nextjs' | 'otel';
interface Framework { id: string; label: string }
const LANGS: Array<{ id: Lang; label: string; frameworks: Framework[] }> = [
  { id: 'node', label: 'Node.js', frameworks: [{ id: 'express', label: 'Express' }, { id: 'fastify', label: 'Fastify' }, { id: 'zero', label: 'Zero-code' }] },
  { id: 'python', label: 'Python', frameworks: [{ id: 'fastapi', label: 'FastAPI' }, { id: 'flask', label: 'Flask' }, { id: 'django', label: 'Django' }] },
  { id: 'dotnet', label: '.NET', frameworks: [{ id: 'aspnet', label: 'ASP.NET Core' }] },
  { id: 'java', label: 'Java', frameworks: [{ id: 'agent', label: 'Spring Boot and others (agent)' }] },
  { id: 'go', label: 'Go', frameworks: [{ id: 'nethttp', label: 'net/http' }] },
  { id: 'nextjs', label: 'Next.js', frameworks: [{ id: 'next', label: 'Self-hosted' }, { id: 'vercel', label: 'On Vercel (@vercel/otel)' }] },
  { id: 'otel', label: 'Other (OpenTelemetry)', frameworks: [{ id: 'any', label: 'Any OTLP exporter' }] },
];

interface Step { title: string; code: string }
interface Recipe {
  steps: Step[];
  /** What is picked up with no code. */
  traced: ReactNode;
  guide?: { href: string; label: string };
  /** Checked against Obzerver (in tests or by hand), or only per the language's OpenTelemetry docs. */
  tested: boolean;
}

const m = (s: string) => <span className="mono">{s}</span>;

function recipe(lang: Lang, fw: string, key: string, endpoint: string): Recipe {
  const obz = `OBZERVER_KEY=${key}\nOBZERVER_ENDPOINT=${endpoint}\nOBZERVER_SERVICE=my-api`;
  const otel = `OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_HEADERS=x-obzerver-key=${key}\nOTEL_SERVICE_NAME=my-api\nOTEL_RESOURCE_ATTRIBUTES=service.version=1.0.0,deployment.environment.name=production`;
  const env: Step = { title: 'Environment', code: lang === 'node' || (lang === 'nextjs' && fw !== 'vercel') ? obz : otel };
  const otelTraced = <>Requests (by route), outbound calls, database queries, errors with their stack traces, and logs, from the official OpenTelemetry instrumentation. Your own counters and histograms become custom metrics.</>;
  // 0.33.4: OpenTelemetry doesn't say which packages an app uses; its build can.
  const sbom: Step = { title: 'Known vulnerabilities (optional, in CI)', code: `# After the build, for each version you deploy. $VERSION = service.version above.
syft "$IMAGE" -o cyclonedx-json > sbom.json     # without an image: syft dir:. -o cyclonedx-json
curl --fail-with-body "${endpoint}/v1/sbom?service=my-api&version=$VERSION" \\
  -H "x-obzerver-key: $OBZERVER_KEY" --data-binary @sbom.json` };
  const readme = { href: `${DOCS}/README.md#any-language-opentelemetry`, label: 'OpenTelemetry guide' };
  if (lang === 'node') {
    const traced = <>Every HTTP request (route templates, middleware and handler timings), thrown and {m('next(err)')} errors with source lines, console/pino logs, {m('pg')}, {m('mysql2')}, {m('mssql')}/{m('tedious')}, {m('ioredis')}, MongoDB, Prisma, tRPC procedures by name, BullMQ workers, {m('node-cron')} jobs, outbound {m('http')}/{m('fetch')} with {m('traceparent')} propagation, CPU/memory/event loop/GC, and every method of classes in {m('*.service.ts')} / {m('*.repository.ts')} files. Add other classes with {m('instrument(MyClass)')}, background functions with {m("job('name', fn)")}, and business numbers with {m('metrics.counter()')}.</>;
    const guide = { href: `${DOCS}/README.md`, label: 'Node SDK guide' };
    if (fw === 'zero') return { tested: true, traced, guide, steps: [{ title: 'Install', code: 'npm i @obzerver/node' }, env, { title: 'Run (no code changes)', code: `node --import @obzerver/node/register server.ts\n\n# compiled or CommonJS apps\nnode -r @obzerver/node/register dist/server.js` }] };
    if (fw === 'fastify') return { tested: true, traced, guide, steps: [{ title: 'Install', code: 'npm i @obzerver/node' }, env, { title: 'Initialise the SDK first', code: `// instrument.ts: loaded first with  node --import ./instrument.ts server.ts
import { init } from '@obzerver/node';
init({ serviceId: 'billing' });

// server.ts
import Fastify from 'fastify';
import { pino } from '@obzerver/node';

const app = Fastify({ logger: { ...pino() } }); // optional: forward Fastify's logs
// Instances are picked up automatically via diagnostics_channel.
app.get('/invoices/:id', async (req) => invoices.find(req.params.id));
await app.listen({ port: 3001 });` }] };
    return { tested: true, traced, guide, steps: [{ title: 'Install', code: 'npm i @obzerver/node' }, env, { title: 'Initialise the SDK first', code: `// instrument.ts: loaded first with  node --import ./instrument.ts server.ts
import { init } from '@obzerver/node';
import type { Request } from 'express';

init({
  serviceId: 'shop-api',                 // or OBZERVER_SERVICE
  // release version is inferred from CI or .git; set serviceVersion to override
  http: { getUserId: (req: Request & { user?: { id: string } }) => req.user?.id },
});

// server.ts: your app, unchanged
import express from 'express';
const app = express();
app.get('/orders/:id', async (req, res) => {
  res.json(await orders.findById(req.params.id)); // pg/mysql2/redis queries are traced
});
app.listen(3000);` }] };
  }
  if (lang === 'python') {
    const run = fw === 'flask' ? 'opentelemetry-instrument flask run' : fw === 'django' ? '# Django: --noreload, so the instrumented process is the one serving\nDJANGO_SETTINGS_MODULE=mysite.settings opentelemetry-instrument python manage.py runserver --noreload' : 'opentelemetry-instrument uvicorn main:app';
    return { tested: fw === 'fastapi', traced: otelTraced, guide: readme, steps: [
      { title: 'Install', code: 'pip install opentelemetry-distro opentelemetry-exporter-otlp\nopentelemetry-bootstrap -a install   # adds the instrumentation for the libraries you use' },
      env, { title: 'Run (no code changes)', code: `export OTEL_SEMCONV_STABILITY_OPT_IN=http   # sends the visitor's address, so password guessing can be seen\n${run}` }, sbom,
    ] };
  }
  if (lang === 'dotnet') {
    return { tested: false, traced: <>{otelTraced} With the {m('System.Runtime')} meter, the Runtime page: CPU, memory, GC and the thread pool.</>, guide: { href: `${DOCS}/docs/dotnet.md`, label: '.NET guide (pool waits, users, SQL Server session IDs)' }, steps: [
      { title: 'Install', code: `dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
dotnet add package OpenTelemetry.Instrumentation.AspNetCore
dotnet add package OpenTelemetry.Instrumentation.Http
dotnet add package OpenTelemetry.Instrumentation.SqlClient` },
      env,
      { title: 'Program.cs', code: `builder.Services.AddOpenTelemetry()
    .WithTracing(t => t.AddAspNetCoreInstrumentation().AddHttpClientInstrumentation()
        .AddSqlClientInstrumentation().AddOtlpExporter())
    .WithMetrics(m => m.AddMeter("System.Runtime").AddOtlpExporter());
builder.Logging.AddOpenTelemetry(l => { l.IncludeFormattedMessage = true; l.AddOtlpExporter(); });` }, sbom,
    ] };
  }
  if (lang === 'java') {
    return { tested: false, traced: otelTraced, guide: readme, steps: [
      { title: 'Download the agent', code: 'curl -LO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar' },
      env, { title: 'Run (no code changes)', code: 'java -javaagent:./opentelemetry-javaagent.jar -jar app.jar' }, sbom,
    ] };
  }
  if (lang === 'go') {
    return { tested: false, traced: <>Requests through the wrapped handler, and whatever else you instrument (OpenTelemetry's contrib packages cover database/sql, gRPC and more).</>, guide: readme, steps: [
      { title: 'Install', code: 'go get go.opentelemetry.io/otel go.opentelemetry.io/otel/sdk \\\n  go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp \\\n  go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp' },
      env,
      { title: 'main.go', code: `// The exporter reads OTEL_EXPORTER_OTLP_ENDPOINT and _HEADERS from the environment.
exp, err := otlptracehttp.New(ctx)
if err != nil { log.Fatal(err) }
tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exp))
defer tp.Shutdown(ctx)
otel.SetTracerProvider(tp)
otel.SetTextMapPropagator(propagation.TraceContext{})

http.ListenAndServe(":8080", otelhttp.NewHandler(mux, "server"))` }, sbom,
    ] };
  }
  if (lang === 'nextjs' && fw !== 'vercel') {
    // 0.32.0: @obzerver/next, the Node SDK in Next.js's Node.js runtime (next start, standalone, Docker).
    return { tested: true, traced: <>Pages and route handlers by their route ({m('GET /orders/[id]')}, not the URL), server actions by name ({m('ACTION createOrder')}, not {m('POST /checkout')}), tRPC procedures by name ({m('QUERY user.byId')}, not {m('GET /api/trpc/[trpc]')}), middleware as a step of each request, errors Next.js catches while rendering with the line in your source, and everything the Node SDK records: database queries (Prisma, {m('pg')}, Drizzle…), outbound {m('fetch')}, logs, CPU and memory. Not covered: the Edge runtime; for apps hosted on Vercel, use the <b>On Vercel</b> tab.</>, guide: { href: `${DOCS}/docs/nextjs.md`, label: 'Next.js guide' }, steps: [
      { title: 'Install', code: 'npm i @obzerver/node @obzerver/next' },
      { title: 'Environment (server-only)', code: `# .env.local, or your host's environment. Never prefix these with NEXT_PUBLIC_:
# the key must stay on the server.
${obz}` },
      { title: 'instrumentation.ts (in the project root, or in src/ if your app is there)', code: `// Next.js loads this file once, when the server starts.
//  - register starts Obzerver in the Node.js runtime (on the Edge runtime it does nothing).
//  - onRequestError reports the errors Next.js catches in pages, route handlers and server
//    actions, with their route and the line in your source.
export { register, onRequestError } from '@obzerver/next';

// Already have a register()? Call Obzerver's first inside it:
//   import { register as startObzerver } from '@obzerver/next';
//   export async function register() {
//     startObzerver({ serviceId: 'storefront' });
//     // ...your own setup
//   }
//   export { onRequestError } from '@obzerver/next';` },
      { title: 'next.config.ts', code: `import type { NextConfig } from 'next';
import { withObzerver } from '@obzerver/next';

const nextConfig: NextConfig = {
  // your config, unchanged
};

// withObzerver keeps the SDK out of Next.js's server bundle (it has to load as a package
// to trace Prisma, pg, fetch…) and turns on server source maps, so errors point at your
// files instead of .next/.
export default withObzerver(nextConfig);` },
      { title: 'Who the user is (optional)', code: `// In a server action, route handler or page, once you know who is signed in:
import { setUser, setTenant } from '@obzerver/node';

const session = await auth();
if (session) {
  setUser(session.user.id);          // Users page, "users affected" on errors
  setTenant(session.user.orgId);     // multi-tenant apps: per-customer views
}` },
      { title: 'Build and run', code: `next build && next start

# output: 'standalone' (and Docker):
node .next/standalone/server.js

# Requests appear under their routes within a few seconds:
#   GET /orders/[id]   GET /api/hello   ACTION createOrder` },
    ] };
  }
  if (lang === 'nextjs') {
    return { tested: true, traced: <>Route handlers, server components and pages, {m('fetch')} calls, and errors, self-hosted or on Vercel.</>, guide: readme, steps: [
      { title: 'Install', code: 'npm i @vercel/otel @opentelemetry/api' }, env,
      { title: 'instrumentation.ts (project root)', code: `import { registerOTel } from '@vercel/otel';\nexport function register() { registerOTel({ serviceName: 'storefront' }); }` },
    ] };
  }
  return { tested: false, traced: otelTraced, guide: readme, steps: [
    env, { title: 'Point your exporter at Obzerver', code: `# Any OpenTelemetry SDK with the OTLP/HTTP exporter (protobuf or JSON):
#   ${endpoint}/v1/traces   ${endpoint}/v1/logs   ${endpoint}/v1/metrics
# with the header  x-obzerver-key: ${key}` },
  ] };
}

/**
 * 0.25.2: the same steps as a prompt for a coding agent (Claude Code, Cursor, Copilot…): paste it in the app's repo and
 * the agent installs, configures and checks it. A key created here, just now, goes in; an existing one can't be shown
 * (keys are stored as hashes), so the agent is told to ask for it rather than make one up.
 */
export function aiPrompt(o: { lang: string; framework: string; steps: Step[]; endpoint: string; key: string; keyPrefix: string | null; guide?: string }): string {
  const haveKey = !o.key.startsWith('<');
  const lines = [
    `Connect this ${o.framework === o.lang ? o.lang : `${o.lang} (${o.framework})`} app to Obzerver, our observability server, by following the steps below.`,
    'Do not change the application\'s own logic: only install, configure and wire up what the steps say.',
    '',
    `Obzerver server: ${o.endpoint}`,
    haveKey
      ? `Ingest key: ${o.key}`
      : `Ingest key: ask me for it${o.keyPrefix ? ` (it starts with ${o.keyPrefix}…)` : ''}. Never invent one, and use the placeholder <your-ingest-key> until I give it.`,
    'Service name: use the app\'s own name (package.json, project file or folder name) instead of the "my-api" in the examples.',
    '',
    'Steps:',
    ...o.steps.flatMap((s, i) => [`${i + 1}. ${s.title}`, '```', s.code, '```']),
    '',
    'Rules:',
    '- Put the environment variables where this project already keeps its configuration (.env, appsettings, the Dockerfile or the deployment\'s settings). If you use a .env file, make sure it is git-ignored.',
    '- Never commit the ingest key.',
    '- Keep the instrumentation loading before the app\'s own code, as the steps show.',
    '- The code in the steps is an example: apply it to this app\'s real entry file and startup command. Don\'t add the example routes or handlers.',
    '',
    `Check it worked: start the app, send it one request, and tell me to look at ${o.endpoint}/setup, where the app should show under "Data is arriving" within a few seconds.`,
    ...(o.guide ? ['', `Full guide: ${o.guide}`] : []),
  ];
  return lines.join('\n');
}

/**
 * Pick a language and framework, and copy what it takes. Used by the Setup page and the empty Overview. With `inUrl`
 * (0.32.6, the Setup page) the choice lives in the address, ?lang=python&framework=django, so a link opens the same
 * steps and Back goes to the previous choice; the first language and its first framework leave the address alone.
 */
export function SetupSnippets({ initial = 'node', initialFramework, title = 'Connect an app', inUrl = false }: { initial?: Lang; initialFramework?: string; title?: string; inUrl?: boolean } = {}) {
  const { data, reload } = useApi<any>('/api/settings');
  const [sp, setSp] = useSearchParams();
  const [ownLang, setOwnLang] = useState<Lang>(initial);
  const [fws, setFws] = useState<Partial<Record<Lang, string>>>(initialFramework ? { [initial]: initialFramework } : {});
  const asked = LANGS.find((x) => x.id === sp.get('lang'));
  const lang: Lang = inUrl ? asked?.id ?? initial : ownLang;
  const askedFw = inUrl && sp.get('framework');
  const setLang = (id: Lang) => {
    if (!inUrl) return setOwnLang(id);
    setSp((prev) => { const n = new URLSearchParams(prev); if (id === initial) n.delete('lang'); else n.set('lang', id); n.delete('framework'); const f = fws[id]; if (f && f !== LANGS.find((x) => x.id === id)!.frameworks[0].id) n.set('framework', f); return n; }, { replace: false });
  };
  const setFw = (v: string) => {
    setFws((o) => ({ ...o, [lang]: v }));
    if (inUrl) setSp((prev) => { const n = new URLSearchParams(prev); if (v === L.frameworks[0].id) n.delete('framework'); else n.set('framework', v); return n; }, { replace: false });
  };
  // Keys are stored as hashes, so the snippet can only show one that was created here, just now.
  const [fresh, setFresh] = useState<{ key: string; info: KeyInfo } | null>(null);
  const existing = (data?.keys as KeyInfo[] | undefined)?.find((k) => k.kind === 'ingest' && !k.revoked && !k.expired);
  const key = fresh?.key || '<your-ingest-key>';
  const endpoint = serverOrigin(data?.endpoint);
  const L = LANGS.find((x) => x.id === lang)!;
  // In the address, what it says (an unknown framework = the first); otherwise the one last picked for this language.
  const fw = (inUrl ? L.frameworks.find((f) => f.id === askedFw)?.id : fws[lang]) ?? L.frameworks[0].id;
  const r = recipe(lang, fw, key, endpoint);
  // A link with a language or framework that isn't there (?lang=nope) falls back to the default, and so does the
  // address: the unknown values are dropped in place (no new history entry), so what it says is what the page shows.
  const badLang = inUrl && sp.has('lang') && (!asked || asked.id === initial);
  const badFw = inUrl && sp.has('framework') && (badLang || !L.frameworks.some((f) => f.id === askedFw) || askedFw === L.frameworks[0].id);
  useEffect(() => {
    if (!badLang && !badFw) return;
    setSp((prev) => { const n = new URLSearchParams(prev); if (badLang) n.delete('lang'); if (badFw) n.delete('framework'); return n; }, { replace: true });
  }, [badLang, badFw, setSp]);
  return (
    <Card title={title} right={(
      <span title="Paste it into Claude Code, Cursor, Copilot or any coding agent, in your app's repository">
        <CopyButton className="btn btn-primary h-7" label="Copy prompt for AI"
          icon={<Sparkles size={13} />}
          text={() => aiPrompt({ lang: L.label, framework: L.frameworks.find((f) => f.id === fw)?.label ?? fw, steps: r.steps, endpoint, key, keyPrefix: existing?.prefix ?? null, guide: r.guide?.href })} />
      </span>
    )}>
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="seg">
            {LANGS.map((x) => <button key={x.id} className={lang === x.id ? 'on' : ''} onClick={() => setLang(x.id)}>{x.label}</button>)}
          </div>
          {L.frameworks.length > 1 && <Seg value={fw} onChange={setFw} options={L.frameworks} />}
        </div>
        {!fresh && (
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink2">
            <KeyRound size={14} className="text-mute" />
            {existing ? <>Use your ingest key (starts with <span className="mono">{existing.prefix}…</span>), or</> : <>You need an ingest key:</>}
            <Can perm="keys.manage"><button className="btn h-7" onClick={async () => { setFresh(await api('/api/keys', { method: 'POST', json: { name: 'setup', kind: 'ingest' } })); reload(); }}>Create a new key</button></Can>
          </div>
        )}
        {fresh && <NewKeyBanner k={fresh} endpoint={endpoint} />}
        {lang === 'node' && <InitCommand endpoint={endpoint} freshKey={fresh?.key} />}
        {r.steps.map((s, i) => (
          <div key={s.title}>
            <div className="flex items-center justify-between mb-1"><span className="text-ink2 text-[12px]">{i + 1}. {s.title}</span><CopyButton text={s.code} className="btn h-6 text-[11px]" /></div>
            <div className="code">{s.code}</div>
          </div>
        ))}
        <div className="text-mute text-[12px] leading-relaxed"><span className="text-ink2">Traced automatically:</span> {r.traced}</div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
          {r.guide && <a className="link inline-flex items-center gap-1.5" href={r.guide.href} target="_blank" rel="noreferrer"><BookOpen size={13} />{r.guide.label}</a>}
          {!r.tested && <span className="text-mute">Not yet tried with Obzerver: it follows the language's OpenTelemetry docs, and anything that speaks OTLP/HTTP works.</span>}
        </div>
      </div>
    </Card>
  );
}

/**
 * 0.32.6. Node.js in one command: `npx @obzerver/node init` (the SDK's own CLI, since 0.19) installs the package, adds the
 * register import as the entry file's first line and writes .env. `--key` only when a key was just created here: keys
 * are stored as hashes, so an older one can't be put in a command.
 */
function InitCommand({ endpoint, freshKey }: { endpoint: string; freshKey?: string }) {
  const cmd = `npx @obzerver/node init${freshKey ? ` --key ${freshKey}` : ''} --url ${endpoint}`;
  return (
    <div className="rounded-md border border-line px-3 py-2.5 flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <span className="text-ink text-[12.5px] font-medium">Quickest: one command, in your app's folder</span>
        <CopyButton text={cmd} className="btn h-6 text-[11px]" />
      </div>
      <div className="code">{cmd}</div>
      <div className="text-mute text-[12px] leading-relaxed">
        Installs @obzerver/node, adds one import line as the first line of your entry file (so it isn't zero-code), and writes the settings to <span className="mono">.env</span>, which it keeps out of git. Safe to run again.
        {!freshKey && <> Without a new key, add <span className="mono">OBZERVER_KEY</span> to <span className="mono">.env</span> yourself.</>}
        {' '}Or step by step:
      </div>
    </div>
  );
}

/** Turns green when an app reports: the newest apps first, and how long ago each was heard from. */
function FirstData() {
  const [apps, setApps] = useState<Array<{ id: string; lastSeen: number; frameworks: string[] }> | null>(null);
  useEffect(() => {
    let on = true;
    const load = () => api<{ services: Array<{ id: string; lastSeen: number; frameworks: string[] }> }>('/api/meta').then((x) => on && setApps(x.services ?? [])).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => { on = false; clearInterval(t); };
  }, []);
  if (!apps) return null;
  const recent = [...apps].sort((a, b) => b.lastSeen - a.lastSeen);
  const live = recent.filter((a) => Date.now() - a.lastSeen < 5 * 60000);
  return (
    <Card pad={false}>
      <div className="px-3.5 py-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        {live.length ? (
          <span className="inline-flex items-center gap-2"><CircleCheck size={15} style={{ color: '#5fd38a' }} /><b className="text-ink">Data is arriving</b></span>
        ) : (
          <span className="inline-flex items-center gap-2 text-ink2"><Loader2 size={15} className="animate-spin text-mute" />Waiting for the first data from your app… (start it with the settings below)</span>
        )}
        {recent.slice(0, 6).map((a) => (
          <span key={a.id} className="inline-flex items-center gap-1.5 text-[12.5px]">
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: Date.now() - a.lastSeen < 5 * 60000 ? '#0ca30c' : '#55556a' }} />
            <span className="mono text-ink">{a.id}</span><span className="text-mute"><Ago ts={a.lastSeen} /></span>
          </span>
        ))}
      </div>
    </Card>
  );
}

export default function SetupPage() {
  const link = useLinkQS();
  const win = useWin();
  const { data, error } = useApi<any>('/api/settings');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Spinner />;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader icon={<Plug size={18} className="text-brand" />} title="Connect an app"
        sub={<>Apps send to <span className="mono">{serverOrigin(data.endpoint)}</span>{!data.endpoint ? <> (the address this page is open at; set <span className="mono">OBZERVER_PUBLIC_URL</span> if apps reach it at another one)</> : null}</>} />
      <FirstData />
      <SetupCheckQuestion />
      <SetupSnippets title="Your language and framework" inUrl />
      {/* Features (0.24.0): how to start with each, used or not. */}
      {FEATURES.filter((f) => available(win.meta, f)).map((f) => f.setupCard).filter(Boolean).map((C, i) => { const Card = C!; return <Card key={i} />; })}
    </div>
  );
}
