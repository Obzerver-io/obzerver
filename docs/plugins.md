# Plugins

Some of what Obzerver records is only useful to some apps: an app that never calls an LLM has no use for LLM capture.
That part ships as **plugins**, packages installed next to `@obzerver/node`:

| Plugin | Records |
| --- | --- |
| [`@obzerver/plugin-llm`](llm.md) | LLM calls: OpenAI, Anthropic, Google Gemini, the Vercel AI SDK and OpenAI-compatible APIs, with conversations, tokens, cost and time to first token |

## Installing

```bash
npm i @obzerver/plugin-llm
```

Nothing else. At start, `@obzerver/node` loads every installed `@obzerver/plugin-*` package it finds, looking from
the app's folder up, the way `require` does. Plugins are released with the SDK, so keep both on the same version
(`@obzerver/node@0.25.x` with `@obzerver/plugin-llm@0.25.x`). If they differ, the SDK says so once at start.

To pass a plugin options, list it yourself. A plugin you list wins over the same one found installed:

```ts
import { init } from '@obzerver/node';
import llm from '@obzerver/plugin-llm';

init({ plugins: [llm({ captureContent: false })] });
```

`plugins: false` loads no installed plugin. With `debug: true`, the SDK logs each plugin it loads and where it came from.

## What a plugin can do

A plugin is an object `{ name, version, setup(api) }`. In `setup`, it gets a small API, and nothing else of the SDK:

| | |
| --- | --- |
| `api.current()` | The request or job the code runs in (trace id, name, user, tenant), or `null` |
| `api.startSpan(name, kind, attrs, parent?)` / `api.within(span, fn)` / `api.currentSpan()` | A span under the current one (0.25.1: or under a given open span, for frameworks that report steps from callbacks), and running code inside it |
| `api.send(kind, record)` | A record for the server, batched, retried and spooled with everything else |
| `api.redactor` / `api.scrubber` / `api.reportSecrets(...)` | Masking secrets; 0.25.1: also taking personal data out, per the app's `llm.scrub`; reporting secrets to Secret leaks |
| `api.onFetch(hook)` | Seeing each `fetch` the app makes first, and taking it over when it is the plugin's |
| `api.onModule(name, patch, { esm })` | 0.25.1: patching a package when the app loads it, by `require` or `import` (an import is served from the same CommonJS copy, so one patch covers both) |
| `api.cwd` | 0.25.1: the app's folder, to load what the app has installed |
| `api.options`, `api.debug`, `api.log` | The SDK's options, and logging |

Because plugins see only this API, the SDK can change inside without breaking them. In 0.24 the API is used by
Obzerver's own plugins. It will be opened to plugins from anyone once a second plugin has used it.

## On the server and in the dashboard

Plugins only change what your app sends. The server and the dashboard already know every feature. A feature appears
once a project uses it: **LLM calls** joins the sidebar with the first call, and **SQL Server** once a server is
added. Until then, **Connect an app** says how to start.

## Moving from 0.23 or 0.24

In 0.23, LLM calls were recorded by `@obzerver/node` itself, and 0.24 still had a copy built in. **Since 0.25.0 they are
recorded only by `@obzerver/plugin-llm`**: without it, no LLM calls are recorded. Install it next to the SDK:

```bash
npm i @obzerver/node@latest @obzerver/plugin-llm@latest
```

If your app has `openai`, `@anthropic-ai/sdk`, `@google/genai` or `ai` installed but not the plugin, the SDK says once at start:

```
[obzerver] found openai but not @obzerver/plugin-llm, so LLM calls aren't recorded. To record them: npm i @obzerver/plugin-llm
```

Your options (`llm: { captureContent, maxContentChars, detectSecrets }`, `instrument.llm`) work unchanged with the plugin.
Nothing changes on the server: calls already recorded stay.
