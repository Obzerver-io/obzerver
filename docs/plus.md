# Obzerver Free and Obzerver Plus

**Free** has everything one team needs to know its app is healthy, find what broke and fix it, self-hosted, with no limit on data.

**Plus** is for running Obzerver as a company: more people and projects, history and trends over months, compliance, customers watching, enterprise sign-in, and Windows/IIS.

The rule: **Free is *now*, for one team. Plus is *over time*, *at scale*, for a company.**

| Area | Free | ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) |
|---|---|---|
| **Requests, traces, errors, logs, jobs, services, service map, queries, releases, users** | ✓ all of it | — |
| **Ask Obzeri, the incident Investigator, Fix with AI, MCP** | ✓ all of it, on your own model key, with **Let AI keep looking** on a click (0.31.5) | **AI governance**: a daily share per person, use by person, budgets; **Let AI keep looking on its own** when an investigation finds no cause (0.31.5) |
| **Anomaly detection** | ✓ all of it | — |
| **Forecasts** (0.30.0) | ✓ what will run out and when: memory, connection pools, SLO budgets, CPU capacity, with alerts; the last 7 days of ended ones | **How accurate they are** (came true, false alarms, how far ahead, per kind) and 90 days of history; LLM budget forecasts (0.30.3); [forecasts.md](forecasts.md) |
| **Secret leaks, built-in redaction, prompt-injection protection** | ✓ all of it | **Custom redaction rules** |
| **Profiler** | The last 24 hours: a flame graph per route or job, hot functions | 30–90 days of history, **comparing releases**, always-on on every server, from an anomaly straight to its profile |
| **SLOs** | 1 SLO | Unlimited, with error budgets and burn-rate alerts |
| **Status pages** | 1 page, *Powered by Obzerver* | Unlimited, no branding, your own domain |
| **History** (and the baselines anomalies are judged against) | 30 days | 90–365 days |
| **Alerts** | Email, Slack, webhooks | Microsoft Teams, PagerDuty, Opsgenie |
| **Issue trackers** | Create a ticket in one click (GitHub, Linear, ClickUp, Trello) | **Two-way sync**, **Jira** and **Azure DevOps** (0.29.0) |
| **LLM calls** | Every call traced, with its tokens and cost | Provider billing sync, budgets |
| **Tenants** | Filter any page by tenant | Tenant pages and views, **tenant isolation** |
| **SQL Server** | Queries from your traces | The collector: blocking, deadlocks, wait stats |
| **Team** | 10 accounts, 3 projects, the 4 roles, sign-in with Google, Microsoft or GitHub | Unlimited, roles per project and custom roles, any OIDC provider (Okta, Auth0…), join by email domain, required SSO, SCIM |
| **Audit** | Settings → Activity, the last 7 days, sign-ins included | The **audit log**: searched and filtered, exported (CSV, JSON), kept 90 days to 3 years |
| **Windows and IIS** | — | App-pool state, why pools recycled or crashed, each site's request queue, HTTP.sys 503s (0.29.1; [iis.md](iis.md)) |

## How Plus works (0.28.0)

Plus is the **`@obzerver/plus`** package installed next to the server, and a **signed license** for it. Nothing to migrate, and your data stays on your servers: the license is checked on the server, with nothing sent anywhere.

1. Install `@obzerver/plus` where the server runs (or set `OBZERVER_PLUS_MODULE` to its path) and restart.
2. Add the license in **Settings → Plus** (owners), or set `OBZERVER_LICENSE` (the text) or `OBZERVER_LICENSE_FILE` (a path).

**Settings → Plus** shows the plan, and how much of each limit of Free is used.

![Settings → Plus](screenshots/settings-plus.png)

**Free's limits** (0.28.0): 10 accounts (pending invites count), 3 projects, 1 SLO and 1 status page per project, 30 days of history and baselines, *Powered by Obzerver* on status pages. Past a limit, the dashboard and API say so (`402`, with what lifts it); nothing that already exists is deleted or turned off.

**Releases:**
- **0.28.0:** the license, the package, and Free's limits.
- **0.28.1:** the features that were in Free and are now only in Plus moved into the package (or, where they are part of the server itself, need the license):
  - **The SQL Server collector** (blocking, deadlocks, wait stats). Free keeps the SQL Server queries from your traces.
  - **LLM billing and budgets:** provider billing sync (Anthropic, OpenAI admin keys), billed vs estimated, monthly, per-tenant and per-user budgets with emails. Free keeps every call traced, with its tokens and estimated cost.
  - **Tenant pages.** Free keeps filtering every page by tenant: a tenant's name opens the dashboard narrowed to it.
  - **Identity:** sign-in with any OpenID Connect provider, joining by email domain, a different role per project. Free keeps sign-in with Google, Microsoft and GitHub, and the four roles.
  - **AI governance:** a daily share of Ask Obzeri per person, and use by person. Free keeps the budgets and the per-hour limit.
  - **Custom redaction rules:** your own field names and patterns. The built-in rules always apply, and switching personal data on or off stays free.
  - **Two-way ticket sync** (polling, webhooks, closing and reopening tickets, verification results on the ticket). Free keeps creating a ticket in one click.
- **0.28.2:** **the audit log**: every change, sign-in and failed sign-in, with the address it came from; searched, filtered, exported as CSV or JSON (each export written down), kept 90 days to 3 years. Free records the same entries and shows the last 7 days. See [accounts.md](accounts.md#the-audit-log-).
- **0.29.0:** **Jira** and **Azure DevOps**: tickets (Jira) and work items (Azure Boards) created with the telemetry, kept in step both ways through your own workflow, with verification results on them. Free lists both in Integrations with a Plus tag and what they do, so teams that work there see what Plus gives them.
- **0.29.1:** **IIS**: application pools and why they recycled, crashed, hung or were disabled; each site's request queue; the requests HTTP.sys refused. From the OpenTelemetry Collector on each Windows server ([iis.md](iis.md)).
- **Later:** ASP.NET counters, Profiler history and comparing releases, tenant isolation, Teams and PagerDuty.

**When a license ends**, nothing is deleted. Plus's own pages and routes say they need Plus (`402`), and its background work (the SQL Server collector, billing sync, ticket sync) stops. What protects data keeps working: redaction rules and roles per project set while licensed stay in force (they can still be removed), because turning them off would store what they mask or widen who sees what.

**Two live demos:** the Free demo shows Free only (nothing of Plus appears); the Plus demo shows everything, with a ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) tag on what is Plus only.

Features marked ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) in the README and docs are, or are becoming, Plus.
