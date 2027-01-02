# CM-010 review disposition

Developer-reported remediation is not reviewer acceptance. Every reviewer disposition below is PENDING unless a reviewer has said otherwise; none has.

| Round | Reviewed SHA | Reviewer | Findings | Remediated in | Disposition |
|---|---|---|---|---|---|
| 1 | earlier head | Codex | 6 P1, 4 P2 | `4e7aa29` | PENDING |
| 2 | `4e7aa29` | Codex | 1 P1, 4 P2 | `c029d9a` | PENDING |
| 3 | `c029d9a` | Codex | 3 P1, 3 P2 | `35fc30a`, `b5ef729` (CI-found fix) | PENDING |
| 4 | `b5ef729` | Codex | 1 P1, 4 P2 | `109b0bb` | PENDING |
| 5 | `109b0bb` | Codex code review | 2 P1, 3 P2 | next head after `e4b232d` (see CM-009A findings, round 5) | PENDING |
| 5 (security) | `109b0bb` | Codex security review | none returned: reviewer error | n/a | PENDING |

- The Codex security review has never returned a result for any head (one answer was an error from the reviewer's side).
- Copilot: not assignable by the methods tried. Genuine external blocker.
- `basetrustlayer`: qualification and independence unverified. Not treated as a reviewer.
- Qualified independent human security reviewer: not engaged; engaging one needs the owner's approval.
- PR #4 threads (34) are tracked in `CM-009A-PR4-THREAD-REGISTER.md` and `CM-PR4-REVIEW-DISPOSITION.md`; the CM-010 thread-by-thread table (review ID, SHA, severity, reproduction, commit, test, state, disposition) has **not** been rebuilt for the 29 PR #8 threads in this pass.
- Dependency note: foundation fixes made only in PR #8 mean PR #4 must not be released alone. Nothing is merged and no history was rewritten.

| 6 | `405398c` | Codex code review and security review | none: the reviewer reported its usage limit reached | n/a | BLOCKED (external) |
