#!/usr/bin/env bash
# Run from a machine that is NOT the worker (for example, the operator's laptop). It checks the host from outside. Usage: ./verify-external.sh <worker-ip>
# This is independent evidence: it does not trust anything the worker says about itself. Expected: every inbound port closed, except 22 only from the operator address.
set -uo pipefail; ip="${1:?worker ip}"; bad=0
for p in 21 23 80 443 2375 3306 5432 6379 8080 8443 9000; do
  if timeout 3 bash -c "exec 3<>/dev/tcp/$ip/$p" 2>/dev/null; then echo "OPEN  tcp/$p (must be closed)"; bad=1; else echo "closed tcp/$p"; fi
done
timeout 3 bash -c "exec 3<>/dev/tcp/$ip/22" 2>/dev/null && echo "tcp/22 reachable from here (expected only from the rendered management address)" || echo "tcp/22 closed from here"
ping -c1 -W2 "$ip" >/dev/null 2>&1 && echo "answers ping (the policy drops it; check the provider's own firewall)" || echo "no ping answer"
echo "Outbound is verified by the worker host's own reporter AND by the provider's flow logs if enabled; this script cannot prove outbound."
exit $bad
