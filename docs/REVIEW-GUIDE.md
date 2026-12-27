# Guide for the human reviewer of PR #4

For a person who has not seen this work. It says what to read first, what each part must never do, how to run it, and what is **not** claimed. It makes no claim that the work is correct; it is meant to make it easy to find where it is not.

## Status in one paragraph

M2 is **NOT CERTIFIED** (`docs/registers/CM-M2-CERTIFICATION-REPORT.md`). Nothing is merged, deployed or spent, and no provider is enabled. Automated checks (CI, lint, typecheck, unit/API and browser tests) are green, but they are written by the same author as the code. Independent review so far came from an automated reviewer (Codex), whose last recorded review is of `1380acb` (authentication); its fixes landed in `af8ecc4`, and the registers do not show that Codex re-reviewed them. Codex then hit its usage limit. **Everything after `af8ecc4` (14 commits, 65 files, about 3,500 lines added, about 1,900 of them in `apps/api`) has had no independent review.** The owner confirmed the design choices behind it (`docs/registers/CM-DECISIONS.md`); that confirms the design, not the code.

Review the exact head you are given, not this text. To see the range:

```bash
git diff af8ecc4..<head>
```

## If you are not reading code

You can still review what this is *for*. Three things only the owner can judge, which no test can:

1. **Is each rule the one you want?** `docs/registers/CM-DECISIONS.md` lists every choice in plain sentences, including what each one costs (for example: a company with one owner and no director cannot clear anything for outside use). The newest section lists what you confirmed.
2. **Are the words right for the people who will see them?** Every message a person can see is written in plain words; read the screens in `docs/studio/` and the studio wording in the browser tests (`tests/e2e/*.spec.ts`), and say where a sentence would confuse an owner of a small company.
3. **Is anything missing that you assumed was there?** The "not built" lists in `docs/registers/CM-DEFECT-REGISTER.md` (entries ending in F1) are the honest gaps; tell me which of them matter before certification.

## Read in this order (highest consequence first)

| # | What | Where | What it must never allow |
|---|---|---|---|
| 1 | **People's sign-in** | `apps/api/src/oidc.ts`, `people.ts`, `routes/people-auth.ts`, migration `0028_people_sign_in.sql`, `docs/security/people-sign-in.md` | A forged, replayed or mis-targeted token signing someone in; one person reaching another company; an owner or director working without a second step; a cookie acting for another website; a session surviving removal. The new person tables sit **outside** row-level security on purpose, with narrow grants and two security-definer functions (`cm_companies_of`, `cm_create_company`); check those hardest. |
| 2 | **Invitations and member removal** | `routes/people-auth.ts` (invitations), `routes/members.ts` | Joining a company without the invited, verified email; a code working twice, after withdrawal or after expiry; a company left with no owner; removing someone from another company. |
| 3 | **Rights consent proof** | `routes/rights-consent.ts`, `rights.ts`, `policy.ts`, migration `0026_rights_consent.sql` | A record counting for generation, export or release without proof and a *different* person's check; an edited or widened past record. |
| 4 | **Moving a shot** | `routes/shots.ts`, migration `0027_shot_moves.sql` | Moving a shot that has work built on it; moving to another film; changing any column but `scene_id` and `position` (this opens one table that was append-only). |
| 5 | **Object-store adapter** | `object-storage.ts`, `storage.ts`, `docs/security/object-storage.md` | Serving or keeping bytes that do not match their name's hash; overwriting a permanent blob. Only tested against an in-memory stand-in. |
| 6 | **Media library and timeline** | `routes/media-library.ts`, `timeline.ts` | Listing media that failed checking; letting a picture run past its file. |
| 7 | **Studio** | `apps/studio/components/Account.tsx`, `app/team/page.tsx`, `ScreenplayEditor.tsx`, `ShotEdit.tsx`, `TimelineEditor.tsx` | Showing data to a signed-out person; losing a person's typed work; states shown only by colour. |

Everything earlier (the first 23 migrations, the policy engine, media decoding, simulated jobs) was reviewed by Codex across many rounds; its findings and the fixes are in `docs/registers/CM-DEFECT-REGISTER.md`.

## Questions I would most like answered

1. Is the ID-token check in `oidc.ts` complete? (Signature, issuer, audience, authorized party, expiry, issue time, not-before, nonce. Only RS256/ES256. Key cache: one hour, refreshed at most every 30 seconds for an unknown key ID.)
2. In migration `0028`, can the app role do anything across companies except through the two functions? Are the column-level `UPDATE` grants as narrow as they look?
3. Is anything reachable by a cookie that should need `Authorization`, or the reverse? Is the cookie-plus-header scheme enough against cross-site requests?
4. In `routes/members.ts`, the owner check runs **before** the lock that queues removals; the last-owner count after the lock is what stops two owners removing each other. Is that sound?
5. In `routes/people-auth.ts` (accepting an invitation), does every failure really read the same, and is anything learned from timing?
6. Tenant isolation more broadly: any route that reads or writes outside `withTenant`, or any module-level cache of company data?
7. Anything in the studio that fails when the network is slow or an answer arrives late?

## How to run it

Needs Node 22, pnpm 10.28, PostgreSQL 16 and FFmpeg. CI uses a Postgres service and installs FFmpeg 8; I ran FFmpeg 6.1.1, so a media difference between the two is possible.

```bash
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck
pnpm test
pnpm playwright test --trace off --workers=2
```

The database tests need `TEST_OWNER_URL` and `TEST_APP_URL` (see `.github/workflows/ci.yml`). Without a database they skip and prove nothing. The browser tests start the dev API (seeded demo company, test sessions on, simulated jobs only) and **two** studios, one with a development session and one without.

## What the tests are and are not

- The author wrote the tests. I also broke each new rule on purpose and confirmed a test fails; that shows the tests notice the break, not that the rules are right. Where a break survived, I strengthened the test and said so in the registers.
- **No real identity provider has been used.** Sign-in is tested against a stand-in provider written in this repository. Real vendors differ (claim names, key rotation, whether they report how a person signed in).
- **No real bucket, no real email, no provider spend, no production deployment.** Nothing sends a message to anyone.
- **Studio sign-in screens** are tested against canned server replies and a server with no provider; the invitation and member screens run against the real dev server.
- **Accessibility** is an automated scan (axe, WCAG 2.1 A/AA) plus a few hand-written keyboard checks. No one has used a screen reader.
- No load or timing testing beyond a few deliberate races.

## How to report

Comment on the PR against the exact head you reviewed, one finding per comment, with the file and line, what goes wrong, and how you would show it. Say which of the seven areas above you covered and which you did not; a partial review is useful if it says so. I will fix findings in reviewable commits and ask again on the new head. I will not merge; certification is the owner's decision.
