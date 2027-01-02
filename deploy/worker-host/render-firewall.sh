#!/usr/bin/env bash
# Renders nftables.conf from the template. Usage: CONTROL_V4="203.0.113.10" STORAGE_V4="198.51.100.0/24" RESOLVER_V4="203.0.113.53" ./render-firewall.sh [template] > nftables.conf
# Every list is comma-separated IPv4 addresses or CIDR blocks. An empty control, storage or resolver list is refused: a worker that can reach nothing proves nothing.
set -euo pipefail
# --proxied: render the proxy-only policy (nftables.proxied.conf.tmpl). Needs RESOLVER_V4. PROXY_DEST_V4 defaults to every address (the private ranges are
# removed by the template itself; NEVER_V4 overrides that list and exists only for the kernel tests, which have no public addresses to use); WORKER_UID and PROXY_UID default to 1500 and 1501; PROXY_PORT to 443.
if [ "${1:-}" = "--proxied" ]; then
  dir="$(cd "$(dirname "$0")" && pwd)"; : "${RESOLVER_V4:?render-firewall: RESOLVER_V4 is required}"
  for v in RESOLVER_V4 MGMT_V4 PROXY_DEST_V4; do val="${!v:-}"; [ -z "$val" ] && continue
    echo "$val" | tr ',' '\n' | while read -r a; do echo "$a" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$' || { echo "render-firewall: $v has something that is not an IPv4 address: $a" >&2; exit 2; }; done; done
  fill() { local v="${!1:-}"; [ -n "$v" ] && echo "$v" | sed 's/,/, /g' || echo "$2"; }
  sed -e "s|@RESOLVER_V4@|$(fill RESOLVER_V4 192.0.2.255)|" -e "s|@MGMT_V4@|$(fill MGMT_V4 192.0.2.255)|" -e "s|@PROXY_DEST_V4@|$(fill PROXY_DEST_V4 0.0.0.0/0)|" -e "s|@NEVER_V4@|${NEVER_V4:-0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3}|" -e "s|@WORKER_UID@|${WORKER_UID:-1500}|g" -e "s|@PROXY_UID@|${PROXY_UID:-1501}|g" -e "s|@PROXY_PORT@|${PROXY_PORT:-443}|g" "$dir/nftables.proxied.conf.tmpl"
  exit 0
fi
dir="$(cd "$(dirname "$0")" && pwd)"; tmpl="${1:-$dir/nftables.conf.tmpl}"
need() { [ -n "${!1:-}" ] || { echo "render-firewall: $1 is required" >&2; exit 2; }; }
need CONTROL_V4; need STORAGE_V4; need RESOLVER_V4
for v in CONTROL_V4 STORAGE_V4 RESOLVER_V4 NTP_V4 MGMT_V4; do
  val="${!v:-}"; [ -z "$val" ] && continue
  echo "$val" | tr ',' '\n' | while read -r a; do
    echo "$a" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$' || { echo "render-firewall: $v has something that is not an IPv4 address: $a" >&2; exit 2; }
    case "$a" in 169.254.*|127.*|0.*|10.*|192.168.*|172.1[6-9].*|172.2?.*|172.3[01].*) [ "$v" = RESOLVER_V4 -o "$v" = MGMT_V4 -o "${ALLOW_PRIVATE:-}" = 1 ] || { echo "render-firewall: $v may not name a private or link-local range ($a)" >&2; exit 2; };; esac
  done
done
# an empty set is written as an address that matches nothing, since nft refuses empty element lists
fill() { local v="${!1:-}"; [ -n "$v" ] && echo "$v" | sed 's/,/, /g' || echo "192.0.2.255"; }
sed -e "s|@CONTROL_V4@|$(fill CONTROL_V4)|" -e "s|@STORAGE_V4@|$(fill STORAGE_V4)|" -e "s|@RESOLVER_V4@|$(fill RESOLVER_V4)|" -e "s|@NTP_V4@|$(fill NTP_V4)|" -e "s|@MGMT_V4@|$(fill MGMT_V4)|" "$tmpl"
