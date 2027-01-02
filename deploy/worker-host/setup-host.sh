#!/usr/bin/env bash
# NOT RUN in CM-009. This is the reproducible host build for a future, separately authorized hosted CPU run. Run as root on a fresh Debian/Ubuntu VM
# that has no other purpose. It installs nothing from the network except the OS packages named here and the pinned worker bundle.
set -euo pipefail
: "${CONTROL_V4:?}" "${STORAGE_V4:?}" "${RESOLVER_V4:?}" "${CONTROL_HOST:?}" "${STORAGE_HOST:?}" "${WORKER_BUNDLE_SHA256:?}"
here="$(cd "$(dirname "$0")" && pwd)"
apt-get update -y && apt-get install -y --no-install-recommends nftables dnsutils ca-certificates curl
id cinemind-worker >/dev/null 2>&1 || useradd --system --home /var/lib/cinemind-worker --shell /usr/sbin/nologin cinemind-worker
install -d -m 0755 /etc/cinemind /opt/cinemind/bin
bash "$here/render-firewall.sh" > /etc/nftables.conf; chmod 0600 /etc/nftables.conf
nft -c -f /etc/nftables.conf                                   # syntax check before it can lock the host
nft -f /etc/nftables.conf
nft -s list ruleset | sha256sum | cut -d' ' -f1 > /etc/cinemind/firewall.sha256; chmod 0644 /etc/cinemind/firewall.sha256
printf 'CONTROL_HOST=%s\nSTORAGE_HOST=%s\nRESOLVER_V4=%s\n' "$CONTROL_HOST" "$STORAGE_HOST" "$RESOLVER_V4" > /etc/cinemind/egress.env; chmod 0644 /etc/cinemind/egress.env
install -m 0755 "$here/cinemind-check-firewall" /usr/local/sbin/; install -m 0755 "$here/cinemind-egress-refresh" /usr/local/sbin/
install -m 0755 "$here"/bin/remote-worker "$here"/bin/isolation-report "$here"/bin/egress-proxy /opt/cinemind/bin/
install -m 0644 "$here"/cinemind-*.service "$here"/cinemind-*.timer /etc/systemd/system/
printf 'nameserver %s\n' "$RESOLVER_V4" > /etc/resolv.conf; chattr +i /etc/resolv.conf 2>/dev/null || true
# IPv6 off as a second layer; the firewall already drops it.
printf 'net.ipv6.conf.all.disable_ipv6=1\nnet.ipv6.conf.default.disable_ipv6=1\n' > /etc/sysctl.d/90-cinemind.conf; sysctl --system >/dev/null
# Root login and passwords off; keys only; management from the rendered address only.
install -d -m 0755 /etc/ssh/sshd_config.d; printf 'PermitRootLogin no\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/90-cinemind.conf
echo "WORKER_BUNDLE_SHA256=$WORKER_BUNDLE_SHA256 (verify the bundle against this before installing it to /opt/cinemind)"
systemctl daemon-reload; systemctl enable nftables cinemind-firewall-check.service cinemind-egress-refresh.timer
echo "host prepared; the worker token is placed in /etc/cinemind/worker.env by the operator, never by this script"
