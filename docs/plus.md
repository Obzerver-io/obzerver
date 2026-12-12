# Obzerver Free and Obzerver Plus

**Free** has everything one team needs to know its app is healthy, find what broke and fix it, self-hosted, with no limit on data.

**Plus** (coming in 0.28) is for running Obzerver as a company: more people and projects, history and trends over months, compliance, customers watching, enterprise sign-in, and Windows/IIS.

The rule: **Free is *now*, for one team. Plus is *over time*, *at scale*, for a company.**

| Area | Free | ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) |
|---|---|---|
| **Requests, traces, errors, logs, jobs, services, service map, queries, releases, users** | ✓ all of it | — |
| **Ask Obzeri, the incident Investigator, Fix with AI, MCP** | ✓ all of it, on your own model key | **AI governance**: a daily share per person, use by person, budgets |
| **Anomaly detection** | ✓ all of it | — |
| **Secret leaks, built-in redaction, prompt-injection protection** | ✓ all of it | **Custom redaction rules** |
| **Profiler** | The last 24 hours: a flame graph per route or job, hot functions | 30–90 days of history, **comparing releases**, always-on on every server, from an anomaly straight to its profile |
| **SLOs** | 1 SLO | Unlimited, with error budgets and burn-rate alerts |
| **Status pages** | 1 page, *Powered by Obzerver* | Unlimited, no branding, your own domain |
| **History** | 14 days | 90–365 days |
| **Alerts** | Email, Slack, webhooks | Microsoft Teams, PagerDuty, Opsgenie |
| **Issue trackers** | Create a ticket in one click (GitHub, Linear, ClickUp, Trello) | **Two-way sync**, Jira |
| **LLM calls** | Every call traced, with its tokens and cost | Provider billing sync, budgets, cost alerts |
| **Tenants** | Filter any page by tenant | Tenant pages and views, **tenant isolation** |
| **SQL Server** | Queries from your traces | The collector: blocking, deadlocks, wait stats |
| **Team** | 10 accounts, 3 projects, the 4 roles, sign-in with Google, Microsoft or GitHub | Unlimited, roles per project and custom roles, any OIDC provider (Okta, Auth0…), join by email domain, required SSO, SCIM |
| **Audit** | Settings → Activity, the last 7 days | A searchable, exportable **audit log**, 90 days and more |
| **Windows and IIS** | — | IIS metrics and app-pool state, why pools recycled, HTTP.sys 503s, ASP.NET counters |

Plus will be a signed license file and the `@obzerver/plus` package next to the free server: nothing to migrate, and your data stays on your servers.

Features marked ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) in the README and docs move to Plus in 0.28.
