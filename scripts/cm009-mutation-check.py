#!/usr/bin/env python3
"""CM-009: deliberately switch off one security control at a time and confirm the tests that guard it FAIL. A control whose removal leaves every test green
is unguarded, and is reported as a GAP. The source file is always restored afterwards (from an in-memory copy). Usage: python3 scripts/cm009-mutation-check.py [name ...]"""
import subprocess, sys, json, pathlib, re
ROOT = pathlib.Path(__file__).resolve().parent.parent
M = [
 ("grant-bound-identity", "apps/api/src/inference/worker-jobs.ts", "AND grant_id=$2 AND superseded_at IS NULL", "AND superseded_at IS NULL AND $2::text IS NOT NULL", "apps/api/test/worker-http.test.ts"),
 ("stop-refuses-late-success", "apps/api/src/inference/gateway.ts", ["if (stop?.halted || stop?.cancel_asked) return false;", " AND ($2 <> 'succeeded' OR (cancel_requested_at IS NULL AND NOT EXISTS (SELECT 1 FROM inference_halts)))"], ["if (false) return false;", ""], "apps/api/test/worker-http.test.ts"),
 ("forged-artifact-decode", "apps/api/src/inference/worker-jobs.ts", "if (!verdict.ok) return reject(\"ARTIFACT_NOT_PLAYABLE\");", "if (false) return reject(\"ARTIFACT_NOT_PLAYABLE\");", "apps/api/test/worker-http.test.ts"),
 ("upload-type-allowlist", "apps/api/src/inference/worker-jobs.ts", "typeof mime !== \"string\" || !MIMES_BY_KIND[h.kind].includes(mime)", "typeof mime !== \"string\"", "apps/api/test/worker-http.test.ts"),
 ("upload-size-limit", "apps/api/src/inference/worker-jobs.ts", "(bytes as number) > MAX_UPLOAD_BYTES", "false", "apps/api/test/worker-http.test.ts"),
 ("upload-bound-to-worker-and-attempt", "apps/api/src/inference/worker-jobs.ts", "u.request_id !== id || u.attempt !== attempt || u.worker_id !== who) return refuse(\"NOT_FOUND\", 404);       // an upload belongs", "false) return refuse(\"NOT_FOUND\", 404);       // an upload belongs", "apps/api/test/worker-http.test.ts"),
 ("lease-required-to-settle", "apps/api/src/inference/gateway.ts", "AND lease_expires_at > clock_timestamp() AND holds_gpu(id) AND ($2 <> 'succeeded'", "AND holds_gpu(id) AND ($2 <> 'succeeded'", "apps/api/test/worker-http.test.ts"),
 ("escalation-cancels-unacked", "apps/api/src/inference/gateway.ts", "    await cancel(pool, tenantId, r.id);\n    if (r.lease_owner) workers", "    if (r.lease_owner) workers", "apps/api/test/worker-http.test.ts"),
 ("replay-counter", "apps/api/src/inference/worker-auth.ts", "WHERE id = $1 AND last_seq < $2", "WHERE id = $1", "apps/api/test/worker-http.test.ts"),
 ("access-audience", "apps/api/src/inference/access-verify.ts", "if (!aud.some((a) => typeof a === \"string\" && cfg.audiences.includes(a))) throw new AccessRefused(\"AUDIENCE\");", "", "apps/api/test/access-verify.test.ts"),
 ("access-signature", "apps/api/src/inference/access-verify.ts", "if (!ok) throw new AccessRefused(\"BAD_SIGNATURE\");", "", "apps/api/test/access-verify.test.ts"),
 ("access-required-at-door", "apps/api/src/routes/worker-api.ts", "if (o.requireAccess) {", "if (false) {", "apps/api/test/access-verify.test.ts"),
 # the output chain is deny twice over (policy and a final drop rule), so both are removed together; removing only one is not observable by design
 ("firewall-default-deny", "deploy/worker-host/nftables.conf.tmpl", ["type filter hook output priority 0; policy drop;", "    counter drop comment \"default deny\"\n  }\n  chain input"], ["type filter hook output priority 0; policy accept;", "  }\n  chain input"], "apps/api/test/host-firewall.test.ts"),
 ("firewall-port-restriction", "deploy/worker-host/nftables.conf.tmpl", "ip daddr @control_v4 tcp dport 443 accept", "ip daddr @control_v4 accept", "apps/api/test/host-firewall.test.ts"),
 ("backup-checksum", "packages/db/src/backup-vault.ts", "if (sealed.length !== manifest.sealed_bytes || sha(sealed) !== manifest.sealed_sha256) throw", "if (false) throw", "apps/api/test/r2-backup-recovery.test.ts"),
 ("backup-create-only", "packages/db/src/r2-vault.ts", "if ((await this.store.putIfAbsent(this.k(name), bytes)) === \"exists\") throw", "await this.store.putIfAbsent(this.k(name), bytes); if (false) throw", "apps/api/test/r2-backup-recovery.test.ts"),
 # ---- CM-009A ----
 ("origin-required-at-door", "apps/api/src/routes/worker-api.ts", "if (o.requireOrigin) {", "if (false) {", "apps/api/test/origin-guard.test.ts"),
 ("termination-report-owner-only", "apps/api/src/inference/worker-jobs.ts", "r.cancel_worker_id !== who) return refuse(\"NOT_FOUND\", 404);", "false) return refuse(\"NOT_FOUND\", 404);", "apps/api/test/remote-worker-process.test.ts"),
 ("worker-refuses-database-credentials", "apps/api/src/inference/remote-worker-config.ts", "if (held.length) throw new ConfigRefused(", "if (false) throw new ConfigRefused(", "apps/api/test/remote-worker-process.test.ts"),
 ("job-process-killed-after-grace", "apps/api/src/inference/supervised-run.ts", "        groupKill(\"SIGKILL\");\n        if ((await waitExit(o.killGraceMs ?? 3000)) &&", "        if ((await waitExit(o.killGraceMs ?? 3000)) &&", "apps/api/test/remote-worker-process.test.ts"),
 ("job-process-gets-no-secrets", "apps/api/src/inference/supervised-run.ts", "export const childEnv = (): Record<string, string> => {", "export const childEnv = (): Record<string, string> => { if (process.env.CM_WORKER_TOKEN_FILE !== undefined) return { ...process.env } as Record<string, string>;", "apps/api/test/remote-worker-process.test.ts"),
 ("housekeeping-lease", "apps/api/src/inference/housekeeping.ts", "AND (h.lease_until IS NULL OR h.lease_until <= clock_timestamp())", "", "apps/api/test/housekeeping.test.ts"),
 ("proxy-name-allowlist", "apps/api/src/inference/egress-proxy.ts", "if (!ports) return refuse(c, \"name_not_allowed\", { host });", "", "apps/api/test/egress-proxy.test.ts"),
 ("proxy-address-policy", "apps/api/src/inference/egress-proxy.ts", "const bad = addrs.find((a) => !addressOk(a)); if (bad)", "const bad = undefined as string | undefined; if (bad)", "apps/api/test/egress-proxy.test.ts"),
 ("proxy-refuses-hidden-name", "apps/api/src/inference/egress-proxy.ts", "if (h.ech) return refuse(c, \"ech\");", "", "apps/api/test/egress-proxy.test.ts"),
 ("proxy-only-worker-door", "deploy/worker-host/nftables.proxied.conf.tmpl", "oifname \"lo\" ip daddr 127.0.0.1 tcp dport @PROXY_PORT@ accept", "oifname \"lo\" ip daddr 127.0.0.1 accept", "apps/api/test/egress-proxy-kernel.test.ts"),
 ("retention-needs-a-verified-backup", "packages/db/src/r2-vault.ts", "if (!good.length) return {", "if (false) return {", "apps/api/test/backup-safety.test.ts"),
 ("cancelled-upload-not-accepted", "apps/api/src/inference/worker-jobs.ts", ["if (h.cancel_asked) return refuse(\"CANCEL_REQUESTED\", 409);\n    return { ...u, replay: false };", "    if (h.cancel_asked) return refuse(\"CANCEL_REQUESTED\", 409);\n    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'"], ["return { ...u, replay: false };", "    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'"], "apps/api/test/storage-hardening.test.ts"),
 ("reporter-fails-root", "apps/api/src/inference/isolation-report.ts", "else if (f.uid === 0) reasons.push(\"the worker runs as root\");", "", "apps/api/test/isolation-report-process.test.ts"),
 # --- review round 1 (Codex on 268a353): each fix is switched off and its test must fail
 ("r1-quarantine-outlives-restart", "apps/api/src/inference/gateway.ts", "WHERE h.quarantined_at IS NOT NULL AND (h.grant_id=$1 OR h.base_id=$2)", "WHERE h.quarantined_at IS NOT NULL AND false AND (h.grant_id=$1 OR h.base_id=$2)", "apps/api/test/review-round1.test.ts"),
 ("r1-ack-is-one-step", "apps/api/src/inference/worker-jobs.ts", "    await c.query(\"UPDATE inference_requests SET cancel_acked_at = clock_timestamp() WHERE id=$1\", [id]);\n    await cancelIn(c, v.tenantId, id);", "    await cancelIn(c, v.tenantId, id);\n    await c.query(\"UPDATE inference_requests SET cancel_acked_at = clock_timestamp() WHERE id=$1\", [id]);", "apps/api/test/review-round1.test.ts"),
 ("r1-sweep-retries-removal", "apps/api/src/inference/worker-jobs.ts", "      continue;\n    }\n    await withTenant(pool, tenantId, (c) => c.query(\"INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'upload_abandoned'", "    }\n    await withTenant(pool, tenantId, (c) => c.query(\"INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'upload_abandoned'", "apps/api/test/review-round1.test.ts"),
 ("r1-evidence-current-attempt-only", "apps/api/src/inference/worker-jobs.ts", "AND e.kind <> 'synthetic_fenced' AND e.attempt = (SELECT attempts FROM inference_requests WHERE id=$1)", "", "apps/api/test/review-round1.test.ts"),
 ("r1-registration-rechecks-the-hold", "apps/api/src/inference/worker-jobs.ts", "    const h = await holding(c, who, id, attempt);\n    if (!h.owned || h.status !== \"running\") return refuse(\"LEASE_LOST\", 409);\n    if (h.halted) return refuse(\"INFERENCE_SUSPENDED\", 409);\n    if (h.cancel_asked) return refuse(\"CANCEL_REQUESTED\", 409);\n    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'", "    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'", "apps/api/test/review-round1.test.ts"),
 ("r1-recovery-runs-in-the-background", "apps/api/src/inference/housekeeping.ts", "const recovered = await recoverLost(pool, tenantId);", "const recovered = 0;", "apps/api/test/review-round1.test.ts"),
 ("r1-settlement-fenced-against-stop", "apps/api/src/inference/gateway.ts", ["      await c.query(\"SELECT 1 FROM inference_requests WHERE id=$1 FOR UPDATE\", [taken.id]);\n", " AND ($2 <> 'succeeded' OR (cancel_requested_at IS NULL AND NOT EXISTS (SELECT 1 FROM inference_halts)))"], ["", ""], "apps/api/test/review-round1.test.ts"),   # two layers; each alone is covered by the other, so both are removed
 ("r1-housekeeping-timeouts", "apps/api/src/inference/housekeeping.ts", "try { await c.query(\"SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)\", [String(Math.max(1, Math.floor(ms)))]); } catch (e) { c.release(true); throw e; }", "", "apps/api/test/review-round1.test.ts"),
 ("r1-timed-out-run-cannot-restart", "apps/api/src/inference/housekeeping.ts", ["      if (closed) throw refuse();\n", "      if (closed) { c.release(true); throw refuse(); }\n"], ["", ""], "apps/api/test/review-round1.test.ts"),   # checked before and after the connection is taken; each alone is covered by the other
 ("r1-termination-covers-descendants", "apps/api/src/inference/supervised-run.ts", "if ((await waitExit(term)) && (await groupGone(pid, term - (Date.now() - t0)))) return", "if (await waitExit(term)) return", "apps/api/test/review-round1-process.test.ts"),
 ("r1-natural-exit-leaves-no-helpers", "apps/api/src/inference/supervised-run.ts", "  if (groupAlive(pid)) { groupKill(\"SIGKILL\"); await groupGone(pid, 3000); }", "", "apps/api/test/review-round1-process.test.ts"),
 ("r1-proxy-no-dial-for-gone-client", "apps/api/src/inference/egress-proxy.ts", "      if (c.destroyed) return;", "", "apps/api/test/egress-proxy.test.ts"),
 # --- review round 2 (Codex on 4e7aa29)
 ("r2-sweep-rotates-failures", "apps/api/src/inference/worker-jobs.ts", "ORDER BY (SELECT max(f.id) FROM inference_receipts f WHERE f.request_id = u.request_id AND f.event = 'upload_cleanup_failed' AND f.detail->>'upload' = u.id::text) NULLS FIRST, u.issued_at, u.id", "ORDER BY u.issued_at, u.id", "apps/api/test/review-round2.test.ts"),
 ("r2-failure-receipts-not-a-flood", "apps/api/src/inference/worker-jobs.ts", " WHERE NOT EXISTS (SELECT 1 FROM inference_receipts f WHERE f.request_id=$2 AND f.event='upload_cleanup_failed' AND f.detail->>'upload'=$4 AND f.created_at > clock_timestamp() - interval '5 minutes')", "", "apps/api/test/review-round2.test.ts"),
 ("r2-recovery-leaves-pending-stops", "apps/api/src/inference/gateway.ts", "WHERE status='running' AND cancel_requested_at IS NULL AND (lease_expires_at", "WHERE status='running' AND (lease_expires_at", "apps/api/test/review-round2.test.ts"),
 ("r2-retry-replays-original-decision", "apps/api/src/inference/router.ts", "  if (prior) {\n    const accepted", "  if (false as boolean && prior) {\n    const accepted", "apps/api/test/inference-router.test.ts"),
 ("r2-expression-pictures-checked", "apps/api/src/dna-checks.ts", "if (x.reference_asset_version_id && bad.has(x.reference_asset_version_id.toLowerCase()))", "if (false)", "apps/api/test/dna-2.test.ts"),
 ("r2-killed-restore-refused", "packages/db/src/backup-vault.ts", "if (r.error || r.signal || r.status === null) throw", "if (false) throw", "apps/api/test/r2-backup-recovery.test.ts"),
 ("r2-restore-errors-accounted-for", "packages/db/src/backup-vault.ts", "if (other.length || !(harmless > 0 && ignored === harmless)) throw", "if (other.length) throw", "apps/api/test/r2-backup-recovery.test.ts"),
 # --- quarantine release
 ("q-only-owners-release", "packages/db/migrations/0056_quarantine_release.sql", "  IF p_by IS NULL OR NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = t AND principal_id = p_by AND role = 'owner' AND status = 'active') THEN RAISE EXCEPTION 'NOT_AN_OWNER'; END IF;\n  IF p_reason IS NULL", "  IF p_reason IS NULL", "apps/api/test/quarantine-release.test.ts"),
 ("q-owner-gate-on-the-route", ["apps/api/src/routes/worker-admin.ts", "packages/db/migrations/0056_quarantine_release.sql"], ["await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, [\"owner\"]));", "  IF p_by IS NULL OR NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = t AND principal_id = p_by AND role = 'owner' AND status = 'active') THEN RAISE EXCEPTION 'NOT_AN_OWNER'; END IF;\n  IF p_reason IS NULL"], ["await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, [\"owner\", \"director\", \"editor\"]));", "  IF p_reason IS NULL"], "apps/api/test/quarantine-release.test.ts"),   # two layers in two files, both removed
 ("q-stale-case-refused", "packages/db/migrations/0056_quarantine_release.sql", "  IF p_case IS DISTINCT FROM worker_quarantine_case(p_base) THEN RAISE EXCEPTION 'STALE_CASE'; END IF;\n", "", "apps/api/test/quarantine-release.test.ts"),
 ("q-open-money-blocks-release", "packages/db/migrations/0056_quarantine_release.sql", "  IF open_n > 0 THEN RAISE EXCEPTION 'EXPOSURE_OPEN", "  IF false THEN RAISE EXCEPTION 'EXPOSURE_OPEN", "apps/api/test/quarantine-release.test.ts"),
 ("q-attestation-required", "packages/db/migrations/0056_quarantine_release.sql", "  IF p_machine_replaced IS DISTINCT FROM true THEN RAISE EXCEPTION 'ATTESTATION_REQUIRED'; END IF;\n", "", "apps/api/test/quarantine-release.test.ts"),
 ("q-old-credentials-revoked", "packages/db/migrations/0056_quarantine_release.sql", "  UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE tenant_id = t AND worker_base_id = p_base AND revoked_at IS NULL;", "  PERFORM 1 WHERE false;", "apps/api/test/quarantine-release.test.ts"),
 ("q-credential-must-postdate-release", "apps/api/src/inference/gateway.ts", "AND (h.quarantine_released_at IS NULL OR h.quarantine_released_at >= coalesce((SELECT g.issued_at FROM worker_token_grants g WHERE g.id=$1), 'infinity'::timestamptz))", "AND h.quarantine_released_at IS NULL", "apps/api/test/quarantine-release.test.ts"),
 ("q-one-credential-per-release", "packages/db/migrations/0056_quarantine_release.sql", "  IF r.replacement_grant_id IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_ISSUED'; END IF;\n", "", "apps/api/test/quarantine-release.test.ts"),
 ("q-release-record-is-permanent", "packages/db/migrations/0056_quarantine_release.sql", "  RAISE EXCEPTION 'A quarantine release record cannot be changed or removed.';\nEND $$;", "  RETURN coalesce(NEW, OLD);\nEND $$;", "apps/api/test/quarantine-release.test.ts"),
 ("q-the-application-cannot-lift-by-itself", "packages/db/migrations/0056_quarantine_release.sql", "ALTER TABLE worker_heartbeats ADD COLUMN quarantine_released_at timestamptz;", "ALTER TABLE worker_heartbeats ADD COLUMN quarantine_released_at timestamptz; GRANT UPDATE (quarantine_released_at) ON worker_heartbeats TO cinemind_app;", "apps/api/test/quarantine-release.test.ts"),
]
want =set(sys.argv[1:]); rows = []; BASE = {}
for name, f, old, new, test in M:
    if want and name not in want: continue
    # One control can live in more than one place (a check in the route AND in the database). Then f, old and new are lists of the same length, one entry per file,
    # and every file is changed together: removing one layer alone proves nothing when the other still holds.
    files = f if isinstance(f, list) and isinstance(old, list) and len(f) == len(old) and all(isinstance(x, str) and "/" in x for x in f) else [f]
    pairs = list(zip(files, old, new)) if len(files) > 1 else [(f, o, n) for o, n in zip(old if isinstance(old, list) else [old], new if isinstance(new, list) else [new])]
    srcs = {fp: (ROOT / fp).read_text() for fp, _, _ in pairs}
    if any(srcs[fp].count(o) != 1 for fp, o, _ in pairs): rows.append((name, "BAD-MUTATION", "pattern not found exactly once")); print(rows[-1], flush=True); continue
    try:
        if test not in BASE:                                                                                # baseline first: a suite that is already red proves nothing about a control
            b = subprocess.run(["npx", "vitest", "run", test], cwd=ROOT, capture_output=True, text=True, timeout=900); BASE[test] = b.returncode == 0
            if not BASE[test]: print("baseline red for", test, flush=True)
        if not BASE[test]: rows.append((name, "BAD-BASELINE", "the test file fails before anything is removed: fix it first")); print(rows[-1], flush=True); continue
        for fp, o, n in pairs: (ROOT / fp).write_text((ROOT / fp).read_text().replace(o, n))
        r = subprocess.run(["npx", "vitest", "run", test], cwd=ROOT, capture_output=True, text=True, timeout=900)
        failed = r.returncode != 0
        names = [re.sub(r"\s+\d+ms$", "", re.sub(r"\x1b\[[0-9;]*m", "", l)).strip(" ×") for l in r.stdout.splitlines() if "×" in l][:2]
        rows.append((name, "GUARDED" if failed else "GAP", (("failed: " + " | ".join(n[:110] for n in names)) if failed else "every test stayed green: the control is not guarded")))
    finally:
        for fp, src in srcs.items(): (ROOT / fp).write_text(src)
    print(rows[-1], flush=True)
print(json.dumps(rows, indent=1))
sys.exit(1 if any(r[1] != "GUARDED" for r in rows) else 0)
