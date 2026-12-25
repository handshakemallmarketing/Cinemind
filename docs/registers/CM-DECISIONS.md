# CM decisions — append-only engineering record

Historical accepted ADRs remain under `docs/adr/` and are not superseded by this register.

- CM-002-INC1-01 (implementation decision, 2026-12-22): amend the existing PR #4 against main; preserve both historical version rows and existing branch history. Do not merge/deploy or enable providers.
- CM-002-INC1-02: current development graph approval checks may use the latest DNA reachable through its mutable carry-forward edges. This is NOT a production lineage decision. Future production revision must bind exact approved input versions and rights, not a moving latest pointer.
- CM-002-INC1-03: distinguish an open approval record (eligible for terminal stale event) from currently usable creative approval (rights still valid, references present), so read-time denial cannot suppress durable invalidation.
- CM-002-INC1-04: existing name-only migration ledger adopts hashes on first verified run; subsequent drift is fatal. This cannot establish what bytes previously ran, and real upgrade requires backup/reconciliation.
- CM-002-INC1-05: destructive development entrypoint requires explicit opt-in for a local named dev database; refuse production test-session configuration. Real authentication is not enabled by this change.
- Owner configuration decision still needed for default main, protected branch/required CI/independent review and release policy; do not weaken any controls.

- CM-002-INC2-01: draft production contexts use append-only `production_contexts`, explicit exact registry version IDs, database-derived canonical manifest with SHA-256 over PostgreSQL 16 JSONB text, and prior context revision as replacement lineage. Do not reconstruct production history from mutable carry-forward links or attach authorization to a draft. Future readiness evaluation must bind exact context hash and input manifests.
- CM-002-INC2-02: rights eligibility for a current creative approval requires uninterrupted coverage from approval creation; overlapping/adjacent grants combine, rights cannot apply before grant record creation for this calculation, and lapsed approvals require a fresh review. A sweep may add evidence but is not necessary to deny use.
- CM-002-INC19-01 (my choices, for the owner to confirm or change): rights name what they allow. Four uses: `internal_review` (creative review, choosing takes, simulated runs, private previews), `live_generation` (sending material to an outside provider), `private_export`, `public_release`. A record that names no use covers nothing; it is refused at creation, and older records that name nothing cover nothing. Places are two-letter country codes in capitals or `WORLD`, nothing finer. Only uses that leave the building (`private_export`, `public_release`) also need places, and one record must cover every declared place; records are not added together. A project says where its film will be shown in its release territories, kept as dated revisions. Consent is still a free-text reference and there is still no rights submission or verification workflow. Reason for the strict reading: records are never edited, so a record that is too wide cannot be narrowed later.

- CM-002-INC20-01 (my choices, for the owner to confirm or change): service identities are members that are always `editor` with assigned access and no projects, so they can never decide or issue credentials; credentials are issued only by an owner, only for service identities, last 1 to 365 days (default 90), are shown once and stored only as a SHA-256; failure is always the same 401. Not decided and not built: how people sign in (OIDC provider and cookies) and how the first production credential is made. No credential exists outside test databases.
- CM-002-INC21-01 (my choices, for the owner to confirm or change): consent proof is evidence (kind, SHA-256 of a document held outside the system, signatory, date signed) plus a check by a different owner or director than anyone who recorded the rights or attached proof. A record counts for generation, export and release only when its latest check is VERIFIED and no evidence was added after it; internal review never needs it. The main consequence: a company with one owner and no director cannot clear anything for external use. The system stores no documents.
- CM-002-INC23-01 (my choices, for the owner to confirm or change): the object-store adapter is written against a six-call client interface and tested only against an in-memory stand-in. Uploads are read once into a private file and that file is published; permanent copies are created only if the name is free; reads are checked against the hash in the name. No AWS SDK was added, no real client was written, no bucket or credential exists, and nothing selects the adapter.
- CM-002-INC24-01 (my choices, for the owner to confirm or change): a shot can move to another scene of the same film, to the end of that scene. Only a shot with no production context, specification or take can move, because those were made against its scene's continuity. This opens the `shots` table to changing exactly two columns (`scene_id`, `position`), where it was fully append-only; the database refuses every other change, a move to another film, and a move of a shot with work, whichever route asks. Every move is logged and the log cannot be changed. Not built: choosing a position inside the target scene, reordering shots within a scene, and moving a shot that has work (that would need its specs and takes marked stale, which is a bigger decision).
- CM-002-INC25-01 (my choices, for the owner to confirm or change): picture and sound are added to a timeline from a list of the company's checked media (`GET /v1/media`), at the end of the chosen track and at the file's full length, then shortened if needed. Media belongs to the whole company, not to a film, so the list needs access to all films, like every other media route; a person limited to some films can edit a timeline but cannot add new media to it. Files have no names yet, so each is shown by its length, type, date added and short ID. Not built: choosing where on the track to put it, choosing a start point inside the file (trimming the front), still images, and uploading from this screen.
- CM-002-INC26-01 (my choices, for the owner to confirm or change): a screenplay line is spoken either by one of the film's saved characters or by a typed name, never both. Choosing a character clears the typed name; going back to "not a saved character" clears the character and the name must be filled in. The choice is listed as "Role (played by Actor, kind)", which shows the actor's name and whether they are synthetic, licensed or real to anyone who can already read the character. Not built: creating a character from the screenplay screen, and showing a character's rights state beside the name.

## Owner confirmation of the seven design choices (2026-12-23)

The owner went through CM-002-INC19-01, INC20-01, INC21-01, INC23-01, INC24-01, INC25-01 and INC26-01 in the session and confirmed each as built, choosing the recommended option every time. No change was asked for. This is the owner's confirmation of the design; it is not a review of the code, and Codex was over its limit, so these increments still have no independent code review.

| ID | Subject | Confirmed | What the owner accepted, including the cost |
|---|---|---|---|
| CM-002-INC19-01 | Rights uses and territories | Yes, as built | Strict: records name their uses; export and release need countries; one record must cover every declared country; records are never added together. |
| CM-002-INC20-01 | Service credentials | Yes, as built | Service identities are editors only, owner-issued, 1 to 365 days (default 90), shown once, stored as a hash. People sign-in and the first production credential are still undecided. |
| CM-002-INC21-01 | Consent proof | Yes, as built (two people) | A different owner or director must check the proof. A company with one owner and no director cannot clear anything for outside use until it adds one. |
| CM-002-INC23-01 | Object-store adapter design | Yes, design only | No real client, bucket or credentials exist; which store to use is still open. |
| CM-002-INC24-01 | Moving shots | Yes, as built | Only shots with nothing built on them move, to the end of another scene; two columns of `shots` are now updatable by the app. |
| CM-002-INC25-01 | Adding media to a timeline | Yes, as built | Media is company-wide, so people limited to some films cannot add new media; files have no names yet. |
| CM-002-INC26-01 | Who speaks a line | Yes, as built | A saved character or a typed name, never both; the actor's name and kind are shown beside the role. |

Still open and not decided by this confirmation: who signs in and how, the object store and its credentials, authorised fixture media for the Elmina proof, an independent human reviewer, and whether the system should store consent documents.

## Owner decisions on how people sign in (2026-12-23), CM-002-INC27-01

Chosen by the owner in the session. Nothing is built yet, no account exists with any provider, and no credential, key or spend has been created.

| Question | Owner's choice | What follows from it |
|---|---|---|
| Kind of sign-in | A managed identity broker (a hosted service in the class of WorkOS, Auth0 or Clerk) speaking standard OIDC | The code is written against standard OIDC and a configured issuer, so the vendor can be swapped. The vendor is **not chosen yet**. A third party will hold users' emails; cost beyond a free tier is likely. The owner creates the account. |
| How a person gets in | Invitation, plus anyone may create a new company | Needs an invitation flow (owner picks role and film access) and a self-serve company creation flow with abuse limits. Creating a company is a new route into the system and needs its own threat review. |
| Second factor | Required for owners and directors | The server must check that an owner or director's sign-in was made with a second factor and refuse the role otherwise. Editors use the provider's normal method. |

Design I will build, once the owner says go (my choices, to confirm): authorization-code sign-in with PKCE; a server-side session in an HttpOnly, Secure, SameSite cookie; a table linking the provider's issuer and user ID to a person ID; sessions revocable by an owner; tested against a local fake provider so no account or network is needed. The test sign-in stays off in production as now.

Open: which vendor, the account and its settings, and the first production credential.

Built (increment 27): the provider-neutral sign-in described in `docs/security/people-sign-in.md`, with these choices of mine for you to confirm: sessions last 7 days or 12 hours unused; a person may start at most 3 companies; invitations last 1 to 30 days (default 7), at most 200 open; the code is shown once and passed on by the owner because no email is sent; an owner cannot end another person's browser sessions (they remove the person from the company instead, which cuts them off at once); only `mfa`, `otp`, `hwk`, `swk`, `fido` and `webauthn` in the provider's `amr` count as a second step. Not decided: whether a verified email should be required to be on an approved domain for self-serve companies.

## Owner confirmation of the newer design choices (2026-12-24)

The owner asked in the session to confirm the newer design choices. They are recorded below as confirmed as built, each with what was accepted. This confirms the design, not the code: Codex is over its limit, so none of these increments has an independent code review, and no real identity provider has been tried. Two new IDs are written here for the studio screens and member removal, whose choices had been described in session summaries but not given IDs.

| ID | Subject | Confirmed | What the owner accepted, including the cost |
|---|---|---|---|
| CM-002-INC26-01 | Who speaks a line | Yes, as built | A saved character or a typed name, never both; the actor's name and kind are shown beside the role. |
| CM-002-INC27-01 | People's sign-in | Yes, as built | Managed OIDC provider (vendor not chosen); sessions last 7 days or 12 hours unused; people matched by provider user ID, never email; at most 3 companies a person may start, needing a verified email and a second step; invitations last 1 to 30 days (default 7), at most 200 open, code shown once and passed on by the owner because no email is sent; an owner cannot end another person's browser sessions (removing them from the company cuts them off); only `mfa`, `otp`, `hwk`, `swk`, `fido` and `webauthn` in the provider's `amr` count as a second step, and a vendor that does not report `amr` would make owners unable to work. |
| CM-002-INC28-01 | Studio sign-in page and company chooser | Yes, as built | Signed-out people see a Sign in link, or are told sign-in is not set up; people choose, start or join a company; a company where a second step is owed cannot be chosen; a development session skips all of it. Only tried against canned server replies and a server with no provider. |
| CM-002-INC29-01 | Owner's invitation screens | Yes, as built | Owners only; the code is shown once and cannot be recovered (withdraw and re-invite); the list never has it; no email is sent. |
| CM-002-INC30-01 | People list and removal | Yes, as built | Owners only; a removed person gets status `removed` (separate from a machine's `disabled`), loses the company on their next request and loses their film access; their work stays; an owner cannot remove themselves, a machine, or someone outside the company; a company cannot lose its last owner; a removed person invited again returns as invited with none of the old access. Not built: changing roles or film access from the screen, a log of who removed whom. |

Still open and not decided by this confirmation: which identity vendor and account, whether self-serve company creation should be limited to approved email domains, a human reviewer, authorised Elmina fixture media, the object store and its credentials, and whether the system should store consent documents.

## Identity provider vendor (2026-12-24)

| ID | Subject | Decision | What was accepted, including the cost |
|---|---|---|---|
| CM-002-INC31-01 | Identity provider vendor | The owner chose **Auth0** as the first real provider to try. | Chosen on paper only: Auth0's own documentation says its ID token carries `amr` containing `mfa` after a second-step challenge in its hosted login, and that refreshed or silent logins leave `amr` out (our sign-in does neither: one sign-in per session, no refresh). Nobody has signed in through a real Auth0 account yet, and prices were not checked. **The choice is only confirmed when a real test sign-in with a second step shows `mfa` in the token** (`docs/security/auth0-setup.md`). If it does not, the vendor is reopened. **UPDATE 2026-12-25: confirmed by a real sign-in on the Railway staging copy** (see CM-DEP-E1 in the defect register): with the tenant's second-step policy on "Always", the studio read the second step as done (`second_factor` true) and let the owner start a company. The raw `amr` value was not read; the studio's own reading of it was. Nothing in the code is Auth0-specific, so changing vendor later stays a settings change. The owner creates the account and keeps its secrets; nothing secret goes in this repository or this chat. |

## Changing roles from the screen (2026-12-24, confirmed by the owner)

| ID | Subject | What I chose | Cost |
|---|---|---|---|
| CM-002-INC33-01 | Role changes | Owners only. You cannot change your own role (ask another owner), so an owner can never demote themselves out of the company. Promotion to owner gives every film and ends any film list; demotion and director/editor changes keep film access. A promoted person is asked for a second step at their next request. Done on the People page as a "Change" panel. **Confirmed by the owner (2026-12-24): keep the rule that an owner cannot change their own role.** | A company with one owner can only get a second owner by invitation or by this change, never by the owner stepping down; handing a company over means promoting the new owner first and then having them demote you. No record of who changed whose role. |

## Object store (2026-12-24)

| ID | Subject | What I chose | Cost |
|---|---|---|---|
| CM-002-INC34-01 | Object store | **Cloudflare R2, chosen by the owner** from R2, S3, Railway Buckets and Backblaze B2. Reason: its documentation covers the create-only upload and its atomic handling. Provisional until `r2-live.test.ts` has run against a real bucket and shown both the create-only upload and the store-side checksum. Added two pinned AWS S3 library packages (no new known vulnerabilities; the four reported ones were already in `next`'s copy of postcss). | R2's checksum behaviour and prices were not confirmed from its documentation. Lock-in is small: the six-call client is the only R2 code, and S3 would need a new wrapper of the same size. |

## Screenplay drafting (2026-12-25)

| ID | Subject | What I chose | Cost |
|---|---|---|---|
| CM-002-DRAFT-01 | AI screenplay drafting | **Built inside the spend controls against a simulated writer only, as the owner approved ("go with A and keep C as a small extra").** Drafts are quoted, reserved and settled like video jobs, count against the same ceiling (which starts at 0), are off per company until an owner switches them on, and arrive as an unreviewed revision. | Provisional until one real provider run. Real provider choice, and whether real scripts may leave the system, are the owner's and are not decided. |
| CM-002-DRAFT-02 | A film that already has scenes | **The owner chose to refuse** drafting and importing there (not replace). | An owner who wants a redraft must remove the scenes first. |
| CM-002-DRAFT-03 | Where the writer runs | Inline in the request. My call: the simulated writer answers at once. | A real writer needs a background worker and a status page before it is switched on. |
| CM-002-DRAFT-04 | The paste-in extra | Not gated by the drafting switch: it sends nothing and spends nothing. Pasted ids are dropped, so pasted elements are new. My call. | An owner who wants import gated can ask. |
| CM-002-SEC-01 | The second sign-in step | **The owner chose a per-company setting, for all companies** ("A, for all companies"). Required by default; an owner can make it optional for their own company, and can switch it back on only while signed in with a second step. A company with no stored setting is treated as requiring it. Editors were never asked. Starting a company still needs a second step. | Owners and directors of a company that switched it off can get in with a password alone, and the sign-in provider's own policy must also stop forcing it. |
