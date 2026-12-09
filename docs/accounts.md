# Accounts (0.27.0)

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

## The team

**Settings → Team** lists every account. Owners manage the team; everyone else is a member.

| Owners can | |
|---|---|
| **Invite** | By email address. The invite is a link that works once, for 7 days. When SMTP is set up (Settings → Email), it is emailed; either way, the owner gets the link to pass on. A new invite for the same address replaces the old one. |
| **Send a reset link** | To someone who forgot their password: works once, for 24 hours. Setting a new password with it signs every device of that account out. |
| **Make owner / member** | There is always at least one owner: the only owner can't be made a member, disabled or removed. |
| **Disable / enable** | A disabled account is signed out at once and can't sign in; its history stays. |
| **Remove** | Signs the account out and deletes it. |

Members see everything in the dashboard and use it fully. Roles per project (owner, admin, member, viewer) arrive in **0.27.1**.

![Settings → Team](screenshots/team.png)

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
| `GET /api/auth` | Whether sign-in is required, whether you are signed in, who you are, and whether the first account is still to be created |
| `POST /api/auth/login` | `{ email, password }` (before the first account: `{ password }`) |
| `POST /api/auth/setup` | The first account: `{ name, email, password, currentPassword? }` |
| `POST /api/auth/logout` | Ends this session |
| `GET /api/auth/link/:kind/:token`, `POST /api/auth/invite/:token`, `POST /api/auth/reset/:token` | Invite and reset links |
| `GET /api/account`, `POST /api/account/password`, `DELETE /api/account/sessions/:id`, `POST /api/account/sessions/revoke-others` | Your account |
| `GET /api/team`, `POST /api/team/invites`, `DELETE /api/team/invites/:id`, `POST /api/team/:id/reset`, `POST /api/team/:id`, `DELETE /api/team/:id` | The team (owners) |

Read keys can't reach `/api/account` or `/api/team`.
