# CM acceptance register — increment 1

Baseline PR #4 `71dfd8b3b62f7c3e3ca35339e777516104ab7cce`: independent isolated PostgreSQL 16.16 Vitest 18 files/104 tests passed. Original GitHub Actions run 50964079545 green. These are baseline, not current-commit CI evidence.

Increment 1 working tree: local PostgreSQL 16.16 isolated `cinemind_test`, fixture-only, full Vitest 20 files / 118 tests passed, typecheck passed. Browser runner attempted but blocked at web-server startup by environment Unix IPC socket restriction (EPERM); no Playwright tests locally executed. GitHub Actions on PR head must independently rerun.

| Test IDs | Requirement | Preconditions and input | Expected / observed | Status and source |
|---|---|---|---|---|
| CM-J05A/B/C | D06 | Superseded DNA with revoked old refs; dependent approved shot without DNA approval; expire grant with no sweep and renew; read impact | Clear latest *development* reference usable for creative review; stale old dependent approval not revived; current false immediately, open true until terminal event | PASS `rights-review.test.ts` |
| CM-J03A | D05 | Editor embeds licence on actor; director same request | 403 with no side effects; director allowed/attributed | PASS `cast.test.ts` |
| CM-J07A | D03/D06 | Shot linked to DNA without any live references | 409 missing reference | PASS `rights-review.test.ts` |
| CM-J08A | D02/D04 | Add a dependency to approved shot with upstream/downstream relation and independent shot | Affected approvals stale; independent intact | PASS `propagation.test.ts` |
| CM-J17A/B | D09 | Populated M1 fixture with two tenants and multiple project/script/shot versions; legacy ledger, drift injected | 10 registry entries with original hashes and preserved data; tenant scope; rerun stable; corrupted checksum refused | PASS `migrate-upgrade.test.ts` |
| CM-J20A/B/C | D10 | Prod environment/test bearer; remote/mismatched DB or no reset opt-in | Startup/token rejected; reset refused; valid local isolated test accepted | PASS `dev-safety.test.ts` |
| CM-J21A/B | D11 | Invalid, fractional, negative, non-finite and unsafe amounts/caps, exact boundary | Fail closed, valid boundary allowed | PASS `spend.test.ts` |

Existing suites passed cross-tenant/RLS, duplicate requests, concurrent cycle prevention, approvals, rights revocation, version propagation, mock timeline, asset and no-outbound checks. The isolated baseline and candidate were tested, not a production deploy. The exact submitted commit and Actions evidence are to be recorded on PR #4; source files above are part of this increment.

Outstanding mandatory matrix: purpose/territory, complete shot readiness, frozen historical lineage, explicit production-context approval binding, flashback, targeted screenplay/continuity invalidation, verified decoding and upload/promotion race, populated production-like backup restore, interrupted ingestion, restart recovery, private export and reproduced earlier film manifest. These are NOT passed by this increment.

## Increment 2 evidence

Increment 1 `ad17ded3d9978e7cba6ab72f0ce4e69ba6bc42a5`: GitHub Actions [51063602245](https://github.com/handshakemallmarketing/Cinemind/actions/runs/51063602245) completed success on all steps, including Playwright. Review nevertheless identified a renewal-gap defect. Increment 2 local PostgreSQL 16.16: 21 files, 123/123 Vitest tests passed and typecheck passed.

| Test ID | Requirement | Preconditions/input | Expected/actual | Evidence |
|---|---|---|---|---|
| CM-J05D | D06 | An approved dependent shot, prescheduled renewal, original grant expires, renewal starts after a gap; no sweep during gap | Old approval false despite present clearance; new approval true; later sweep permanently stales old only | PASS `rights-review.test.ts` |
| CM-J05E | D06 | Prescheduled renewal starts exactly at prior grant end | Uninterrupted coverage keeps approval current; sweep does not stale | PASS `rights-review.test.ts` |
| CM-J09A | D02 | Freeze script v1 shot context, advance development graph to script v2, explicitly create replacement | Original manifest/hash unchanged; revised context points to original and exact new script, stays draft-only | PASS `production-contexts.test.ts` |
| CM-J09B | D02/D04 | Reordered IDs, duplicates, cross-project/tenant inputs, direct DB writes | Stable hash for same inputs; reject duplicate, cross-tenant/project, UPDATE/DELETE | PASS `production-contexts.test.ts` |
| CM-J09C | D02 | Two simultaneous first context saves | One 201 and one 409, exactly one immutable row | PASS `production-contexts.test.ts` |

## Increment 3 evidence

Increment 2 `c9119748c4137b14e12e07be62ac421235863bf1`: GitHub Actions [51065464829](https://github.com/handshakemallmarketing/Cinemind/actions/runs/51065464829) and [51065452465](https://github.com/handshakemallmarketing/Cinemind/actions/runs/51065452465) completed successfully. Independent review found a decision timestamp race. Increment 3: isolated PostgreSQL 16.16, 21 files / 125 tests passed, typecheck passed.

| Test ID | Requirement | Preconditions/input | Expected/actual | Evidence |
|---|---|---|---|---|
| CM-J05F | D04/D06 | Hold tenant advisory lock, verify real blocked approval transaction, release after a scheduled rights term starts | 201; approval timestamp at/after term start; current remains true after sweep | PASS `rights-review.test.ts` |
| CM-J05G | D04/D06 | Hold tenant advisory lock, verify real blocked approval transaction, release after requested approval expiry | 422; no approval inserted | PASS `rights-review.test.ts` |

## Increment 4 evidence

Increment 3 `49d46cbaa70341c2f5566b2cb6bda801cf545fe8` GitHub Actions [51066869017](https://github.com/handshakemallmarketing/Cinemind/actions/runs/51066869017) and [51066854733](https://github.com/handshakemallmarketing/Cinemind/actions/runs/51066854733) completed successfully. Increment 4 local PostgreSQL 16.16: 21 files / 127 tests passed, typecheck passed.

| Test ID | Requirement | Preconditions/input | Expected/actual | Evidence |
|---|---|---|---|---|
| CM-J16A | D08 | Replace upload contents at the precise post-verification/pre-publication boundary; try upload writes on resulting blob | Exact staged bytes promoted, original hash retained; both upload writes/signing for blob key refused | PASS `assets.test.ts` |
| CM-J18A | D08 | Inject real DB INSERT failure after immutable blob publication; remove injection and retry | No asset row on failure, intent left QUARANTINED (committed before decoding) and source retained; retry safely reuses existing verified bytes and creates one asset | PASS `assets.test.ts` |
| CM-J20 | D08 | Declare plaintext as `image/png` with a matching checksum | 422 MEDIA_REJECTED, no asset version, QUARANTINED then REJECTED evidence; repeat completion replays the rejection without new evidence | `media.test.ts` (local PostgreSQL 16 and FFmpeg 6.1.1) |
| CM-J21 | D08 | Real PNG, JPEG, MP4 (H.264+AAC), WAV (PCM) and MP3 files; truncated PNG; corrupted PNG body; JPEG declared as PNG; MPEG-4 Part 2 video | The five valid files verify and record decoder version and actual streams; the four bad ones are rejected with a reason | `media.test.ts` |
| CM-J22 | D08 | Four simultaneous completions of one upload; a repeat completion after it finished | One asset version, one verified evidence row, one 201 and three 200 replays with the same IDs | `media.test.ts` |
| CM-J23 | D08 | Injected failure while recording the asset, then a new server instance retries | State stays QUARANTINED; the new instance finishes it from the saved state | `media.test.ts` |
| CM-J24 | D08 | Staged-upload removal fails after commit; another tenant reconciles; owner reconciles | Debt stays open and the file stays; other tenant's run touches nothing; owner's run removes it and resolves the debt | `media.test.ts` |
| CM-J25 | D08 | Pre-existing asset versions after migration 0014; unverified file requested for serving and as DNA reference; re-verify good and bad files | Each legacy version has exactly one `legacy_unverified` row and is unchanged; serving gives 409 and DNA gives 422 until re-verified; later rejection overrides an earlier pass | `migrate-upgrade.test.ts`, `media.test.ts` |
| CM-J26 | D04 | Approve creative review on a context, then replace a frozen input | Approval recorded with exact hash, approver and role; after the replacement it is no longer current ("inputs or rights changed") while the old context and approval rows are unchanged | PASS `context-approvals.test.ts` |
| CM-J27 | D03 | Ask for generation authorization, take selection and final export on an approved context | Generation refused with the unbuilt-check blockers listed (storyboard, continuity, provider capability); the other two refused as unavailable | PASS `context-approvals.test.ts` |
| CM-J28 | D04 | Decide on a superseded context, with a wrong hash, as an editor and as another company | 409 CONTEXT_SUPERSEDED, 409 HASH_MISMATCH (and the database trigger refuses a mismatched hash), 403, 404 | PASS `context-approvals.test.ts` |
| CM-J29 | D10 | Director assigned to project 1 calls 21 routes that touch project 2 | Every one answers 404 as for a missing project; the same calls on project 1 succeed | PASS `project-access.test.ts` |
| CM-J30 | D10 | Assigned director calls company-wide routes (new project, actors, rights, sweep, uploads, cleanup, media evidence) | 403 on each | PASS `project-access.test.ts` |
| CM-J31 | D10 | Remove, then re-grant, a project; widen to all; company B tries to manage company A's members | Removal effective on the next request, old record kept with who and when, re-grant is a new record; B gets 404; owners cannot be narrowed (API 422, database constraint) | PASS `project-access.test.ts` |
| CM-J32 | D07 | Save a manifest with an unknown field, a bad range, a wrong role, a duplicate file | 422 `INVALID_MANIFEST` listing every path; nothing saved | PASS `dna-schema.test.ts` |
| CM-J33 | D07 | Picture role on an audio file, voice sample on a picture, file list differing from the manifest | 422, nothing saved | PASS `dna-schema.test.ts` |
| CM-J34 | D07 | Approve a character with no front view, with unconfirmed AI details, or saved in the old format | 409 `DNA_NOT_READY` naming what to fix; a complete one is approved | PASS `dna-schema.test.ts` |
| CM-J35 | D07 | Change only a provider binding | Character hash unchanged; changing identity changes it | PASS `dna-schema.test.ts` |
| CM-J36 | FM | Dry garment at story time 10, wet at 50; flashback scene at story time 10 is the last scene in the edit | Flashback resolves dry; later scenes resolve wet | PASS `film-memory.test.ts` |
| CM-J37 | FM | Request a wet garment in the flashback scene | Conflict reported; snapshot refused; creative review blocked; clears when withdrawn; approved state never changed | PASS `film-memory.test.ts` |
| CM-J38 | FM | AI-proposed fact; clashing and replacing approved facts | No effect until approved with a reason; clash 409; replacement needs a reason | PASS `film-memory.test.ts` |
| CM-J39 | FM | New approved fact after a snapshot; then reject it; move a scene | Only affected snapshot goes stale, stored state unchanged, recovers after rejection, move marks it not current | PASS `film-memory.test.ts` |
| CM-J40 | PD | Edit one dialogue line after two shots cited it and a third in the same scene cited another line | Exactly those two shots reported and marked stale; third shot, other scene and all other elements untouched | PASS `screenplay.test.ts` |
| CM-J41 | PD | Reorder lines; remove a scene; reuse a removed ID; two saves from one base | Moved without invalidating shots; removal kept in history; reuse 422; one 201 and one 409 | PASS `screenplay.test.ts` |
| CM-J42 | PD | Compile specs with wrong beat, wrong-beat line, unlisted speaker, character missing from the context, unknown fields, unsupported instruction | 422 with paths; unsupported instruction kept and named; valid spec freezes exact versions and context hash | PASS `screenplay.test.ts` |
| CM-J43 | PD | Plan a take on a stale specification, then a fresh one | 409 `SPEC_STALE`; then take 1 and 2 planned; database refuses any status but planned | PASS `screenplay.test.ts` |
| CM-J44 | PE | Ask for creative approval before and after approving the screenplay version | Ineligible with the unapproved version named, who must act and how; then eligible, and the approval stores the evaluation behind it | PASS `policy.test.ts` |
| CM-J45 | PE | Ask every other decision (generation, storyboard, take selection, timeline, export); try approving them through the route | Always ineligible with plain guidance; route answers 409 with the same failures and policy version | PASS `policy.test.ts` |
| CM-J46 | PE | Insert an approval directly with no, ineligible, wrong-action, wrong-context, wrong-manifest or old evaluation | Database refuses each | PASS `policy.test.ts` |
| CM-J47 | PH | Start a simulated job before and after the shot is ready; start twice with one key and with another key | Refused with guided blockers; created once and labelled simulated; same key replays; second job for the take refused | PASS `jobs.test.ts` |
| CM-J48 | PH | Paid, unknown-cost and nonsense-cost jobs at the default zero ceiling; two concurrent reservations near a ceiling | Refused with the numbers; nothing recorded; only one concurrent reservation fits; the application role cannot raise the ceiling or name a live provider | PASS `jobs.test.ts` |
| CM-J49 | PH | Stop a worker mid-job; let its lease lapse; run another | Job reclaimed; same provider run reused; exactly one charge and one output | PASS `jobs.test.ts` |
| CM-J50 | PH | A slow worker returns after its job was taken or cancelled | Its writes are refused and nothing is recorded | PASS `jobs.test.ts` |
| CM-J51 | PH | Confirmed failure retried; repeated failure; lost result | Retried after a wait with one charge; dead-lettered with money released; unknown outcome holds money until reconciliation settles it | PASS `jobs.test.ts` |
| CM-J52 | PG | Save a timeline with bad values, unverified, rejected, legacy, still, too-short, wrong-stream or foreign-project media | 422 naming each place; nothing saved | PASS `timeline.test.ts` |
| CM-J53 | PG | Overlap on one track; layered audio on separate tracks; gaps and overhang | Overlap refused; layering allowed; gaps and overhang warned, not refused | PASS `timeline.test.ts` |
| CM-J54 | PG | Edit a cut across revisions (trim, move, add, remove, drop a track); save from an old revision; two saves at once | IDs stable; comparison lists exactly those changes; stale save 409; one winner | PASS `timeline.test.ts` |
| CM-J55 | PG | Ask for a manifest twice, then re-check the media as rejected and save newer revisions | Identical manifest with checksums and verification records; media untouched; new saves refuse the rejected media | PASS `timeline.test.ts` |
| CM-J56 | PG | Render a saved revision (two picture clips, music with gain, two caption languages) | A real MP4 of the right size, 24 fps, exact frame count and sound; red picture first, green after frame 12; captions as WebVTT; no spend, jobs or provider runs | PASS `render.test.ts` |
| CM-J57 | PG | Render again | Same request reuses the finished render; a rebuild gives the identical file and records the match | PASS `render.test.ts` |
| CM-J58 | PG | Render with gaps, empty, oversized, withdrawn or altered media | Black picture warned; empty and oversized refused; withdrawn media 409; altered file recorded as failed and never trusted | PASS `render.test.ts` |
| CM-J59 | PG | Ask for the film link as another company, another project member, or for a film that failed checks | 404 or 409; allowed only for people on the project, expiring in 5 minutes | PASS `render.test.ts` |
| CM-J60 | PI | Run the six-scene placeholder pipeline to simulated takes at a zero budget | Six succeeded simulated jobs, no spend, no live provider, no provider media | PASS `fixture-60s.test.ts` |
| CM-J61 | PI | Assemble and render one minute from placeholder media | 1,440 frames, 24 fps, sound of the right length, each scene its own colour in order, every technical check passes | PASS `fixture-60s.test.ts` |
| CM-J62 | PI | Rebuild the minute from saved inputs | Identical file; manifest lists six clips, seven sound sources and six takes | PASS `fixture-60s.test.ts` |
| CM-J63 | PG | Clips at frames 0, 60, 130 and 200 in one render | Each clip appears at its own time; black between clips | PASS `render.test.ts` |
| CM-J64 | PF | Open Shots for a project with simulated takes | Each shot by scene with purpose, framing and a labelled "Simulated: Finished" take | PASS `studio.spec.ts` |
| CM-J65 | PF | Open Timeline | Lanes drawn to scale from the saved revision; simulated clips marked; picture problems and ordinary gaps listed apart, each naming track and position | PASS `studio.spec.ts` |
| CM-J66 | PF | Select a clip with the keyboard | Position, length and take shown | PASS `studio.spec.ts` |
| CM-J67 | PF | Render from the timeline, open Renders | Film shown, every technical check passed, captions readable, rebuild reported identical | PASS `studio.spec.ts` |
| CM-J68 | PF | Open a screen with nothing saved, or a project that is not there | Plain statement of what is missing; project not shown | PASS `studio.spec.ts` |
| CM-J69 | PF | Open every screen at phone width | No sideways scrolling of the page | PASS `studio.spec.ts` |
| CM-J70 | PF | Ask for a film that failed, never rendered, belongs to another company or no longer matches its record | Refused with a plain reason; no film bytes sent | PASS `render.test.ts` |
| CM-J71 | PE | Reword a line of dialogue and save | A new screenplay revision; the message says how many specified shots the change touches | PASS `editing.spec.ts` |
| CM-J72 | PE | Save a scene with no heading | Refused beside the box and in a list that names scene and field; nothing saved | PASS `editing.spec.ts` |
| CM-J73 | PE | Remove a scene | Asked first, with what goes; nothing saved until confirmed | PASS `editing.spec.ts` |
| CM-J74 | PE | Save after someone else saved first | Told so; the writer's text stays on screen | PASS `editing.spec.ts` |
| CM-J75 | PE | Add a shot, enter a length in seconds, change a shot | Frames and timecode shown as typed; zero refused beside the box; each change a new version | PASS `editing.spec.ts` |
| CM-J76 | PE | Reword a caption, add one, save | A new timeline revision; the new caption starts where the last ends; one with no words refused before saving | PASS `editing.spec.ts` |
| CM-J77 | PE | Give a clip a length of zero | Refused beside the box; nothing saved | PASS `editing.spec.ts` |
| CM-J78 | PE | Open an older timeline revision | Cannot be edited; says so | PASS `editing.spec.ts` |
| CM-J79 | PR | Record rights that name no use, an unknown use, or a place that is not a country code | Refused with a plain reason; nothing saved | PASS `rights-use.test.ts` |
| CM-J80 | PR | Rights name internal review only; ask whether the material may be sent to a provider | Not cleared: names the use that is missing and the items | PASS `rights-use.test.ts` |
| CM-J81 | PR | Rights name only generation; approve the character | Refused: rights exist but do not allow internal review | PASS `rights-use.test.ts` |
| CM-J82 | PR | A renewal that names another use follows a record that ends | The approval does not survive the gap | PASS `rights-use.test.ts` |
| CM-J83 | PR | Declare where the film will be shown; rights cover only some places, or two records cover one each | Territory not granted; fixed by one record covering all, or WORLD | PASS `rights-use.test.ts` |
| CM-J84 | PR | Ask about an export before the project names where it will be shown | Says the places have not been declared | PASS `rights-use.test.ts` |
| CM-J85 | PR | Editor changes release territories; another company reads them | Editor refused; other company sees 404; stale base revision refused; history kept; no edit or delete | PASS `rights-use.test.ts` |

| CM-J86 | AU | Owner makes a service identity and a credential | Shown once; only a hash is stored; the identity is an editor with no projects | PASS `auth.test.ts` |
| CM-J87 | AU | Wrong secret, made-up credential, another company's credential | Same 401 for each | PASS `auth.test.ts` |
| CM-J88 | AU | Revoke, expire, disable the identity, or deactivate its member | Next request is refused; double revoke keeps the first time | PASS `auth.test.ts` |
| CM-J89 | AU | A service credential tries to issue credentials, grant rights or approve | Refused by role; nothing written | PASS `auth.test.ts` |
| CM-J90 | AU | Owner tries to issue a credential for a person; another company's owner tries to use or revoke one | Not found; nothing written | PASS `auth.test.ts` |
| CM-J91 | RC | Record rights naming generation, attach proof, a different director verifies | Blocked as "consent not verified" until checked, then clear | PASS `rights-consent.test.ts` |
| CM-J92 | RC | The recorder, or the person who attached proof, tries to verify | Refused: a different person has to check | PASS `rights-consent.test.ts` |
| CM-J93 | RC | More proof is attached after a check; or the check is a rejection | Back to waiting; rejection needs a reason and takes the record out | PASS `rights-consent.test.ts` |
| CM-J94 | RC | Internal review of the same material | Never needs the check | PASS `rights-consent.test.ts` |
| CM-J95 | RC | Editor, another company, ended rights, malformed proof | Refused; nothing written; no edits or deletes in the database | PASS `rights-consent.test.ts` |
| CM-J96 | AX | Scan every screen and every editing state against WCAG 2.1 A and AA | No violations | PASS `accessibility.spec.ts` |
| CM-J97 | AX | Tab from the top of a screen | Skip link first and it works; every control shows a focus ring | PASS `accessibility.spec.ts` |
| CM-J98 | OS | Promote an upload, import a render, read a blob, sign links, remove an upload, against the local folder and the object-store adapter | Identical results from both | PASS `storage-contract.test.ts` |
| CM-J99 | OS | Rewrite an upload just after it is read; a permanent name already holds other bytes; the store returns the wrong bytes | Permanent copy is the checked bytes; integrity alarm; decoder refuses | PASS `storage-contract.test.ts` |
| CM-J100 | SM | Move a shot to another scene; the others; two at once | End of target scene; positions stay unique; new shots never reuse a taken position | PASS `shot-move.test.ts` |
| CM-J101 | SM | Other film, same scene, missing scene, shot with work, another company, unassigned person | Refused in plain words; unassigned person cannot tell a scene exists | PASS `shot-move.test.ts` |
| CM-J102 | SM | Ask the database directly: other film, shot with work, other columns, delete, edit the move log | Refused whichever route asks | PASS `shot-move.test.ts` |
| CM-J103 | SM | Move a shot from the studio, move one with a specification, choose no scene | Moves; says why it cannot; refuses beside the box; form passes the accessibility scan | PASS `editing.spec.ts`, `accessibility.spec.ts` |
| CM-J104 | TM | List media a timeline can use | Checked picture and sound only, with the frames each holds; no stills, no files that failed a later check | PASS `timeline.test.ts` |
| CM-J105 | TM | Place a file at the length the list gives, and one frame more | Accepted; refused with the real length | PASS `timeline.test.ts` |
| CM-J106 | TM | Another company, a person limited to some films, a non-member ask for the list | Nothing shown or refused in plain words | PASS `timeline.test.ts` |
| CM-J107 | TM | Add sound and picture from the studio, choose nothing, enter too long a length | Lands at the end of the track and saves as the next revision; refused beside the box; forms pass the accessibility scan | PASS `editing.spec.ts`, `accessibility.spec.ts` |
| CM-J108 | SC | List a film's saved characters | Only that film's, with actor and kind; another company, an unassigned person and a bad ID answer 404 | PASS `cast.test.ts`, `project-access.test.ts` |
| CM-J109 | SC | Give a line to a saved character; hand it back to a name; leave it with neither; open the editor before the cast has loaded | Name cleared; character cleared; refused beside the line; speaker locked until loaded; forms pass the accessibility scan | PASS `editing.spec.ts`, `accessibility.spec.ts` |
| CM-J110 | SC | Sign in through an identity provider (stand-in) | Fresh state, nonce, PKCE; locked cookie; only hashes stored; matched by provider user ID not email; return only to this site | PASS `people-sign-in.test.ts` |
| CM-J111 | SC | A wrong token | Wrong signature, `none`, shared secret, issuer, audience, authorized party, expiry, issue time, nonce, key ID, no subject, wrong PKCE verifier, replayed, unknown or expired state: all the same 401, no cookie, no person made | PASS `people-sign-in.test.ts` |
| CM-J112 | SC | Second step for owners and directors | Without one: 403 on company routes, still able to see who they are; passwords, email links and texts do not count | PASS `people-sign-in.test.ts` |
| CM-J113 | SC | Company choice, removal, sign-out, running out, another site | Own companies only; removal cuts off at once; sign-out and sign-out-everywhere; 12-hour idle and 7-day limits; cookie without the studio header or from another origin refused | PASS `people-sign-in.test.ts` |
| CM-J114 | SC | Start a company; invite a person | Verified email and second step; at most 3; owner-only invitations; one use; wrong address, unverified, wrong code, withdrawn, expired all read the same; only chosen films granted | PASS `people-sign-in.test.ts` |
| CM-J115 | SC | Studio signed out | Against the real dev server: asks to sign in, says plainly that no provider is set up, shows no data; with a provider, a Sign in link that returns to the same page | PASS `sign-in.spec.ts` (second studio with no development session) |
| CM-J116 | SC | Company chooser and top bar | Lists own companies; choosing, switching and "Stay here"; a company needing a second step is disabled with the reason; second-step screen offers sign in again or another company; sign out returns to sign-in; every change carries the studio header | PASS `sign-in.spec.ts` (canned server replies) |
| CM-J117 | SC | Start a company, join with a code, server down | The server's refusal is shown in words beside the form and what was typed is kept; a code is trimmed; a failure to check sign-in is reported with Try again, never mistaken for signed out; all screens pass the accessibility scan | PASS `sign-in.spec.ts` |
| CM-J118 | SC | Owner invites a person from the studio | Code shown once, in a labelled box with Copy; list shows state and never the code; a mistake is shown beside the box and nothing is created; owner invitations need no film choice; limited access needs a film; withdrawing works once; form locked while saving; the previous code is cleared by a later failure | PASS `team.spec.ts` (real dev server), accessibility scan included |
| CM-J119 | SC | Who sees the People link and page | Owners see the link; an editor sent to the page is told it is for owners and sees no form | PASS `sign-in.spec.ts` (canned replies) |
| CM-J120 | SC | List the people in a company | Owners only; own company only; email, role and access; the asker marked; machines left out | PASS `members.test.ts` |
| CM-J121 | SC | Remove a person | Owners only; cut off at their next request; film access ended; their work stays; not yourself, a machine, another company's person or a made-up one; never the last owner, including two owners removing each other at the same moment; a removed person invited again returns as invited with no old access | PASS `members.test.ts` |
| CM-J122 | SC | Members and removal in the studio | Listed with a (you) marker and no Remove on one's own row; asks first, Keep them changes nothing; success and the server's refusal said in words | PASS `team.spec.ts` (real dev server), accessibility scan included |
| CM-J123 | SC | Signing out | Ends that session on the server and clears the cookie; the old cookie is refused afterwards; the same person's other browser stays signed in; another open tab finds out when it next asks | PASS `sign-out.spec.ts` (real dev server, a session saved the way a finished sign-in would leave it; no identity provider involved) |
| CM-J124 | SC | Change a person's role | Owners only; takes effect at the person's next request; promotion to owner gives every film and ends their list, other changes keep film access; not yourself, a machine, another company's person, a removed person or an unknown role; never leaves no owner, including two owners demoting each other, or a removal and a demotion, at the same moment; someone promoted without a second step is asked for one | PASS `members.test.ts` |
| CM-J125 | SC | Change a person's role and films in the studio | Panel on every row but your own; says a second step will be asked for before saving; shows and keeps the person's current films; keeps the first film when adding a second; needs a film only when the list is what changes; says in words when nothing changed, when the server refuses, and when the role changed but the films did not | PASS `team.spec.ts` (real dev server), accessibility scan of the panel included |
| CM-J126 | SC | Object-store client for R2 | Create-only upload with checksum and size; "already there" read as exists, every other failure an error; missing objects read as missing without hiding other errors; links name one object, last the time asked, sign size and type; settings errors name the setting and never print a value | PASS `r2-client.test.ts` (15, no network). **NOT SHOWN against real R2**: `r2-live.test.ts` (6) is skipped without a bucket |
| CM-J127 | SC | Choose where files are kept at start-up | A folder when `STORE_DIR` is set, R2 when the four R2 settings are; both refused; half of R2 refused naming the missing setting; blank counts as not set; a bad account id or bucket name refused; no key or secret in any message; start-up check says in words: bucket not found, key refused, cannot be reached, with no text from the store | PASS `server-config.test.ts`, `r2-client.test.ts`, `main-start.test.ts` (no network). **NOT SHOWN**: starting against a real R2 bucket |
| CM-J128 | SC | A worker outside the private network proves who it is (CM-008, proposed requirement) | Token signed by the API, at most 15 minutes, one company, one worker, named scopes; bad signature, edited claims, wrong company, wrong worker, missing scope, expired by the database clock, revoked, retired key, no key configured all refused; replay and parallel copies: one wins | PASS `worker-auth.test.ts` (local, synthetic) |
| CM-J129 | SC | The worker door over HTTP | Absent (404) unless switched on and keyed; one plain 401 for every refusal; a worker pulses only for its own name; a person's sign-in is not a worker's and the reverse | PASS `worker-auth.test.ts` |
| CM-J130 | SC | Network-isolation report | Only a fresh, passing report lets a work-taking call through when required; passes only when every forbidden address refuses and every needed one answers; an unclear answer, an error or an empty list fails | PASS `worker-auth.test.ts` (reports; the control itself is the host's, NOT TESTED hosted) |
| CM-J131 | SC | Emergency stop for a company | New work refused (503), queued work does not start, worker tokens revoked, a new token cannot take work, other companies unaffected, database refuses a direct insert or start, owner-only, restart needs new tokens | PASS `worker-auth.test.ts`, `cm-test-004.test.ts` (local) |
| CM-J132 | SC | Sealed backup and independent restore | Unreadable without the key; changed, cut-off, reordered, swapped manifest, wrong key all refused with no plain file left; restore only into an empty scratch-named database that is not the source; rows, forced security, triggers and company separation match | PASS `backup-vault.test.ts` (local; vault is a folder, not R2) |
| CM-H01..H12 | OPS | Hosted certification items | See `CM-007-HOSTED-CERTIFICATION-RESULT.md`: six live R2 tests VERIFIED; company isolation VERIFIED (database and storage level); egress isolation FAILED on Railway; artifact delivery, backup restore BLOCKED; studio NOT TESTED | Hosted, 2026-12-28, deleted |
