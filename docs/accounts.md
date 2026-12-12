# Accounts and roles (0.27.0, 0.27.1)

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **Since 0.28.1:** up to 10 accounts with the 4 roles are free; unlimited accounts, roles per project and the per-person Ask Obzeri share are Obzerver Plus (roles per project set while licensed stay in force, and can be put back to the default), and a searchable audit log is coming to Plus. [Free vs Plus](plus.md).

Everyone signs in to Obzerver with their own email and password. There is no shared dashboard password once the first account exists.

![Sign in](screenshots/sign-in.png)

## The first account

The first account is the **owner**. Who creates it depends on how the server was running:

| The server | The first account |
|---|---|
| **New, with a dashboard password** (generated on first start, or `OBZERVER_PASSWORD`) | The first person to open the dashboard creates it, after typing the current dashboard password. Someone already signed in with that password doesn't need to type it again. |
| **Upgraded from 0.26 or earlier** | The same: everyone signed in with the old password is asked to create the owner account first. |
| **Open on this machine** (listening on localhost, or `OBZERVER_PASSWORD=off`) | Anyone who can open it, from **Settings → Team**. Creating it turns sign-in on. |

Once it exists, the dashboard password **signs nobody in** (`OBZERVER_PASSWORD` is then ignored for signing in; the server says so when it starts).

> **0.27.3:** people can also sign in with Google, Microsoft, GitHub or any OpenID Connect provider, and join by email domain. See [sign-in.md](sign-in.md).

## The team

**Settings → Team** lists every account, with its role. Owners and admins manage the team.

| Owners and admins can | |
|---|---|
| **Invite** | By email address, with a role. The invite is a link that works once, for 7 days. When SMTP is set up (Integrations → Email), it is emailed; either way, whoever invited gets the link to pass on. A new invite for the same address replaces the old one. |
| **Send a reset link** | To someone who forgot their password: works once, for 24 hours. Setting a new password with it signs every device of that account out. |
| **Change a role** | For every project, or for one project (below). There is always at least one owner: the only owner can't be given another role, disabled or removed. |
| **Disable / enable** | A disabled account is signed out at once and can't sign in; its history stays. |
| **Remove** | Signs the account out and deletes it. |

Admins can't change an owner, make anyone an owner, or change their own role. Only owners can.

![Settings → Team](screenshots/team.png)

## Roles (0.27.1)

| Role | Can |
|---|---|
| **Owner** | Everything, in every project: also create, rename and delete projects, and manage other owners. |
| **Admin** | Everything in the project, plus API keys and the MCP token, settings (redaction, integrations, email, AI provider, plan, LLM and SQL Server), status pages and the team. |
| **Member** | Looks into and works on problems: resolve and ignore errors and leaks, issues and tickets, incident updates, alert rules and SLOs, Ask Obzeri. |
| **Viewer** | Sees everything (secrets are never shown to anyone), changes nothing, and can't ask Obzeri (it costs AI tokens). |

The dashboard hides or locks what your role can't do, and says what it would take. The server refuses it either way.

![What a viewer sees](screenshots/viewer.png)

### A different role in one project

Everyone except owners has a **default role** for every project, and can have a different one in a given project: in **Settings → Team**, click the **Projects** column. For example, a member who is an admin in Marketing, or a viewer with **no access** to Staging. A project someone has no access to isn't listed for them, and naming it is refused.

Things that exist once per server (the team, projects, email, the AI provider and the plan) go by the default role.

### How it works

Every API route that changes something names the **permission** it needs (`data.triage`, `ask.use`, `alerts.manage`, `status.manage`, `keys.manage`, `settings.manage`, `team.manage`, `projects.manage`); reads need `data.view`. A role is a preset bundle of permissions. A route that changes something and names no permission stops the server from starting, so a new one can't ship unguarded. The list is in `packages/server/src/permissions.ts`.

Custom roles (your own bundles), roles per environment or tenant, and roles from SSO groups are planned for Obzerver Plus.

## Your account

At the bottom of the sidebar: your name opens **Your account**.

- **Password:** needs the current one. Changing it signs out every other device.
- **Signed in:** every device, with its browser, address, when it signed in and when it was last used; sign any of them out, or **everywhere else** at once.
- A device stays signed in for 30 days after it was last used.

![Your account](screenshots/account.png)

## Locked out

When nobody can sign in (the only owner forgot their password), the server's administrator runs on the server:

```bash
obzerver users                      # the accounts
obzerver users reset dana@acme.io   # prints a link to set a new password
```

In Docker: `docker exec obzerver node dist/cli.js users reset dana@acme.io`.

## What is stored

| | |
|---|---|
| **Passwords** | scrypt (N=16384, r=8, p=1) with a random salt per account. At least 10 characters, not the email, not an obvious one. |
| **Sessions** | A random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` when the public URL is https). Only its SHA-256 is stored, so a copy of the database can't be used to sign in. Signing out deletes it on the server. |
| **Invite and reset links** | Random 256-bit tokens, stored as SHA-256, single use, expiring. |
| **Wrong passwords** | 10 per 15 minutes, per address and per account; an unknown email gets the same answer, in the same time, as a wrong password. |

## API

| | |
|---|---|
| `GET /api/auth` | Whether sign-in is required, whether you are signed in, who you are (with your role and per-project roles), whether the first account is still to be created, and what each role may do |
| `POST /api/auth/login` | `{ email, password }` (before the first account: `{ password }`) |
| `POST /api/auth/setup` | The first account: `{ name, email, password, currentPassword? }` |
| `POST /api/auth/logout` | Ends this session |
| `GET /api/auth/link/:kind/:token`, `POST /api/auth/invite/:token`, `POST /api/auth/reset/:token` | Invite and reset links |
| `GET /api/account`, `POST /api/account/password`, `DELETE /api/account/sessions/:id`, `POST /api/account/sessions/revoke-others` | Your account |
| `GET /api/team`, `POST /api/team/invites` (`{ email, role }`), `DELETE /api/team/invites/:id`, `POST /api/team/:id/reset`, `POST /api/team/:id` (`{ role?, disabled? }`), `PUT /api/team/:id/projects` (`{ project, role }`; `role: null` for the default), `DELETE /api/team/:id` | The team (owners and admins) |

Read keys can't reach `/api/account` or `/api/team`.

A request your role doesn't allow gets `403` with what it takes, for example `Your role (viewer) can't do this: it takes a member or above.`

## Per person (0.27.4)

### Your own MCP tokens

**Account → MCP tokens.** Each person makes their own tokens for Claude Code, Cursor or any MCP client. A personal token:
- acts as its person, with their role, in the projects they can see: add `?project=<slug>` to the MCP URL for one other than Default (one MCP server entry per project);
- stops working when the account is disabled or removed, or the token is revoked;
- shows when and where it was last used.

The project's shared token (Integrations → MCP server) still works, but anyone who has it gets in: prefer personal ones.

![Account → MCP tokens](screenshots/account.png)

### Who did what

Every change made through the dashboard or the API by a signed-in person is written down: who, when, in which project, from which address, and what, in words ("resolved an error", "rotated API key #3", "invited noa@acme.io as admin"). Refused and failed requests are not. Since 0.28.2, sign-ins, sign-outs and **failed sign-ins** (by the email tried) are written down too.

- **On the page of the thing:** errors, secret leaks and issues say who last changed them: *Resolved by Dana Levi · 2h ago*.
- **Settings → Activity** (owners and admins): every change in the last 7 days, by day, filtered by person or project.

Kept for 90 days.

![Settings → Activity](screenshots/settings-activity.png)

### The audit log ![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square)

With Obzerver Plus (0.28.2), Settings → Activity becomes the **audit log**:
- **Everything kept**, not only the last 7 days: 90 days to 3 years (a year by default), set at the bottom of the log.
- **Search** (any text: "issue #12", "API key", an IP address), and filters: changes, sign-ins or failed sign-ins; a person; a project; a time range.
- **Export** what you filtered as **CSV** or **JSON**, for an auditor or a SIEM. Cells are made safe to open in a spreadsheet. Each export is itself written down ("exported 1,204 audit log entries (CSV)").
- If the license ends, nothing kept is deleted; the tab shows the last 7 days again.

| Endpoint | |
|---|---|
| `GET /api/audit` | `kind` (`all`, `changes`, `signins`, `failed`), `q`, `user`, `who` (an email, for failed sign-ins), `project`, `from`, `to`, `limit`, `before` (an entry's id, for the next page) |
| `GET /api/audit/export` | The same filters, and `format` (`csv` or `json`); at most 100,000 entries |
| `PUT /api/audit/settings` | `{ keepDays }`, 90 to 1095 |

Owners and admins only (`settings.manage`).

![The audit log](screenshots/audit-log.png)

### Ask Obzeri per person

- **Usage → Ask Obzeri → By person:** questions, tokens and cost this month, per person, and today's use.
- **Daily share per person:** what one person may use a day (in tokens, or dollars with prices). Past it, they're told so until 00:00 UTC; the team's daily and monthly budgets still apply.
- The conversation in a tab is cleared on sign-out, so the next person starts fresh.

| Endpoint | |
|---|---|
| `GET /api/account/tokens`, `POST /api/account/tokens` (`{ name }`), `DELETE /api/account/tokens/:id` | Your MCP tokens |
| `GET /api/activity` (`?user=`, `?project=`) | The last 7 days (owners and admins) |
| `GET /api/activity/last?targets=error:<fp>,issue:<id>` | The latest change to each, in this project |

