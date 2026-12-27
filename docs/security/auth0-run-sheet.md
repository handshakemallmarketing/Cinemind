# Run sheet: the first real sign-in, on your own machine

For the owner. Everything runs on your computer; nothing is deployed and nothing is sent anywhere except to your own Auth0 tenant. Wherever it says YOUR-TENANT-DOMAIN or YOUR-CLIENT-ID, use the two values from your Auth0 application page (they are not secrets, but they are kept out of this repository). Do the Auth0 side first (`auth0-setup.md`, steps 1 to 5). Keep your Client Secret and database password out of chat and out of any file in the repository.

**What was checked before writing this:** the migrate command, starting the server against a fresh database, and that the studio forwards the redirect, the session cookie, the `Origin` and the request header to the server unchanged. **What was not:** any step that talks to Auth0, a browser, or Safari. Expect to hit something; tell me exactly what you saw.

You need Node 22, pnpm 10.28 and PostgreSQL 16 on your machine, and a checkout of the branch `claude/m2b-design`. Use Chrome or Firefox (Safari does not keep the session cookie on plain http).

## 1. Install

```bash
pnpm install --frozen-lockfile
```

## 2. Make the database

Replace `OWNER` with a Postgres account that may create databases, and adjust host and port if yours differ.

```bash
createdb -U OWNER cinemind_local
```

```bash
OWNER_DATABASE_URL="postgres://OWNER@127.0.0.1:5432/cinemind_local" pnpm tsx packages/db/src/migrate-cli.ts
```

It prints "The database is up to date." Running it again is harmless. This creates the app's own database account, `cinemind_app`, which is allowed to log in but cannot change the schema or see across companies. Give it a password of your own (not shared anywhere):

```bash
psql -U OWNER -d cinemind_local -c "ALTER ROLE cinemind_app PASSWORD 'choose-a-password'"
```

## 3. Start the server

Type the secret and password when asked; they are not echoed or stored.

```bash
read -rs OIDC_CLIENT_SECRET; export OIDC_CLIENT_SECRET
read -rs APP_DB_PASSWORD; export APP_DB_PASSWORD
```

```bash
export DATABASE_URL="postgres://cinemind_app:${APP_DB_PASSWORD}@127.0.0.1:5432/cinemind_local"
export STORE_DIR="$HOME/cinemind-local-files"
export OIDC_ISSUER="https://YOUR-TENANT-DOMAIN/"
export OIDC_CLIENT_ID="YOUR-CLIENT-ID"
export OIDC_REDIRECT_URI="http://localhost:3000/api/v1/auth/callback"
export APP_ORIGIN="http://localhost:3000"
pnpm tsx apps/api/src/main.ts
```

The issuer **must keep its closing slash**. A password with special characters needs percent-encoding inside `DATABASE_URL`; a plain one avoids that. You should see "Listening on 127.0.0.1:4000. Sign-in is on." If it says "Cannot start: ..." the sentence says what to fix.

## 4. Start the studio (second terminal)

Make sure `NEXT_PUBLIC_DEV_SESSION` is **not** set in this terminal; it is a development bypass that skips sign-in.

```bash
unset NEXT_PUBLIC_DEV_SESSION
API_URL="http://127.0.0.1:4000" pnpm next dev apps/studio -p 3000 -H 127.0.0.1
```

## 5. Sign in as the first test person

1. Open `http://localhost:3000`. You should see a "Sign in" page, not the projects.
2. Press **Sign in**. You go to Auth0. Sign in with the first test person's password. The first time, Auth0 asks you to set up the one-time code (authenticator app); do it and enter the code.
3. You come back to the studio. Success looks like: "Signed in as <that email>." with nothing about a missing second step, and a way to start a company.
4. **Start a company.** You become its owner.
5. Check the result in two places:
   - `http://localhost:3000/api/v1/me` in the browser should show `"second_factor":true`.
   - In the terminal: `psql -U OWNER -d cinemind_local -c "select mfa, amr from person_sessions order by expires_at desc limit 1"`. `amr` should contain `mfa`. **Send me that line.** It holds no secret.

## 6. Invite and join

1. As the owner open **People**, enter the second test person's email, choose a role, and invite. Copy the code (shown once).
2. **Sign out.** Then sign in as the second test person (own password, own one-time code).
3. Choose **Join with a code**, paste the code. It should join. If you used a different email than the invitation, it should fail with a plain "that code does not work" message.
4. Sign out, sign back in as the owner, and open **People**: the second person is listed. Try **Remove**, confirm, and see them disappear.

## 7. If it does not work

| You see | Likely reason |
|---|---|
| "Cannot start: ..." | a setting; the sentence says which |
| Auth0 says the callback URL does not match | the address in Auth0's Allowed Callback URLs is not exactly `OIDC_REDIRECT_URI` |
| Back in the studio with "sign-in failed" | note the time; the server window shows what it refused (it never prints secrets) |
| "needs a second sign-in step" although you used a code | Auth0 did not report `mfa`; check that the MFA policy is "Always", then send me the `amr` line |
| Browser loops to the sign-in page | cookies blocked, or you are in Safari |
| `issuer in discovery does not match` | missing closing slash on `OIDC_ISSUER` |

## When you are done

Press Ctrl+C in both terminals. To remove everything: `dropdb -U OWNER cinemind_local`, delete `~/cinemind-local-files`, and (if you want) delete the throwaway Auth0 tenant. Nothing of yours is left in the repository.
