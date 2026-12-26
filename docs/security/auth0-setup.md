# Setting up Auth0 for the first real test sign-in

For the owner. This is a test setup on a throwaway tenant, not a production launch. Nothing here asks you to put a secret in this repository or in chat. Auth0's screens change names from time to time; if a label below is missing, look for its nearest neighbour and tell me what you saw.

## What you create (about 20 minutes)

1. **A tenant** at auth0.com on a free plan, with a name you do not mind being seen. Prices and the free plan's limits were not checked; read them before relying on it.
2. **An application** of type *Regular Web Application*. Note its **Domain**, **Client ID** and **Client Secret**. Keep the secret in a password manager, not in chat or in this repository.
3. **Allowed Callback URLs:** the studio's callback address on the machine you test on, for example `http://localhost:3000/api/v1/auth/callback`. It must match `OIDC_REDIRECT_URI` exactly. Plain `http` is accepted by our server for `localhost` and `127.0.0.1` only (see below); any other machine needs `https`. The provider itself (`OIDC_ISSUER`) is always `https`.
3a. **Allowed Logout URLs:** the studio's own address, with and without a closing slash, for example `http://localhost:3000, http://localhost:3000/`. **Sign out** sends the browser to Auth0's logout address and back here; without this entry Auth0 refuses to send it back and shows an error page (the studio session is still ended). If your Auth0 tenant's settings do not list an `end_session_endpoint` (open `https://YOUR-TENANT/.well-known/openid-configuration` and look for it), sign-out only ends the studio session, and Auth0 will remember the browser; sign-in always asks for the password again because it sends `prompt=login`.
4. **Multi-factor authentication:** *Security, Multi-factor Auth*. Turn on one factor (one-time password from an authenticator app is simplest) and set the policy to **Always**. If the policy is "Adaptive" or "Never", Auth0 will not always ask for the second step, and `amr` will not always contain `mfa`.
5. **Two test people** (*User Management, Users*): one you will make an owner, one to invite. Use email addresses you control, and mark them verified (invitations need a provider-verified email).

## What you tell me (none of it secret)

- The tenant **Domain** (for example `example.eu.auth0.com`).
- The **Client ID**.

The **Client Secret** goes straight into the server's settings (`OIDC_CLIENT_SECRET`) on your machine, never to me. If you would rather I never see the Client ID either, say so; it is not a secret by itself.

## The settings our server reads

| Setting | Value |
|---|---|
| `OIDC_ISSUER` | `https://<your Domain>/` , **with the trailing slash**. Without it sign-in refuses (`issuer in discovery does not match`). |
| `OIDC_CLIENT_ID` | the Client ID |
| `OIDC_CLIENT_SECRET` | the Client Secret (yours alone) |
| `OIDC_REDIRECT_URI` | exactly the callback URL you allowed in step 3 |

## What counts as success

Follow `docs/security/auth0-run-sheet.md`. The ID token is exchanged on the server, so the browser never sees it; there are three places to read the result instead:
- The studio says "Signed in as you@example.com" with no ", without a second step" after it, and lets you start a company.
- `http://localhost:3000/api/v1/me` shows `"second_factor": true`.
- The database keeps the provider's `amr` list for the session (the run sheet has the one command).

If `amr` contains `mfa`, the choice of Auth0 is confirmed. If the studio says a second step is needed even though you did one, or `amr` is missing or lacks `mfa`, the vendor is reopened (CM-VP-O2 in the defect register).

## How the server is started (increment 32)

`apps/api/src/main.ts` is the real entry point: `pnpm tsx apps/api/src/main.ts`. It seeds nothing, resets nothing, never accepts test sessions and does not run migrations. It reads, and checks before starting, these settings (`apps/api/src/config.ts`):

| Setting | Meaning |
|---|---|
| `DATABASE_URL` | the database address for the app's own account. An administrator account (`postgres`, `root`, `admin`) is refused, because it ignores company separation. |
| `STORE_DIR` | the folder for uploaded files, for trying it out on your own machine. Set this **or** the four R2 settings, never both: both is refused. |
| `R2_ACCOUNT_ID` | your Cloudflare account id: 32 letters and digits, shown in the Cloudflare dashboard |
| `R2_BUCKET` | the bucket's name: 3 to 63 lowercase letters, digits or hyphens |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | an access key limited to that one bucket. Keep it out of chat and out of the repository. All four R2 settings are needed; any one alone is refused and named. With R2 on, the server asks the bucket once at start and stops with a sentence if the bucket is not found, the key is refused or it cannot be reached. |
| `PORT`, `HOST` | default 4000 and 127.0.0.1 |
| `OIDC_*` | as above; none set means sign-in is off, some set means it refuses to start |
| `APP_ORIGIN` | required when sign-in is on: the studio's own address, no path. It must be `https`, except that plain `http` is allowed for exactly `localhost` and `127.0.0.1` (to try it on your own machine), and then `HOST` must stay on this machine (the default). The return address must be on it. Safari does not keep the session cookie on plain http, so use Chrome or Firefox for a local test. |

Any mistake stops the start with a sentence and never prints a password or secret. Nothing here has been deployed or run against Auth0.

## What is not built yet

Nothing deploys or hosts this server; where it runs, its database and its folder or bucket are open choices. No email is sent by sign-in or invitations, so an invitation code is handed over by you.
