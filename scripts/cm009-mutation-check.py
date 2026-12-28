#!/usr/bin/env python3
"""CM-009: deliberately switch off one security control at a time and confirm the tests that guard it FAIL. A control whose removal leaves every test green
is unguarded, and is reported as a GAP. The source file is always restored afterwards (from an in-memory copy). Usage: python3 scripts/cm009-mutation-check.py [name ...]"""
import subprocess, sys, json, pathlib
ROOT = pathlib.Path(__file__).resolve().parent.parent
M = [
 ("grant-bound-identity", "apps/api/src/inference/worker-jobs.ts", "AND grant_id=$2 AND superseded_at IS NULL", "AND superseded_at IS NULL AND $2::text IS NOT NULL", "apps/api/test/worker-http.test.ts"),
 ("stop-refuses-late-success", "apps/api/src/inference/gateway.ts", "if (stop?.halted || stop?.cancel_asked) return false;", "if (false) return false;", "apps/api/test/worker-http.test.ts"),
 ("forged-artifact-decode", "apps/api/src/inference/worker-jobs.ts", "if (!verdict.ok) return reject(\"ARTIFACT_NOT_PLAYABLE\");", "if (false) return reject(\"ARTIFACT_NOT_PLAYABLE\");", "apps/api/test/worker-http.test.ts"),
 ("upload-type-allowlist", "apps/api/src/inference/worker-jobs.ts", "typeof mime !== \"string\" || !MIMES_BY_KIND[h.kind].includes(mime)", "typeof mime !== \"string\"", "apps/api/test/worker-http.test.ts"),
 ("upload-size-limit", "apps/api/src/inference/worker-jobs.ts", "(bytes as number) > MAX_UPLOAD_BYTES", "false", "apps/api/test/worker-http.test.ts"),
 ("upload-bound-to-worker-and-attempt", "apps/api/src/inference/worker-jobs.ts", "u.request_id !== id || u.attempt !== attempt || u.worker_id !== who) return refuse(\"NOT_FOUND\", 404);       // an upload belongs", "false) return refuse(\"NOT_FOUND\", 404);       // an upload belongs", "apps/api/test/worker-http.test.ts"),
 ("lease-required-to-settle", "apps/api/src/inference/gateway.ts", "AND lease_expires_at > clock_timestamp() AND holds_gpu(id)\",\n      [taken.id, status, extra.code", "AND holds_gpu(id)\",\n      [taken.id, status, extra.code", "apps/api/test/worker-http.test.ts"),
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
]
want = set(sys.argv[1:]); rows = []
for name, f, old, new, test in M:
    if want and name not in want: continue
    p = ROOT / f; src = p.read_text()
    olds, news = (old if isinstance(old, list) else [old]), (new if isinstance(new, list) else [new])
    if any(src.count(o) != 1 for o in olds): rows.append((name, "BAD-MUTATION", "pattern not found exactly once")); continue
    try:
        mutated = src
        for o, n in zip(olds, news): mutated = mutated.replace(o, n)
        p.write_text(mutated)
        r = subprocess.run(["npx", "vitest", "run", test], cwd=ROOT, capture_output=True, text=True, timeout=900)
        failed = r.returncode != 0
        rows.append((name, "GUARDED" if failed else "GAP", ("tests failed when the control was removed" if failed else "every test stayed green: the control is not guarded")))
    finally: p.write_text(src)
    print(rows[-1], flush=True)
print(json.dumps(rows, indent=1))
sys.exit(1 if any(r[1] != "GUARDED" for r in rows) else 0)
