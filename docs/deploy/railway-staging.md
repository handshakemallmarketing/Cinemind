# Staging on Railway (2026-12-24)

Authorized by the owner ("pick a host and deploy"). This is a **staging** copy for trying the sign-in from a browser. It is not a production launch: M2 is NOT CERTIFIED, and nothing here has been reviewed independently.

## What exists

One Railway project, `cinemind-staging`, environment `staging`, in the owner's own Railway account (the one signed in as the owner's email, not the account that hosts the CRM).

| Service | What it is | Reachable from |
|---|---|---|
| `Postgres` | Railway's PostgreSQL template (image `postgres-ssl:18`) | the project's private network only |
| `api` | `apps/api/src/main.ts`, port 4000, on a 1 GB volume at `/data` (`STORE_DIR=/data/files`) | the private network only (no public address) |
| `studio` | the Next.js studio, port 3000, forwarding `/api/*` to `api` over the private network | public: `https://studio-staging-f32ae09b.up.railway.app` |

Both services build from `handshakemallmarketing/Cinemind`, branch `claude/m2b-design`. They were connected pinned to commit `9d35726`, but when the owner saved variables in the dashboard the `api` service redeployed at the branch head (`aae6ca9`), so **do not rely on the pin**: check the deployed commit in Railway (CM-DEP-O1).

Before every `api` start, a pre-deploy step runs `pnpm tsx packages/db/src/migrate-cli.ts`. It brings the schema up to date as the database owner and sets the app account's password from `APP_DB_PASSWORD`, which Railway generated itself (a 40-character random value that no one typed or saw).

## Settings (names only; values live in Railway)

- `api`: `HOST`, `PORT`, `STORE_DIR`, `RAILPACK_NODE_VERSION`, `APP_DB_PASSWORD`, `OWNER_DATABASE_URL`, `DATABASE_URL`.
- `studio`: `API_URL`, `PORT`, `NODE_ENV`, `RAILPACK_NODE_VERSION`. `NEXT_PUBLIC_DEV_SESSION` is not set, so the development sign-in bypass is absent.

## Sign-in

**Turned on and used once on 2026-12-25** (see CM-DEP-E1 in the defect register). The section below is how it was turned on.

### How sign-in was turned on (it started OFF)

No `OIDC_*` setting exists, so the server starts with "Sign-in is off" and no one can do anything (test sessions are not possible in this entry point). To turn it on, in the Railway dashboard, `api` service, Variables, add all of these together (adding only some stops the server with "half set up"):

- `OIDC_ISSUER` (with its closing slash), `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`
- `OIDC_REDIRECT_URI` = `https://studio-staging-f32ae09b.up.railway.app/api/v1/auth/callback`
- `APP_ORIGIN` = `https://studio-staging-f32ae09b.up.railway.app`

And in Auth0, add that same redirect address to the application's Allowed Callback URLs and the studio address (`https://studio-staging-f32ae09b.up.railway.app` and the same with a closing slash) to Allowed Logout URLs, which sign-out needs. The secret stays with the owner; it is never written to the repository.

## What was checked

From outside, after deploy: the studio address answers 200 with the studio page; `/api/v1/me` answers 401 (the API is reachable through the studio and refuses an unsigned request); a state-changing request with no sign-in is refused (401). From Railway's logs: the schema migration ran, the app account's password was set, and the API reported "Listening on :::4000. Sign-in is off."

## Known differences and limits

- **PostgreSQL 18, not 16.** Every test in this repository ran on 16. Row-level security is the same, but this is not shown on 18.
- **Files are on a volume, not R2.** The R2 client is built but not run against a real bucket (CM-R2-O1). A volume is one copy on one machine; there is no backup.
- **Not shown:** a real sign-in, the `amr` result, or any studio screen against this database.
- **Anyone who can sign up at the Auth0 tenant can start a company here.** Turn off sign-ups in Auth0 (or restrict the connection) before turning sign-in on.
- **Cost:** three small services and a volume on the owner's Railway plan. Delete the project to stop it.

## Taking it down

Delete the project `cinemind-staging` in Railway. That removes the database, the volume and both services. Nothing else in the owner's account was touched.
