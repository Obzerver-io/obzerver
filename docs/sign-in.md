# Sign in with Google, Microsoft or GitHub (0.27.3)

![Plus](https://img.shields.io/badge/Plus-ff3d7f?style=flat-square) **Since 0.28.1:** Google, Microsoft and GitHub are free; any OpenID Connect provider and joining by email domain are Obzerver Plus (without a license they aren't offered, and an OpenID Connect provider set up before stops signing people in). [Free vs Plus](plus.md).

People sign in to Obzerver with an account they already have, instead of (or as well as) a password. Any OpenID Connect provider works too: Okta, Auth0, Keycloak, Authentik, Google Workspace and others.

Set it up in **Settings → Sign-in → Auth providers** (owners and admins). It is one setting for the whole Obzerver, not per project.

![Settings → Sign-in](screenshots/settings-sign-in.png)

## Before you start: https

Providers only send people back to an **https** address (or `localhost`). Set `OBZERVER_PUBLIC_URL` to the address people use, for example `https://obzerver.acme.io`. The redirect URL each provider needs is built from it, and shown in Settings → Sign-in with a Copy button.

On a server without https, passwords keep working as before.

## Setting up a provider

Each provider needs a **client ID** and **client secret** from an app you register with it, with Obzerver's **redirect URL**: `https://<your Obzerver>/api/auth/sso/<provider>/callback` (for example `…/api/auth/sso/google/callback`).

| Provider | Where |
|---|---|
| **Google** | Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID. Application type: Web application. Add the redirect URL under Authorized redirect URIs. |
| **Microsoft** | Microsoft Entra admin center → App registrations → New registration. Platform: Web, with the redirect URL. Then Certificates & secrets → New client secret, and Token configuration → Add optional claim → ID → `email` and `xms_edov` (see below). |
| **GitHub** | GitHub → Settings → Developer settings → OAuth Apps → New OAuth App. Authorization callback URL: the redirect URL. Then Generate a new client secret. |
| **OpenID Connect** | Create a web application in your provider, with the redirect URL and the scopes `openid email profile`. In Obzerver, enter its issuer URL (Obzerver reads `/.well-known/openid-configuration`). |

**Microsoft tenant:** `common` lets in any Microsoft account (work, school or personal). Your tenant ID or domain lets in only your organization's accounts.

A provider can be turned off without removing it: it disappears from the sign-in page, and people who connected it can sign in again once it's back.

## Logos on the buttons

"Continue with Google" and the others are white buttons with the provider's logo. Obzerver doesn't ship the logos: put each company's official sign-in asset in the dashboard's `public/logos/` as `google.svg`, `microsoft.svg` and `github.svg` (see the README there), following their branding rules. Without one, the button shows a plain sign-in icon.

## Who gets in

Signing in with a provider never creates an account by itself. A person gets in when one of these is true:

1. **They connected this provider before** (found by the provider's own id for them, even if their email there changed).
2. **An account has the same email**, and the provider confirmed the email. The provider is connected to that account.
3. **They have a pending invite** for that email. The invite is used up, with its role.
4. **Their email domain may join** (Settings → Sign-in → Join by email domain), for example `acme.com` as Member. Anyone with a confirmed email at that domain gets an account with that role. Public mail services (gmail.com, outlook.com and the like) can't be added: anyone can get an address there.

Anyone else is told there is no account for their email, and to ask an admin for an invite. Disabled accounts stay out.

**Confirmed emails:**

| Provider | Confirmation |
|---|---|
| Google, OIDC | the `email_verified` claim |
| GitHub | the primary email, only if GitHub verified it |
| Microsoft | personal accounts are verified by Microsoft; for work and school accounts, the app must ask for the `xms_edov` optional claim, which says the organization owns the email's domain (a tenant's admins can otherwise set any email) |

## Your account

An account that signs in only through a provider can **set a password** on **Account**, without a current one. (0.27.4 took the connect/disconnect list off Account: a provider is connected by signing in with it.)

**Settings → Team** shows how each person signs in, for example *Password · Google*.

## How it works

- The authorization-code flow with PKCE (S256), a one-time `state` that expires after 10 minutes, and a `nonce` for OpenID Connect.
- The code is swapped for tokens directly with the provider, over TLS, with the client secret. The ID token is then checked for issuer, audience, expiry and nonce. (OpenID Connect allows TLS in place of the token's signature for this flow.)
- Failed sign-ins count toward the same per-address limit as wrong passwords.
- Client secrets are kept in Obzerver's own database, like the SMTP password, and are shown masked.

| Endpoint | |
|---|---|
| `GET /api/auth/sso/:id/start` | Sends the browser to the provider (`?link=1`: connect it to the account signed in) |
| `GET /api/auth/sso/:id/callback` | Where the provider sends the browser back |
| `GET /api/settings/sso` | The providers (secrets masked), who may join, and the redirect URL base |
| `POST /api/settings/sso/providers`, `PUT …/:id`, `DELETE …/:id` | Add, change (`{ enabled }` turns it off), remove |
| `PUT /api/settings/sso/join` | `{ domains, role }` |
| `DELETE /api/account/identities/:id` | Disconnect a provider from your account |

## Coming in Obzerver Plus

For companies that need to control who gets in: required sign-in through your identity provider with passwords turned off, provider groups mapped to Obzerver roles, SCIM to remove people who leave, and SAML.
