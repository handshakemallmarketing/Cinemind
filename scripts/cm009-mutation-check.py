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
 ("r1-quarantine-outlives-restart", "apps/api/src/inference/gateway.ts", "(grant_id=$1 OR base_id=$2) LIMIT 1\", [grantId, name])).rowCount) throw new WorkerOutOfService();", "(grant_id=$1 OR base_id=$2) AND false LIMIT 1\", [grantId, name])).rowCount) throw new WorkerOutOfService();", "apps/api/test/review-round1.test.ts"),
 ("r1-ack-is-one-step", "apps/api/src/inference/worker-jobs.ts", "    await c.query(\"UPDATE inference_requests SET cancel_acked_at = clock_timestamp() WHERE id=$1\", [id]);\n    await cancelIn(c, v.tenantId, id);", "    await cancelIn(c, v.tenantId, id);\n    await c.query(\"UPDATE inference_requests SET cancel_acked_at = clock_timestamp() WHERE id=$1\", [id]);", "apps/api/test/review-round1.test.ts"),
 ("r1-sweep-retries-removal", "apps/api/src/inference/worker-jobs.ts", "try { await storage.remove(`tenant/${tenantId}/${r.id}`); } catch { continue; }", "try { await storage.remove(`tenant/${tenantId}/${r.id}`); } catch { /* ignored */ }", "apps/api/test/review-round1.test.ts"),
 ("r1-evidence-current-attempt-only", "apps/api/src/inference/worker-jobs.ts", "AND e.kind <> 'synthetic_fenced' AND e.attempt = (SELECT attempts FROM inference_requests WHERE id=$1)", "", "apps/api/test/review-round1.test.ts"),
 ("r1-registration-rechecks-the-hold", "apps/api/src/inference/worker-jobs.ts", "    const h = await holding(c, who, id, attempt);\n    if (!h.owned || h.status !== \"running\") return refuse(\"LEASE_LOST\", 409);\n    if (h.halted) return refuse(\"INFERENCE_SUSPENDED\", 409);\n    if (h.cancel_asked) return refuse(\"CANCEL_REQUESTED\", 409);\n    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'", "    const r = await c.query(\"UPDATE worker_uploads SET state='accepted'", "apps/api/test/review-round1.test.ts"),
 ("r1-recovery-runs-in-the-background", "apps/api/src/inference/housekeeping.ts", "const recovered = await recoverLost(pool, tenantId);", "const recovered = 0;", "apps/api/test/review-round1.test.ts"),
 ("r1-settlement-fenced-against-stop", "apps/api/src/inference/gateway.ts", ["      await c.query(\"SELECT 1 FROM inference_requests WHERE id=$1 FOR UPDATE\", [taken.id]);\n", " AND ($2 <> 'succeeded' OR (cancel_requested_at IS NULL AND NOT EXISTS (SELECT 1 FROM inference_halts)))"], ["", ""], "apps/api/test/review-round1.test.ts"),   # two layers; each alone is covered by the other, so both are removed
 ("r1-housekeeping-timeouts", "apps/api/src/inference/housekeeping.ts", "try { await c.query(\"SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)\", [String(Math.max(1, Math.floor(ms)))]); } catch (e) { c.release(true); throw e; }", "", "apps/api/test/review-round1.test.ts"),
 ("r1-timed-out-run-cannot-restart", "apps/api/src/inference/housekeeping.ts", ["      if (closed) throw refuse();\n", "      if (closed) { c.release(true); throw refuse(); }\n"], ["", ""], "apps/api/test/review-round1.test.ts"),   # checked before and after the connection is taken; each alone is covered by the other
 ("r1-termination-covers-descendants", "apps/api/src/inference/supervised-run.ts", "if ((await waitExit(term)) && (await groupGone(pid, term - (Date.now() - t0)))) return", "if (await waitExit(term)) return", "apps/api/test/review-round1-process.test.ts"),
 ("r1-natural-exit-leaves-no-helpers", "apps/api/src/inference/supervised-run.ts", "  if (groupAlive(pid)) { groupKill(\"SIGKILL\"); await groupGone(pid, 3000); }", "", "apps/api/test/review-round1-process.test.ts"),
 ("r1-proxy-no-dial-for-gone-client", "apps/api/src/inference/egress-proxy.ts", "      if (c.destroyed) return;", "", "apps/api/test/egress-proxy.test.ts"),
]
want =set(sys.argv[1:]); rows = []; BASE = {}
for name, f, old, new, test in M:
    if want and name not in want: continue
    p = ROOT / f; src = p.read_text()
    olds, news = (old if isinstance(old, list) else [old]), (new if isinstance(new, list) else [new])
    if any(src.count(o) != 1 for o in olds): rows.append((name, "BAD-MUTATION", "pattern not found exactly once")); print(rows[-1], flush=True); continue
    try:
        mutated = src
        for o, n in zip(olds, news): mutated = mutated.replace(o, n)
        p.write_text(mutated)
        p.write_text(src)                                                                                   # baseline first: a suite that is already red proves nothing about a control
        if test not in BASE:
            b = subprocess.run(["npx", "vitest", "run", test], cwd=ROOT, capture_output=True, text=True, timeout=900); BASE[test] = b.returncode == 0
            if not BASE[test]: print("baseline red for", test, flush=True)
        if not BASE[test]: rows.append((name, "BAD-BASELINE", "the test file fails before anything is removed: fix it first")); print(rows[-1], flush=True); continue
        p.write_text(mutated)
        r = subprocess.run(["npx", "vitest", "run", test], cwd=ROOT, capture_output=True, text=True, timeout=900)
        failed = r.returncode != 0
        names = [re.sub(r"\s+\d+ms$", "", re.sub(r"\x1b\[[0-9;]*m", "", l)).strip(" ×") for l in r.stdout.splitlines() if "×" in l][:2]
        rows.append((name, "GUARDED" if failed else "GAP", (("failed: " + " | ".join(n[:110] for n in names)) if failed else "every test stayed green: the control is not guarded")))
    finally: p.write_text(src)
    print(rows[-1], flush=True)
print(json.dumps(rows, indent=1))
sys.exit(1 if any(r[1] != "GUARDED" for r in rows) else 0)
