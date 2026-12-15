# LLM calls

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **Since 0.28.1:** tracing every LLM call with its estimated cost, and alerts on it, are free; provider billing sync (billed vs estimated) and budgets are Obzerver Plus. [Free vs Plus](plus.md).

Obzerver records every call your app makes to a large language model. For each call you see what was asked, what came back, how long it took and what it cost, inside the trace of the request or job that made it.

![An LLM call in the waterfall](screenshots/llm-call.png)

## Node.js: one package

```bash
npm i @obzerver/plugin-llm
```

The [plugin](plugins.md) loads on its own next to `@obzerver/node`, on the same version. Since 0.25.0 it is the only way to record LLM calls from Node.js: `@obzerver/node` has no LLM code of its own, and tells you once if it finds an LLM SDK without the plugin. It catches LLM calls made with
`fetch`, so these work as they are:

| Library | Calls caught |
| --- | --- |
| `openai` (and anything OpenAI-compatible: Azure OpenAI, Groq, Mistral, DeepSeek, xAI, OpenRouter, Together, Fireworks, Ollama, vLLM, LM Studio) | Chat Completions, Responses, Completions, Embeddings |
| `@anthropic-ai/sdk` (and Bedrock or Vertex endpoints that take the same API) | Messages |
| `@google/genai`, `@google/generative-ai` | `generateContent`, `streamGenerateContent`, `embedContent` |
| Vercel AI SDK (`ai` with `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`) | `generateText`, `streamText`, `generateObject`, `embed`… through the provider's API |
| AWS Bedrock (`@aws-sdk/client-bedrock-runtime`, 0.25.1) | `Converse`, `ConverseStream`, `InvokeModel`, `InvokeModelWithResponseStream` (Claude bodies read in full; every model's tokens from Bedrock's own counts) |

Agent and chain frameworks (0.25.1) add their steps around those calls: see [Agents and frameworks](#agents-and-frameworks-0251).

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

### Content, secrets and personal data

API keys, passwords, tokens and other secrets in prompts and responses are replaced with `[REDACTED]` before they leave your process, using the same rules as logs. The server checks again as a safety net.

**Scrubbing (0.25.1, on by default).** Personal data is taken out too, in the app, before anything is sent: prompts, responses, tool arguments and tool results. Each match is replaced by its kind:

| Kind | Replaced by | What counts |
| --- | --- | --- |
| Email addresses | `[EMAIL]` | |
| Phone numbers | `[PHONE]` | With a `+` country code, brackets or separators (`+972 54-123-4567`, `(415) 555-0100`, `054-1234567`); not any run of digits |
| Card numbers | `[CARD]` | 13–19 digits that pass the Luhn check (with scrubbing off, still masked as a secret: `[REDACTED]`) |
| IBANs | `[IBAN]` | Valid check digits (mod 97) |
| US Social Security numbers | `[SSN]` | `123-45-6789` |
| IP addresses | `[IP]` | IPv4, except `127.0.0.1` |

Only how many of each were taken out is sent. The call's page shows it under the conversation: *Scrubbed in the app before sending: 2 emails, 1 phone number*. Dates, times, prices, token counts, version numbers, order numbers and timestamps are left alone.

![What was scrubbed out of a conversation](screenshots/llm-scrubbed.png)

```ts
init({ llm: { scrub: { pii: ['email', 'phone'] } } });                          // only these kinds
init({ llm: { scrub: { patterns: [{ name: 'order', pattern: /ORD-\d{6}/ }] } } });  // add your own: [ORDER]
init({ llm: { scrub: false } });                                                // personal data stays (secrets are still masked)
```

or `OBZERVER_LLM_SCRUB=off`. Each message is clipped, and a very long conversation keeps its start and its end, with a note where messages were left out.

To keep prompts and responses out of Obzerver altogether, while still recording models, tokens, cost and timing:

```ts
import { init } from '@obzerver/node';
init({ llm: { captureContent: false } });
// or, as the plugin's own options:
import llm from '@obzerver/plugin-llm';
init({ plugins: [llm({ captureContent: false })] });
```

or set `OBZERVER_LLM_CONTENT=false`.

The server has its own setting per project, **Settings → LLM calls → LLM conversations**:

- **Keep every conversation** (the default)
- **Only failed calls:** enough to debug errors and refusals
- **Don't keep conversations:** for prompts with personal or customer data

It applies to calls arriving from then on. Tokens, cost, timing and leak reports work the same whatever you choose. The waterfall says when a conversation wasn't kept.

![LLM conversations in Settings](screenshots/settings-llm-content.png)

| Option | Default | |
| --- | --- | --- |
| `llm.captureContent` | `true` (`OBZERVER_LLM_CONTENT`) | Record the conversation and the response |
| `llm.maxContentChars` | `32000` | Characters of conversation kept per call, at least 1000 |
| `llm.detectSecrets` | `true` | Report secrets found in prompts and responses as leaks |
| `llm.scrub` | on (`OBZERVER_LLM_SCRUB`) | Personal data out of prompts, responses and tool calls: `{ pii, patterns }` or `false` |
| `instrument.llm` | `true` | Set to `false` to stop recording LLM calls |

### Whose call it was

Each call carries the user and tenant of the request it ran in, as your app sets them with `obzerver.setUser()` and `obzerver.setTenant()`. A user or tenant set later in the request still counts. Calls outside a request have neither.

### Leaks to the provider

A secret in a prompt, or in a tool call's arguments, has reached the LLM provider. Examples are a password a customer typed into the chat, an API key in a document you added for context, or a token in a tool result. Obzerver masks it in its own copy and reports it in **Diagnose → Secret leaks** as *sent to `<model>`*, with the route or job it came from. That opens a critical issue and fires the *Secret leaked* alert, like a leak into logs. A secret in a response is reported as *returned by `<model>`*.

Detection works whether or not conversations are captured, and the value is never stored. To turn it off: `llm: { detectSecrets: false }`.

## Agents and frameworks (0.25.1)

With an agent framework, the request's waterfall shows the agent's own steps: the agent run, each tool it called with its input and output (scrubbed like conversations), handoffs and guardrails. Every model call sits under the step that made it.

![An agent run: its model calls and its tool call, under the request](screenshots/llm-agent-run.png)

| Framework | Set-up | Steps recorded |
| --- | --- | --- |
| **OpenAI Agents SDK** (`@openai/agents`) | None | Agents, tools (`function` spans), handoffs, guardrails, MCP tool listings, custom spans |
| **LangChain.js** (`@langchain/core`, with `@langchain/openai`, `@langchain/anthropic`…, LangGraph) | None | Chains and graphs, tools, retrievers (with how many documents). LangChain's own plumbing (`RunnableLambda`, `RunnableMap`…) is left out unless named with `runName` |
| **Mastra** (`@mastra/core` with `@mastra/observability`) | One line, below | Agent runs, workflow runs and steps, tool and MCP tool calls |

Mastra sends its steps only to the exporters in its own config, so add Obzerver's:

```ts
import { Mastra } from '@mastra/core';
import { Observability } from '@mastra/observability';
import { obzerverExporter } from '@obzerver/plugin-llm';

export const mastra = new Mastra({
  agents: { support },
  observability: new Observability({ configs: { obzerver: { serviceName: 'my-app', exporters: [obzerverExporter()] } } }),
});
```

Notes:

- The model calls themselves are recorded without any of this, for every framework: the steps are what the integrations add.
- The OpenAI Agents SDK turns its own tracing off when `NODE_ENV=test` or `OPENAI_AGENTS_DISABLE_TRACING` is set; its steps aren't recorded then (its model calls still are). Obzerver doesn't stop it sending traces to OpenAI as it does by default.
- LangChain.js and Bedrock are hooked when the app loads them, by `require` or `import` (Node.js 22.15+ for `import`).
- To turn the integrations off: `llm({ integrations: false })`.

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

## The LLM calls page

**LLM calls** sits under Activity, after Traces. It has two tabs:

- **Calls:**
  - totals for the window: cost (with the change from the window before), calls, failures, provider 429s and the median time to first token
  - cost over time by model, and calls and failures over time
  - every call: newest, slowest, most expensive or failed. Opening one takes you to its request with that call open in the waterfall.
- **Spend:** who spends.
  - Cost per **tenant**, per **user** or per **route or job** in the window, with each one's share, the change from the window before, and the model it mostly uses. Opening one lists its calls.
  - This month against the budgets, on top.
  - If most of the cost has no tenant or user, it says how to set them.
- **Models:** each model's calls, failures and 429s, tokens in (and how much came from the cache) and out, cost per call, p50 and p95 latency, time to first token, and total cost. Opening one lists its calls.

The page follows the environment, application, tenant and user pickers at the top, like every other page.

![The LLM calls page](screenshots/llm-calls.png)

![Models](screenshots/llm-models.png)

![Spend](screenshots/llm-spend.png)

## Budgets

**Usage → LLM spend** shows, for the project:

- what your apps' LLM calls cost this month (UTC), last month, and the pace to the end of the month
- the cost per day
- the tenants and users spending most

It also holds the budgets:

- **Monthly budget:** an email at each threshold you choose (default 80% and 100%), once a month each
- **Per tenant** and **per user**, monthly: an email listing those that went over, once a month each

Budgets warn. They never block your app's calls. Emails go to the addresses on the card and need email set up in Integrations → Email.

![LLM spend on Usage](screenshots/usage-llm-spend.png)

## Prices

Costs use prices built into the server, in USD per million tokens, for:

- Anthropic: Claude Fable, Mythos, Opus, Sonnet and Haiku
- OpenAI: the GPT-5 and GPT-4.1 families, o-series and embeddings
- Google: Gemini 3 and 2.5, and embeddings

Prices are as of 2026-12-06. They include cache reads, cache writes and the higher rate above long-context thresholds. A dated or prefixed model name, such as `claude-sonnet-5-5-20261001`, `models/gemini-3-pro` or `us.anthropic.…`, is priced as its model.

A model with no known price shows its tokens with the cost left empty (never $0), and the request's total says how many calls were unpriced.

To add a price, or to override one (for a negotiated rate, or a fine-tuned or self-hosted model), use **Settings → LLM calls → LLM prices**:

- The card lists the built-in prices, which you can search, with an **Override** link on each.
- It lists models called in the last 30 days that have no price, one click from adding one.
- It holds your own prices: input, output, cache read and cache write.

![LLM prices in Settings](screenshots/settings-llm-prices.png)

A dated or versioned name is priced as its model: `claude-sonnet-5-5-20261001`, `gpt-5.5-2026-11-12`, `…@20261001`, `-latest`, `-001`. Another word after the name makes it another model: `gpt-5.5-mini` is not `gpt-5.5`. Such a model stays unpriced until you add it, rather than being priced wrong.

The same through the API:

```sh
curl -X PUT http://localhost:4319/api/llm/prices -H 'content-type: application/json' \
  -d '{"my-finetune": {"input": 3, "output": 12}, "gpt-5.5": {"input": 4, "output": 24, "cacheRead": 0.4}}'
```

`cacheRead`, `cacheWrite` and `long` are optional. Calls stored before a change keep the cost they were given.

## Real costs (0.24.1)

The costs above are estimates: tokens times list prices. The provider's bill can differ, because of priority or flex tiers, batch discounts, negotiated rates, web search and other charges that aren't tokens, or another app on the same key.

Connect a provider's cost API and Obzerver uses the bill instead:

- **Anthropic:** an admin key (`sk-ant-admin…`), read through the Usage and Cost API.
- **OpenAI:** an admin key (`sk-admin-…`), read through the organization costs API.

Add the key in **Settings → LLM calls → LLM billing**, or set `OBZERVER_ANTHROPIC_ADMIN_KEY` / `OBZERVER_OPENAI_ADMIN_KEY` on the server (the default project). To count only some Anthropic workspaces or OpenAI projects, list their ids on the card, or in `OBZERVER_ANTHROPIC_ADMIN_KEY_SCOPE` / `OBZERVER_OPENAI_ADMIN_KEY_SCOPE` (comma-separated). The key is stored on your server, shown masked, and only used to read costs.

![LLM billing in Settings](screenshots/settings-llm-billing.png)

Obzerver fetches the last 35 days when you connect, then every 6 hours, a day at a time. Then:

- **Totals and budgets** use what was billed for each day the provider has reported, and the estimate for the days after.
- **Who spends** adds up to the bill: each call's cost is scaled by its day's and model's billed-to-estimated ratio, so tenants, users, routes and jobs get their share of the real amount. Charges that aren't tokens (web search, for example) are spread over that day's calls.
- **Spend → Billed vs estimated** shows both, per model, and explains the difference: models billed that no app here reported (another app on the same key; narrow it to workspaces or projects), charges that aren't tokens, and calls on another tier (flex, priority, batch).

![Billed vs estimated on the Spend tab](screenshots/llm-reconcile.png)

The SDK also records each call's service tier and Anthropic's 1-hour cache writes (priced at their own rate), so estimates are closer before the bill arrives. Providers report a day some hours after it ends, so today is always an estimate. Google Gemini has no cost API: its costs stay estimates.

## MCP and API

- **MCP:** `llm_usage` gives calls, failures, provider 429s, tokens and cost, by model, operation, tenant or user. With `budget: true` it also gives this month against the budgets; with `billing: true`, billed against estimated per model. It can also list single calls (the slowest, the most expensive, the failed) with the request that made each. Ask Obzeri uses it too.
- **API:**
  - `GET /api/executions/:id/llm`
  - `GET /api/llm/overview` (totals, the window before, the time series)
  - `GET /api/llm/usage?by=model|operation|tenant|user`
  - `GET /api/llm/spend?by=tenant|user|operation`
  - `GET /api/llm/budget` and `PUT /api/llm/budget`
  - `GET /api/llm/content` and `PUT /api/llm/content`
  - `GET /api/llm/calls?sort=recent|slow|cost|failed&model=`
  - `GET /api/llm/billing`, `PUT` and `DELETE /api/llm/billing/:provider` (`{key, scope}`), `POST /api/llm/billing/sync`
  - `GET /api/llm/reconcile` (billed against estimated in the window)

Each takes the dashboard's window (`range` or `from`/`to`) and the `service` and `env` filters.
  - `GET /api/llm/prices` and `PUT /api/llm/prices`

## Alerts

Under **Alerts → New rule → LLM**. Each rule can be narrowed to an application, the route or job that makes the calls, and a model:

| Rule | Measures | Usual setup |
| --- | --- | --- |
| **LLM cost** | Dollars spent in the window | **Anomaly:** an hour that costs far more than the twelve before it. The threshold is the smallest spike worth a page. Or a fixed amount per window. |
| **LLM call failure rate** | % of calls that failed (429s included) | Threshold, or anomaly against the recent baseline |
| **LLM calls rate-limited** | % of calls the provider turned away with 429 | A few % means your rate or token limit is too low for your traffic |
| **LLM time to first token, p95** | Streamed calls only | How long users stare at an empty answer |

Rules are checked every 30 seconds against every call (sampled or not). Like any rule, they notify in-app, by Slack, webhook or email, can open an issue, and can be muted on a schedule.

In Simple mode, **Tell me when… → AI calls start failing** (more than 5% of calls in 15 minutes) and **LLM costs spike** set up the rules. They show once the project makes LLM calls.

### In Simple mode (0.30.5)

Simple mode has an **AI** page (same address, `/llm`), once the project makes LLM calls. It answers "Is my AI working?" in plain words: calls, the share that worked, how slow the slowest are and what they cost, against the period before. Below: **What's wrong?** (failures grouped by kind and model, such as rate limits, a rejected key or timeouts; spending heading past the budget; costs jumping; slower answers), **Where does the money go?** (by model, and by page or job), **this month so far** against the budget (with Obzerver Plus, **Set a budget** right there: the same monthly budget as Usage → LLM budget), and **What should I do?**. Home shows one line for the AI calls, opening the page.

![The AI page in Simple mode](screenshots/simple-ai.png)

![An LLM cost-spike rule](screenshots/alerts-llm.png)

## SLOs

**SLOs → New SLO → Measures: LLM calls.** Narrow it to an application, a route or job, and a model. A call is good when it:

- succeeds (a 429 counts as bad: the user got no answer), and
- if you set a wait threshold, starts answering within it: the first token when streamed, the whole answer otherwise.

You get the same SLI, error budget, burn-down and fast/slow burn-rate alerts as request SLOs.

![An SLO on LLM calls](screenshots/slo-llm.png)

## Only when used

A project that makes no LLM calls doesn't see them. **LLM calls** joins the sidebar with the first call, and so do the LLM cards on Usage and in Settings, the LLM rules in Alerts, LLM SLOs and the Simple mode switch. SQL Server works the same way: it shows once a server is added. Both stay listed on **Connect an app**, so you can find them before you use them.

![A new project's sidebar](screenshots/sidebar-new-project.png)
