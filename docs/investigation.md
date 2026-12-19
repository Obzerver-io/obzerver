# Incident investigation (0.26.0; Fix with AI 0.26.1; the runtime check 0.26.3)

An anomaly tells you *what* is unusual. The investigation tells you *why*, and what to open first.

![The investigation of the demo's 1.5.0 coupon bug](screenshots/investigation.png)

## Where it is

- **Anomalies**: *Investigate* on any anomaly or group.
- **An error group**: *Investigate*, when an anomaly on the same route opened in the last 24 hours.
- **Alerts**: an anomaly alert links to its investigation, and its message ends with the verdict.
- `/investigations/<group id>`, `GET /api/anomalies/groups/<id>/investigation`, and the `get_investigation` MCP tool.

It is computed when opened (well under a second; cached for 30 s), from the data already stored. No AI is involved: the same data always gives the same answer, and every claim points to a fact you can open.

## The seven checks

| # | Check | How |
|---|---|---|
| 1 | **What is unusual** | The anomaly group: its members, what started first, how they are tied. |
| 2 | **The last release** | A release that started serving in the two hours before. It is **validated** when the unusual calls run on it and normal ones don't, or when the suspect line first failed on it. It is only **inconclusive** when it served the same calls fine for a while before the trouble began (at least 20 calls, failing at less than half the rate). |
| 3 | **Failing vs OK calls** | What the unusual calls share that normal calls of the same routes don't: release, instance, environment, tenant, user. |
| 4 | **The database** | Per request, before vs during: query time, calls per request (an N+1), connection-pool waits. For apps that call SQL Server in these routes: its waits per minute, blocking chains and deadlocks. Another app's SQL Server is never blamed. |
| 5 | **Outbound services** | Per host the routes call: share of failed calls and time per call, before vs during. A host is flagged when it fails at least 10 points more and twice as often, or is twice as slow and at least 50 ms more per call. |
| 6 | **The suspect** | For failures: the first frame of *your own* code (not `node_modules`) in the errors of the failing calls, with its source lines, the error, and when and on which release errors first went through it. **High** confidence when at least 60% of the failing calls (and at least 5) throw from it. For a slowdown: the step that added the most time per request. |
| 7 | **The runtime** (0.26.3) | Per service, before vs during: **thread pool starvation** (.NET: at least 5 work items waiting for a thread on average, three times as many as before; the usual cause is `.Result` or `.Wait()` on async code in a request path), a **blocked event loop** (Node: p99 delay twice as high and at least 50 ms more), **garbage collection** (twice the time per minute per instance, at least 500 ms), **CPU** (85% or more, 20 points up), and **restarts**: processes that started on the *same* version from 10 minutes before to 10 minutes after the start (a crash, an IIS application pool recycle). A process that starts on a new version is a deploy, and check 2 covers it. |

"Before" is the hour before the anomaly began (at least 15 minutes, at most an hour, as long as the anomaly).

## Going deeper (0.31.2, more paths in 0.31.3)

The seven checks always run first. When they leave no clear cause, or stop at "the database" or "more traffic" (a place, not a cause), the investigation follows the strongest finding with questions, each answer deciding the next one. It is rules in code, no AI, at most 8 steps, and every answer is a numbered fact the page and the assistant can cite. A question with no data to answer it says "no data" rather than guessing.

| Finding | Questions it follows |
| --- | --- |
| A release around it | Is the version that served alongside it affected too? Hit alike: the release is ruled out. Only the new one: the release is confirmed. |
| A query that adds time | More calls per request, or slower calls? More calls: since which release (an N+1 query a release brought in, or more data on the same code)? Slower calls: only in this route, or everywhere it runs? |
| SQL Server waits | Which kind of wait grew (locks, disk, CPU, memory grants, the app reading results)? Lock waits: who held the locks → which traced request it was (by the session id its database spans carry) → did that route change? |
| Waits for a pooled connection (0.31.3) | Who holds the connections? The route with the most connection time (from its first to its last database call, per request × how often it runs) and its share of the total. It holds them longer: since which release? It runs more often: how much more? |
| More traffic, or no cause (0.31.3) | Is one tenant or user flooding the system (their share of calls at least tripled to 30%+)? On which route, and is it nearly all one user? |
| Scheduled jobs (0.31.3) | Did a job start on two instances within a minute? Since when: the moment the newer instance first appeared (each instance runs its own schedule). |
| AI calls (0.31.3) | Did the calls to an AI provider from this route get slower (and hit rate limits)? Slower everywhere: the provider. Only here: does this route send more text (input tokens)? |
| .NET thread pool (0.31.3) | Is work waiting for a thread (the queue at least tripled, 10+)? Since which release? Usually sync-over-async (`.Result`, `.Wait()`) or blocking I/O. |

On the page it is the **Went deeper** card, right under the verdict: each question under the answer that asked it, the conclusion at the end, and what was ruled out on the way. A high-confidence conclusion becomes the verdict. *Copy investigation for AI* carries the path too.

![Went deeper: from lock waits to the route that holds the locks](screenshots/investigation-deeper.png)

![Went deeper: pool waits → the route that holds the connections](screenshots/investigation-deeper-pool.png)

![Went deeper: more traffic → the tenant flooding the system](screenshots/investigation-deeper-tenant.png)

## Let AI keep looking (0.31.5)

When the seven checks and the questions after them end with no cause, the investigation offers **Let AI keep looking**. One click, for that investigation, on Obzerver's AI connection (Integrations → Ask Obzeri; not `@obzerver/plugin-llm`, which only monitors your app's own LLM calls). Without a connection it offers **Connect AI to keep looking**.

The model only **chooses** what to check next, from seven checks written in code; it never states a fact:

| Check | What it answers from the data |
|---|---|
| `compare_route` | One route or job before and during: calls a minute, average and p95, error rate |
| `route_steps` | Which step inside a route takes more time per request |
| `split_by` | Whether one version, instance, tenant or user is much slower or failing more than the rest |
| `errors` | Errors that are new or growing |
| `outbound` | A host the service calls that got slower or started failing |
| `runtime` | CPU, memory, event-loop delay and GC before and during |
| `jobs` | A job that runs more often, longer, or fails more |

- **Verified conclusions.** The model's conclusion is shown only when it cites a check that found something and every number in it appears in what it cites; otherwise the page says what it suggested and why it isn't shown.
- **Limits.** At most 6 checks, 9 model turns and 2 minutes a run, counted in Usage and limited like Ask Obzeri. Nothing else can run: a call to anything but the checks is refused.
- **Stays out** when the data holds text addressed to an AI.
- The result is kept with the incident, shown on its page, and added to **Copy investigation for AI**.
- **Running it on its own** when an investigation with no cause is opened is part of **Obzerver Plus** (Integrations → Ask Obzeri), off by default. The button stays free.

![Let AI keep looking: the checks it chose, their answers from the data, and a verified conclusion](screenshots/investigation-ai-keep-looking.png)

## Hypotheses

| Hypothesis | Validated when |
|---|---|
| A release | check 2 |
| More traffic | calls per minute at least doubled (and at least one more per minute) |
| An outbound service | check 5 flagged a host |
| The database | check 4 found something |
| The runtime | check 7 found something |
| One tenant, user or instance | check 3 found one that (almost) only the unusual calls have |
| The code | check 6 found a high-confidence suspect |

Each one is **validated**, **ruled out** (shown, because it saves you checking it) or **inconclusive**, and cites the facts it rests on (E1, E2…, listed under *Evidence*).

The verdict on top names the most likely cause: for a traffic anomaly, traffic first; otherwise a release, then an outbound service, the database, the runtime, one tenant/user/instance. It then names the suspect line. The investigation is **Explained** when the suspect is high confidence, **Partly explained** when there is a cause or a likely suspect, and **Not explained yet** otherwise.

## Fix with AI (0.26.1)

When the suspect is **high confidence**, its card has a red **Fix with AI** button:

![Fix with AI on the suspect](screenshots/investigation-fix.png)

- The button opens a menu. **Copy prompt** copies a prompt for any coding agent (Claude Code, Cursor, Copilot…), to paste in the app's repository.
- **Open in Cursor** opens a Cursor prompt link: Cursor fills the prompt in, and you review it and send it. Nothing runs by itself.
- **Copy Claude Code command** copies `claude '…'`, which starts a Claude Code session with the prompt. Run it in the repository. It is quoted for bash and zsh; on Windows, use Copy prompt.

The prompt says:
- **What** Obzerver concluded.
- **Where**: the file, line and function, with the share of failing calls and the release.
- **The error**, and the source lines with the failing line marked.
- **The evidence** for the cause the verdict names.
- **What was ruled out.** Anything else unusual at the same time is named as *not part of this fix*, so the agent fixes one thing.
- **How to work**:
  1. Confirm in the code first, and stop if the code doesn't explain the error.
  2. Make the smallest change.
  3. Add a test that fails before the change and passes after.
  4. Run the tests.
  5. Summarize.
- **Links** back to the investigation and the error group, and the MCP tools for more.

The prompt is kept under 3,600 characters so the Cursor link always works. When it would be longer, extra facts go first, then the source lines around the failing line.

With medium or low confidence there is no button; *Copy investigation for AI* hands over everything found so far instead. The `get_investigation` MCP tool returns the prompt too (`fixPrompt`, or null).

## Handing it to an AI agent

**Copy investigation for AI** copies Markdown with:

- the verdict;
- each hypothesis and its state;
- the suspect, with its source lines (the failing line marked `▶`) and the error;
- every fact, with links into Obzerver;
- how to continue with the MCP server.

Paste it into Claude Code, Cursor or any coding agent working in the app's repository. The `get_investigation` MCP tool returns the same Markdown, so an agent connected to Obzerver can fetch it itself.

## Limits

- **It needs an anomaly.** Errors that don't make a route unusual (a steady trickle) have no investigation; open the error group.
- **The suspect needs errors with stack frames.** For OpenTelemetry apps, that means exceptions recorded with their stack.
- **Only captured outbound calls count** (HTTP, gRPC); a dependency called through an uninstrumented client is invisible to check 5.
- **Correlation, not proof.** It says what changed together with the trouble and where the failing calls throw. Read the line before changing it.
