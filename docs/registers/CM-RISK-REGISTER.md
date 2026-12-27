# CM risks

| Risk | Severity | Control now / remaining work |
|---|---|---|
| Historical lineage can be confused with current development relationships | Critical | Stale on explicit dependency additions; immutable production record and revision compiler remain blockers. |
| Unauthorized image/likeness/media use | Critical | Existing exact subject/term/revocation controls and embedded grant guard; purpose and territory enforced (increment 19); consent proof needs a second person's check for external uses (increment 21), but no documents are stored and the check is human. |
| Ingestion accepts misdeclared media | Critical | Verify actual type/decode before downstream eligibility; quarantine and isolated worker required. |
| Unauthorized production access or destructive reset | Critical | Dev reset restricted, test bearer blocked in production; service credentials exist but none has been created outside tests; people's sign-in is built and tested against a stand-in provider only, with no real provider, studio page or production entry point yet. |
| Migration data loss/drift | High | Isolated populated fixture and checksums; backup/recovery, role validation and real-data rehearsal required. |
| Paid spend or ambiguous dispatch | Critical | Zero authorized spend, invalid numerical inputs refused; transactional ledger and simulated durable dispatch still required. |
| Accidental release | High | No deploy or merge authorization; main branch settings require owner attention. |
| Misrepresenting reconstruction as historical evidence | High | Elmina workflow must label fixture/reconstruction and preserve only approved references. |
| Green CI falsely interpreted as film certification | Critical | Mandatory deterministic 60-second private render + reproducibility gate remains unsatisfied. |
| Rights granted for one purpose or territory are treated as covering all | Critical | Fixed in increment 19: a record covers only the uses and places it names. Remaining: consent proof and rights verification; no live provider or export decision yet gated by it. |
