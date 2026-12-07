![Obzerver: know your app is healthy. Zero-config observability for Express and Fastify.](https://raw.githubusercontent.com/kfiross/obzerver/main/docs/brand/obzerver-banner.png)

# @obzerver/plugin-llm

LLM calls for [`@obzerver/node`](https://www.npmjs.com/package/@obzerver/node). Every call your app makes to **OpenAI, Anthropic, Google Gemini**, the **Vercel AI SDK** or an OpenAI-compatible API (Azure OpenAI, Groq, Mistral, OpenRouter, Ollama…) shows in the trace of the request that made it, with:

- the conversation (system, user, assistant and tool messages) and the tools it called, with secrets masked before they leave your process
- input, cached and output tokens, **cost**, latency and **time to first token**, streamed or not
- who it was for (the request's user and tenant)
- secrets sent to the provider, reported as leaks
- personal data (emails, phone numbers, cards, IBANs, SSNs, IP addresses) scrubbed out before anything leaves your process (0.25.1)
- **AWS Bedrock** (`Converse`, `ConverseStream`, `InvokeModel` and its stream), and the steps of **agent frameworks** as spans with their model calls under them: the **OpenAI Agents SDK** and **LangChain.js** with no set-up, **Mastra** with `obzerverExporter()` in its observability config (0.25.1)

The [Obzerver server](https://www.npmjs.com/package/@obzerver/server) adds up cost per request, model, tenant and user, with budgets, alerts and SLOs.

```bash
npm i @obzerver/node @obzerver/plugin-llm
```

Nothing else: `@obzerver/node` loads installed plugins on its own. Keep both on the same version.

To pass options:

```ts
import { init } from '@obzerver/node';
import llm from '@obzerver/plugin-llm';

init({ plugins: [llm({ captureContent: false, maxContentChars: 32000, detectSecrets: true })] });
```

| Option | Default | |
| --- | --- | --- |
| `captureContent` | `true` (`OBZERVER_LLM_CONTENT`) | Keep the conversation with each call. Off: models, tokens, cost and timing only |
| `maxContentChars` | `32000` | Characters of conversation kept per call (at least 1000) |
| `detectSecrets` | `true` | Report secrets found in prompts and responses to Secret leaks |
| `integrations` | `true` | Bedrock, the OpenAI Agents SDK and LangChain.js, set up when the app uses them |

Scrubbing personal data is an SDK option: `init({ llm: { scrub: { pii: ['email'] } } })`, or `scrub: false`.

Mastra:

```ts
import { Observability } from '@mastra/observability';
import { obzerverExporter } from '@obzerver/plugin-llm';

new Mastra({ agents, observability: new Observability({ configs: { obzerver: { serviceName: 'my-app', exporters: [obzerverExporter()] } } }) });
```

Docs: [LLM calls](https://github.com/kfiross/obzerver/blob/main/docs/llm.md) · [Plugins](https://github.com/kfiross/obzerver/blob/main/docs/plugins.md)
