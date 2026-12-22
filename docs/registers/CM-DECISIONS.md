# CM decisions — append-only engineering record

Historical accepted ADRs remain under `docs/adr/` and are not superseded by this register.

- CM-002-INC1-01 (implementation decision, 2026-12-22): amend the existing PR #4 against main; preserve both historical version rows and existing branch history. Do not merge/deploy or enable providers.
- CM-002-INC1-02: current development graph approval checks may use the latest DNA reachable through its mutable carry-forward edges. This is NOT a production lineage decision. Future production revision must bind exact approved input versions and rights, not a moving latest pointer.
- CM-002-INC1-03: distinguish an open approval record (eligible for terminal stale event) from currently usable creative approval (rights still valid, references present), so read-time denial cannot suppress durable invalidation.
- CM-002-INC1-04: existing name-only migration ledger adopts hashes on first verified run; subsequent drift is fatal. This cannot establish what bytes previously ran, and real upgrade requires backup/reconciliation.
- CM-002-INC1-05: destructive development entrypoint requires explicit opt-in for a local named dev database; refuse production test-session configuration. Real authentication is not enabled by this change.
- Owner configuration decision still needed for default main, protected branch/required CI/independent review and release policy; do not weaken any controls.
