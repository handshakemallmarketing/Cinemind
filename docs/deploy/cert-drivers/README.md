# CM-007 hosted drivers (kept as a record of the method)

These two files ran inside the temporary hosted project on 2026-12-28. They are named `.driver.ts` so the normal test run does not pick them up (they need a hosted database and API). To run one, the hosted runner copied it to `apps/api/test/<name>.test.ts` and ran it with a minimal vitest config. They contain no secrets. They were run with small run-time patches (listed in `CM-007-HOSTED-CERTIFICATION-RESULT.md` findings), so treat them as a starting point, not a verified harness. They are not part of CI.
