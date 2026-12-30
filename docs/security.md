# Security: attacks seen in your traffic

**Diagnose → Security** has two tabs. **Secret leaks** is about secrets your own code writes to logs, errors and LLM prompts ([how it works](../README.md#secret-leaks-logs-errors-llm-prompts)). This page is about **Overview**, which lists attacks found in the requests your apps already report. There is nothing to install or turn on. Obzerver doesn't block anything: it shows who, what they tried, and whether it worked.

| What | When it is listed | When you are told |
|---|---|---|
| **Sign-in attacks** | 10 failed sign-ins within 10 minutes from one address, or on one account from several | At once, and again if one of the accounts that were tried then signs in |
| **Scanners** | A request for a private file (`/.env`, `/.git/config`, `/backup.sql`) or for software that isn't there (`/wp-login.php`) | Only if a private file was really served |
| **Suspicious input** | SQL, script, path traversal, shell commands and the like in a query string or path (or a body, when bodies are recorded) | Only if it broke a query in the database |

Requests are grouped by who sent them, so a thousand tries are one row. Scanners reach every public server all day; they stay on the page and wake nobody up.

**Suspicious input is not proof.** A search for `union select` on a site about SQL looks the same as an attack. What is close to proof is a value with a quote in it and a database that answers *syntax error* in the same request: that value was put into the SQL text, and the attack is marked **reached the database**, with the query. This works for an honest `O'Brien` too: the hole is the same.

## Who is told

Every project has the **Attack on an app** alert, in the app only until you add email or Slack to it. **Tell me about: every** adds scanners and stray input. In Simple mode it is the switch **Someone attacks my app**.

**Mark handled** closes an attack; if the same address comes back, it is listed as a new one. **Ignore** stops alerts about that address for good, for your own security tests.

## Sign-in requests

A `POST` to a path that ends like a sign-in is one: `/login`, `/auth/sign-in`, `/sessions`, `/api/auth/sign-in/email`, `/api/trpc/auth.login`. A `401`, `403`, `423` or `429` there is a failed try. For a route with a name of its own:

```ts
obzerver.init({ security: { signInRoutes: ['POST /enter'] } });
```

An app that answers a wrong password with `200` can't be followed this way: answer `401`.

## Addresses and accounts

- **An address is sent only with a sign-in, a probe or suspicious input**, and stored only with the attack or failed sign-in it belongs to, never with the request. It goes when your raw data does (7 days by default); failed sign-ins that never became an attack go after a day.
- **Accounts are pseudonyms** (`[EMAIL:7f3a9c21]`), the same ones as everywhere else, so searching logs for the real email finds them. See [redaction](redaction.md).
- **No addresses at all:** `security: { clientAddress: false }`. Sign-in attacks are then found per account only.

**Behind a proxy,** the address comes from `X-Forwarded-For`, read from the right and only past proxies on private networks, so a caller can't pass for someone else. Behind a CDN with public addresses, add its ranges, or every attack seems to come from the CDN:

```ts
obzerver.init({ security: { trustProxy: ['173.245.48.0/20', '103.21.244.0/22'] } });
```

## Apps on OpenTelemetry

The same rules run on the server, on `url.path`, `url.query`, `client.address` and the status code. Without `client.address`, scanners and input are listed under an unknown address, and sign-in attacks aren't found. A private file that was served isn't recognized, because OpenTelemetry doesn't say what kind of answer it was.

## API

- `GET /api/attacks`, `GET /api/attacks/:id`, `POST /api/attacks/:id` with `{ "status": "resolved" | "ignored" | "open" }`.
- MCP and Ask Obzeri: `list_attacks`.
