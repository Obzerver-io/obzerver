# LLM calls

Obzerver records every call your app makes to a large language model. For each call you see what was asked, what came back, how long it took and what it cost, inside the trace of the request or job that made it.

![An LLM call in the waterfall](screenshots/llm-call.png)

## Node.js: nothing to set up

`@obzerver/node` (0.23.0 or later) catches LLM calls made with `fetch`, so these work as they are:

| Library | Calls caught |
| --- | --- |
| `openai` (and anything OpenAI-compatible: Azure OpenAI, Groq, Mistral, DeepSeek, xAI, OpenRouter, Together, Fireworks, Ollama, vLLM, LM Studio) | Chat Completions, Responses, Completions, Embeddings |
| `@anthropic-ai/sdk` (and Bedrock or Vertex endpoints that take the same API) | Messages |
| `@google/genai`, `@google/generative-ai` | `generateContent`, `streamGenerateContent`, `embedContent` |
| Vercel AI SDK (`ai` with `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`) | `generateText`, `streamText`, `generateObject`, `embed`… through the provider's API |

Streaming responses are read as they pass through: your code gets the same stream, at the same speed, and Obzerver records the time to the first token.

### What is recorded

Each call becomes an **LLM span** in the waterfall:

- model asked for, and the model that answered
- provider, API, whether it was streamed
- the conversation: system, user, assistant and tool messages, with the tools the model called and their arguments
- the response, and why it stopped (`end_turn`, `tool_use`, `length`…)
- settings: temperature, max tokens, top-p, tool choice, the names of the tools offered
- tokens: input (of which read from cache, written to cache), output (of which reasoning)
- **cost** in USD, latency and **time to first token**
- errors, such as a 429 from the provider

When the response carries no token counts (some OpenAI-compatible servers, or a stream that was cut off), they are estimated and marked as estimated.

A **usage record** goes to the server for every call, including calls in requests that were not sampled. Costs and counts are complete even when traces are sampled.

A request's page shows what it spent on LLM calls: cost, calls, tokens in and out, and time, by model.

### Content and secrets

API keys, passwords, tokens and other secrets in prompts and responses are replaced with `[REDACTED]` before they leave your process, using the same rules as logs. The server checks again as a safety net. Each message is clipped, and a very long conversation keeps its start and its end, with a note where messages were left out.

To keep prompts and responses out of Obzerver altogether, while still recording models, tokens, cost and timing:

```ts
import { init } from '@obzerver/node';
init({ llm: { captureContent: false } });
```

or set `OBZERVER_LLM_CONTENT=false`.

| Option | Default | |
| --- | --- | --- |
| `llm.captureContent` | `true` (`OBZERVER_LLM_CONTENT`) | Record the conversation and the response |
| `llm.maxContentChars` | `32000` | Characters of conversation kept per call, at least 1000 |
| `instrument.llm` | `true` | Set to `false` to stop recording LLM calls |

## Other languages: OpenTelemetry `gen_ai`

Spans that follow OpenTelemetry's [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) become LLM spans. For example:

- Python: `opentelemetry-instrumentation-openai-v2`, OpenLLMetry
- .NET: `Azure.AI.OpenAI` and `Microsoft.Extensions.AI` with their activity sources enabled
- Java: Spring AI

Obzerver reads these attributes:

- `gen_ai.operation.name`, `gen_ai.provider.name` (or `gen_ai.system`)
- `gen_ai.request.model`, `gen_ai.response.model`
- `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`, plus the cache-read and cache-creation counts
- `gen_ai.response.finish_reasons`
- the request settings
- `gen_ai.input.messages`, `gen_ai.output.messages` and `gen_ai.system_instructions`, when the instrumentation records content

Their usage is kept and priced the same way.

## Prices

Costs use prices built into the server, in USD per million tokens, for:

- Anthropic: Claude Fable, Mythos, Opus, Sonnet and Haiku
- OpenAI: the GPT-5 and GPT-4.1 families, o-series and embeddings
- Google: Gemini 3 and 2.5, and embeddings

Prices are as of 2026-12-06. They include cache reads, cache writes and the higher rate above long-context thresholds. A dated or prefixed model name, such as `claude-sonnet-5-5-20261001`, `models/gemini-3-pro` or `us.anthropic.…`, is priced as its model.

A model with no known price shows its tokens with the cost left empty (never $0), and the request's total says how many calls were unpriced.

To add a price, or to override one (for a negotiated rate or a fine-tuned model):

```sh
curl -X PUT http://localhost:4319/api/llm/prices -H 'content-type: application/json' \
  -d '{"my-finetune": {"input": 3, "output": 12}, "gpt-5.5": {"input": 4, "output": 24, "cacheRead": 0.4}}'
```

`cacheRead`, `cacheWrite` and `long` are optional. Calls stored before a change keep the cost they were given. Settings gets a page for this in 0.23.1.

## MCP and API

- **MCP:** `llm_usage` gives calls, failures, provider 429s, tokens and cost, by model or by operation. It can also list single calls (the slowest, the most expensive, the failed) with the request that made each. Ask Obzeri uses it too.
- **API:**
  - `GET /api/executions/:id/llm`
  - `GET /api/llm/usage?by=model|operation`
  - `GET /api/llm/calls?sort=recent|slow|cost|failed`
  - `GET /api/llm/prices` and `PUT /api/llm/prices`

## Coming next

- **0.23.1:** an AI section with an LLM calls page, a Models page, and prices in Settings.
- **0.23.2:** cost per user, tenant and route, tied to Usage budgets, and secret-leak reports from prompts.
- **0.23.3:** alerts on cost spikes, error rates, 429s and slow first tokens, and LLM SLOs.
