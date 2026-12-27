# Authentication (increment 20)

This is what exists for signing in to the Cinemind API, what it guards against, and what is not built. Nothing here has been switched on anywhere: no credential has been created outside the test database, and production has no way to sign in until the owner decides how the first one is made.

## What exists

**Service identities.** A service identity is a member that is a machine (an importer, a render worker), not a person. An owner creates it. It is always an `editor` with `assigned` access and no projects, so it sees nothing until an owner assigns projects (the existing project-access route). The database refuses a service identity that is an owner.

Because approvals, rights, release territories and credential issuing are owner and director decisions, **a service identity can never decide anything or issue a credential**. That is the existing role check doing the work, not a new rule, and `auth.test.ts` shows it with well-formed requests.

**Credentials.** An owner issues a credential for a service identity: a label (what it is for) and a life of 1 to 365 days (default 90). The token looks like `cmk_<company>.<credential>.<secret>`. The secret is 256 random bits and is shown once, in the response that creates it (`Cache-Control: no-store`). Only its SHA-256 is stored, so a copy of the table cannot sign in as anyone. The database allows only revoking and "last used" to change after issue, never the secret, the expiry or the owner of the credential.

**Checking.** Before any route runs, the server looks the credential up inside its own company, compares the hash in constant time, and requires: not revoked, not expired, and the identity still active. Every way of failing looks the same (401 "Sign in first"), including a wrong secret, an unknown credential and another company's. The role is still read from the members table on every request, as before.

**Ending access.**
- Revoke one credential: `POST /v1/credentials/:id/revoke`. Takes effect on the next request. Revoking twice keeps the first time and person.
- Disable an identity: `POST /v1/service-identities/:id/disable` ends every credential it has at once. Work it already did stays on record.
- Expiry ends a credential by itself.

An owner can list credentials (`GET /v1/credentials`) with state (active, revoked, expired, identity disabled) and last used time. Nothing secret is ever returned.

## What it deliberately does not do

- **People's sign-in exists in the server but is not connected to anything real.** See `people-sign-in.md`. There is no provider account, the studio has no sign-in page, and the production server entry does not yet read the settings. The test sign-in is still off unless a server is built with it and is refused outright when `NODE_ENV=production`.
- **No first credential in production.** Only an owner can issue a credential, and an owner cannot sign in. Making the first one is a step for whoever runs the database, and I have not written or run it. This is the owner's decision, and the reason nothing is live.
- **No audit trail of sign-ins.** Issue, revoke and disable are recorded (who and when) and "last used" is kept to the nearest five minutes. Individual sign-ins are not logged.
- **No rate limiting or lock-out.** The secret is 256 random bits, so guessing is not the risk. Limits on request volume are a deployment question.
- **No rotation helper.** Rotate by issuing a second credential, moving the worker over, then revoking the first.
- **Assets, actors and rights still have no project owner,** so a service identity with assigned access cannot use them. That is a limit, not a hole.

## Evidence

`apps/api/test/auth.test.ts` (17 tests). Each rule was switched off in turn and its test failed: secret not compared, revocation ignored, expiry ignored, member status ignored, a person's account allowed, issuing open to directors.
