# Proof of consent for rights (increment 21)

A rights record says what is allowed. Until now nothing showed that the permission was real: `consent_ref` is free text anyone could fill in. This adds proof and a second person's check.

## What exists

**Evidence.** An owner or director attaches evidence to a rights record: its kind (signed release, licence agreement, contract, public-domain notice, other), the SHA-256 of the document, who signed or granted it, the date signed (not in the future), and an optional note. The document itself is **not stored here**. The hash lets the exact file be matched later. Evidence is append-only.

**Verification.** A different owner or director then checks it and records VERIFIED or REJECTED (a rejection needs a reason). The person who recorded the rights, and anyone who attached proof, cannot be the one who checks it. Checks are append-only; the latest one counts.

**What it changes.** A record counts for **live generation, private export and public release only once it is verified**. Looking at material inside the company (creative review, choosing takes, simulated runs, private previews) never needs it, so approvals are unaffected.

A verified record goes back to waiting if **more evidence is added after the check**, so a check always covers everything attached when it was made. A rejection takes the record out until a later check verifies it.

**What the owner sees.** Each rights record shows where it stands: `no_evidence`, `awaiting_verification`, `verified` or `rejected` (`GET /v1/rights/:id/consent`, and on the asset's rights list). A decision that is held up for this reason says so: `RIGHTS_CONSENT_NOT_VERIFIED`, "Attach the signed release or licence to the rights record, then have a different owner or director verify it."

Ended (revoked) rights take no more proof or checks. Another company sees none of it.

## What it does not do

- **No document storage.** The system holds a hash and a description, not the file. If the file is lost, the proof cannot be re-read, only matched.
- **No check that the hash is of a real document or that the signatory is who they say.** A person checks it; the system cannot.
- **A company with one owner cannot get external uses.** A second owner or director is required. I chose this as the safe default, and it is the main choice for you to confirm (CM-002-INC21-01).
- **No expiry of a check, and no reminder** when evidence is old.
- **No link to the actor's identity.** Evidence attaches to a rights record, not to the person depicted.
- **No live generation or export decision exists yet,** so this blocks nothing real today beyond the readiness answers.

## Evidence

`apps/api/test/rights-consent.test.ts` (11 tests). Each rule was switched off in turn and failed its own test: consent never required, internal use also needing it, later evidence ignored, oldest check winning, self-verification allowed, verifying with no proof, an editor attaching proof.
