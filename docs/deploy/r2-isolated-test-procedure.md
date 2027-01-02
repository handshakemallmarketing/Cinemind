# Running the six live R2 tests against an isolated Cloudflare bucket

Status: **procedure only. It has not been run.** The tests in `apps/api/test/r2-live.test.ts` skip without settings and a skip proves nothing. Creating the bucket and keys is the owner's action; this session did not create any Cloudflare resource.

## What to create (in the owner's Cloudflare account, nothing shared with staging or production)

1. A new R2 bucket used only for tests, e.g. `cinemind-r2-test-<date>`. No public access, no custom domain, no lifecycle rule that keeps data.
2. An R2 API token **scoped to that one bucket**, with Object Read & Write only (no bucket admin, no other buckets, no account-wide permissions). Set an expiry of 7 days.
3. Do not reuse any key that staging or production uses.

## How to run

```bash
R2_ACCOUNT_ID=<32-char account id> R2_BUCKET=<the test bucket> \
R2_ACCESS_KEY_ID=<scoped key id> R2_SECRET_ACCESS_KEY=<scoped secret> \
pnpm vitest run apps/api/test/r2-live.test.ts
```

Give the secret to the shell only for that command; never write it into a file, the repository or a log. Every object the tests make sits under a random company id and the tests delete it at the end.

## What counts as a pass

All six tests run (none skipped) and pass, and the bucket is empty afterwards (list it once by hand). Record in `CM-CERTIFICATION-EVIDENCE.md`: date, commit SHA, the six test names, and "bucket empty after". Then delete the token and the bucket.

## What a pass does not show

Behaviour under a Cloudflare outage, signed-URL expiry against Cloudflare's clock, or the production bucket's permissions. Those need their own checks.


## Storage interruption (corrected 2026-12-28)

Use reversible failure injection only: set the API's R2 secret to a wrong value, observe that the new deployment refuses to start and the old one keeps serving, then restore the real secret. Never revoke the token to simulate an outage.
