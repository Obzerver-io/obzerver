# Forecasts

*0.30.0–0.30.4.* Anomalies tell you what is unusual now. Forecasts tell you what will break if nothing changes, before it does: what will hit which limit, when, and how sure Obzerver is. If there isn't enough data, it says so instead of guessing.

![Forming: billing's memory heading for its container's limit, with the trend it rests on](screenshots/forecasts.png)

## What is forecast

| Forecast | Watched | Heads for | Needs |
|---|---|---|---|
| **Out of memory** | Each instance's memory: heap vs V8's heap limit, and RSS vs its container's memory limit (whichever is hit first) | 95% of the limit | 1 hour of steady growth; a memory limit the SDK can see (`@obzerver/node` sends both) |
| **Connection pool saturation** | Waits for a database connection (pg, mysql2, MongoDB, mssql) | Waits passing 1 second, when requests stall and start to time out | 30 waits in 3 hours, spread over at least an hour |
| **SLO budget runs out** | Each SLO's error budget | 0% left | 100 events in the last day, both the last 6 hours and the last day spending faster than the SLO allows, and the last hour still too fast |
| **Job backlog** (0.30.3) | Each job queue's wait before jobs start (BullMQ and others that report it; scheduled jobs aren't queued) | Jobs waiting over 15 minutes, when emails, invoices and exports arrive late | 30 jobs in 3 hours, over at least 1.5 hours |
| **LLM budget** (0.30.3) ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) | This month's LLM spend against the budgets set in Obzerver Plus (the project's, and any one tenant's or user's) | The budget used up before the month ends (after that it starts over) | An LLM budget, and calls this month |
| **.NET thread pool** (0.30.4) | Each .NET instance's thread pool queue (work waiting for a thread) | 100 waiting, when requests hang for seconds (starvation) | 1 hour, with the queue building up (not bursts that empty again) |
| **Growing error** (0.30.4) | Each open error, per hour over the last 12: one that happens twice as often every so many hours (up to a day) | 100 an hour | Seen in 6 of the 12 hours, 20 times; errors less than 3 hours old are "new errors" instead |
| **Obzerver's disk** (0.30.4) | Free space on the disk under Obzerver's database, sampled every 15 minutes | 2% of the disk or 500 MB left, whichever is more, when Obzerver can't write new data | 6 hours of samples |
| **CPU capacity** | Each app's busiest hours: CPU as a share of what it may use (its container's quota, else its CPUs), or the event loop's busy share | 90% | 3 whole days |

The checks run every 5 minutes (`OBZERVER_FORECAST_INTERVAL_MS`). How far ahead each kind looks: memory and growing errors 48 hours, pools, job queues and thread pools 24 hours, Obzerver's disk 30 days, SLOs 7 days (or the SLO's window if shorter), capacity 30 days, LLM budgets until the month ends. Anything further off isn't forecast.

## How a forecast is made

- **A trend, fitted robustly.** It's a straight line through the recent data (Theil–Sen: the median of the slopes between points, so a few odd points don't tilt it), projected to the limit.
- **Only when it is steady.** The values must rise consistently (rank correlation), the line must fit them, and the rise must be large enough to matter. A spike that goes away doesn't count.
- **Memory is fitted on its floor.** Each 5 minutes' lowest value (after garbage collection) is used, so the sawtooth of normal GC doesn't look like growth, while a leak raises the floor. The peaks are what hit the limit, so the estimate adds the usual sawtooth on top.
- **A restart starts over.** When memory drops by a third, the line starts again from there.
- **When, as a range** (0.30.2): the earliest and latest it could happen, from how much the trend's slope varies (the 20th and 80th percentile of the slopes between its points), rounded outward: *"in 3–4 h"*. If the slowest plausible rate doesn't rise at all, it says *"or later"*.
- **Where it started** (0.30.2): the release it began with, when that version came up to 12 hours before the rise began. For memory it also checks whether the version before grew the same way: *"Started with 2.1.0. It began to grow right after 2.1.0 was deployed; 2.0.9 didn't."* Otherwise it says it didn't start with a release, and when it began.
- **Confidence** comes from four things: how steady the trend is, how well the line fits, how much history it rests on, and how far beyond that history it projects. A forecast is shown at 50% or more; at 70% or more it is **likely** (and can notify).

## What happens to it

A forecast **forms** after two checks in a row. It ends as one of:

- **Came true**: the limit was reached, or (memory) the instance stopped or restarted close to it, which is most likely an out-of-memory kill. If an anomaly opened for the same thing meanwhile, it is linked.
- **Went away**: the trend stopped for three checks in a row, for example after a deploy, a restart well before the limit, or traffic going back down.
- **Dismissed**: someone dismissed it. It isn't shown again for 24 hours.

Ended forecasts are kept 90 days. Obzerver Free lists the last 7 days. ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Obzerver Plus shows all 90 days and **how accurate forecasts are**: how many came true and how many went away (false alarms), the median warning time, how many came true within the range they first gave, and how far the first estimate of *when* was off, overall and per kind. That record is how you know when to trust one.

## Where it shows up

- **Anomalies → Forming**: one card per forecast. Each card has the trend and the line to the limit, when, how sure, why, and what to do. Below the cards are the ones that ended and what is watched, including what can't be forecast yet and why (for example *"20 min of steady memory data so far; needs 1 hour"* or *"no memory limit known"*).
- **Simple mode**: *What's about to run out?* lists them in plain words, and a likely one due within a day goes on the to-do list. A forecast doesn't make the app "broken": it is a heads-up.
- **Alerts**: a built-in *Forecasts* rule (in the app only, until you add email, Slack or a webhook). It notifies once, when a forecast is likely and due within 24 hours (both can be changed per rule), and again when it ends.
- **MCP and Ask Obzeri**: `list_forecasts` (what is forming, when, how sure, why, and what can't be forecast yet) and `get_forecast_investigation` (why, 0.31.4). ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) `forecast_accuracy` returns the accuracy record. Ask *"Is anything about to run out?"*

## Investigating a forecast (0.31.4)

A Forming card can be investigated before it happens: **Investigate** opens `/forecasts/<id>/investigate`, and the card shows the likely cause itself. Questions come from rules in code, no AI; each answer decides the next, and a question with no data says so instead of guessing.

| Forecast | Questions |
|---|---|
| Memory | Only this instance, or every instance? Since which release? Which route does it grow with (memory added per quarter-hour against each route's calls)? |
| Connection pool | Who holds the connections (per request × how often, share of all connection time)? Since which release does it hold them longer, or does it run more often? |
| Job backlog | More jobs coming in, fewer workers, or each job slower? Slower: which job, since which release? |
| AI budget | Who spends it faster (route, model, tenant, user; a route is preferred when it carries most of the rise)? More calls, or each call costs more, and did it move to another model? Since when, and did a release come up then? |
| .NET thread pool | Since which release? Which route does the queue follow? |
| Errors | Which route throws it? Since which release? Then the error's own investigation. |

SLO, capacity and disk forecasts have no questions yet. When the answer points at a route or a job, **Fix with AI** (on the card and on the page) hands a coding agent the conclusion, the evidence, what was ruled out and what to look for; it is withheld when the data holds text addressed to an AI. `GET /api/forecasts/<id>/investigation` and the `get_forecast_investigation` MCP tool return the same.

![Investigating a forecast: memory grows with GET /search since 2.0.0](screenshots/forecast-investigation.png)

## API

| Route | |
|---|---|
| `GET /api/forecasts` | Forming forecasts (soonest first), ended ones from the last 7 days, and what is watched |
| `POST /api/forecasts/:id/dismiss` | Dismiss for 24 hours (needs `data.triage`) |
| `POST /api/forecasts/run` | Run the checks now (needs `data.triage`) |
| `GET /api/forecasts/history?days=90` | ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) Up to 90 days of ended forecasts |
| `GET /api/forecasts/accuracy?days=30` | ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) The accuracy record |

## Limits

- **Straight lines only.** Growth that speeds up (or follows a daily cycle) is estimated from its recent slope, and the estimate is refreshed every 5 minutes as the trend changes.
- **Memory needs a limit.** Apps sending through OpenTelemetry, or with an older SDK, don't report one, so they are listed under *not enough to say yet*.
- **Connection pools are seen through their waits.** A pool is only watched once calls wait for a connection; a healthy pool doesn't wait.
- **Capacity is about the busiest hours.** It doesn't plan for one-off events (a launch, a sale).
