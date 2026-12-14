#!/usr/bin/env bash
# Drops anything a sandbox starts towards the host itself (sshd, the service's
# own port, Caddy). Sandbox networks are --internal, so they have no route out,
# but the bridge gateway is the host. Replies to connections the host opened
# (our checks) are still allowed. Idempotent; run as root at boot.
set -euo pipefail
for ipt in iptables ip6tables; do
  command -v "$ipt" >/dev/null || continue
  $ipt -C INPUT -i sdb+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null \
    || $ipt -I INPUT 1 -i sdb+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  $ipt -C INPUT -i sdb+ -j DROP 2>/dev/null \
    || $ipt -I INPUT 2 -i sdb+ -j DROP
done
echo "sandbox firewall rules in place"
