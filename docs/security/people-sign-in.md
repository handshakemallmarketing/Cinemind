# How people sign in (CM-002-INC27-01)

Status: built and tested against a stand-in provider inside the tests, with a studio sign-in page and company chooser (increment 28). **Not connected to any real identity provider, and not wired into a production entry point.** No account, key or spend exists.

## What it does

- **Standard OpenID Connect, authorization code with PKCE.** Nothing names a vendor. A server is given an issuer, client ID, optional client secret and redirect address (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, read by `oidcFromEnv`). Set none and sign-in is off; set some and the server refuses to start. An `http` issuer is refused.
- **The ID token is checked in full here:** signature against the provider's published keys (RS256 or ES256 only; never `none`, never a shared secret), issuer, audience, authorized party, expiry, issue time, not-before, and the nonce of *this* sign-in. Any failure answers the same 401 ("Sign-in did not complete") and sets no cookie; the real reason is only logged.
- **Each sign-in attempt is used once.** The state is stored as a hash, claimed before anything else happens, and expires in ten minutes. At most 2,000 can be open at once.
- **People are matched on the provider's own user ID (issuer + subject), never on email.** An email can change hands. Email is stored for display and for invitations.
- **The session is a server-side record.** The cookie (`cm_session`, HttpOnly, Secure, SameSite=Lax) holds an ID and a secret; only a hash of the secret is stored. A session ends after 12 hours unused or 7 days regardless, or on sign-out (one session) or sign-out-everywhere (all of that person's sessions).
- **Another website cannot act on a person's behalf.** A change made with a cookie must carry the studio's own header (`x-cinemind-request: 1`), and its `Origin`, if the browser sends one, must be the studio's. Requests that carry their own `Authorization` header never use the cookie.
- **The company is read on every request.** A person removed from a company loses it on their next request. A person in several companies chooses one (`POST /v1/auth/active-company`) from a list built only from their own memberships.
- **Owners and directors need a second sign-in step.** The server reads the provider's `amr` claim: `mfa`, `otp`, `hwk`, `swk`, `fido` or `webauthn` count; a password, an emailed link and a text message do not. A person who signed in without one can still see who they are and choose another company, but every company route of an owner/director company answers 403 `SECOND_FACTOR_REQUIRED`. **This only works if the provider reports `amr`.** If the chosen provider does not, no owner could ever work; that must be checked before choosing a vendor.
- **Starting a company** (`POST /v1/companies`): needs a verified email and a second step, and a person may start at most three. The creator becomes its owner.
- **Invitations** (`POST /v1/invitations`, owner only): for one email address, a role, and either all films or chosen films; 1 to 30 days (default 7); at most 200 open at a time. The code (`cmi_...`) is shown once and only its hash is kept. Accepting needs a signed-in person whose provider-verified email equals the invited address. Every way an invitation can fail answers the same 404. **No email is sent** (sending is not connected), so the owner passes the code on.

## How the database is arranged

The new tables hold people, not companies, so four of them (`person_identities`, `sign_in_attempts`, `person_sessions`, and the two functions) sit outside company row-level security, with narrow grants: the app role may read and insert, update only a few named columns, and delete only expired sign-in attempts. It cannot change a session's secret hash or an identity's issuer or subject. Looking across companies is done only through two functions that are handed the person's own ID by the server: `cm_companies_of` and `cm_create_company`. `invitations` is a normal company table with forced row-level security.

## What it deliberately does not do

- **No real provider.** Until an account exists and a real sign-in has been tried end to end, nothing here is known to work with a vendor. Vendors differ (claim names, key rotation, `amr`).
- **The studio screens are tested with fixed replies, not a real sign-in.** The browser tests show the real server answering "sign-in is not set up", and every other screen (sign in, choose a company, second step owed, start a company, join with a code, sign out, server unreachable) against canned answers. No browser has gone through a provider's own page and come back.
- **Studio screens (increment 28):** a signed-out person sees a Sign in link that returns them to the page they were on (only when the server says sign-in is set up, via `GET /v1/auth/status`); a signed-in person with no company, or who chose "Switch company", sees the chooser (own companies, start a company, join with a code); a company where a second step is owed cannot be chosen and says why. The top bar shows the company and role, Switch company and Sign out. A development build with a test session skips all of this and says "Development session".
- **No production entry point** reads the settings yet. Only `dev.ts` exists, and it uses test sessions.
- **An owner cannot end another person's browser sessions.** Sessions belong to the person, who may be in several companies. An owner can instead remove the person from the company, which cuts them off on their next request.
- **No audit trail of sign-ins,** no rate limit on the sign-in start beyond the open-attempt cap, no lock-out, no email change confirmation, no account deletion.
- **Provider keys and settings are cached in memory** (one hour and ten minutes). A key withdrawn by the provider can still be honoured for up to ten minutes.
- **Logging out at the provider does not log out here,** and the provider's own session length is not read.
- **The invitation address is trusted as typed by the owner,** lower-cased; there is no check that it is deliverable.
