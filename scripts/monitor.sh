#!/bin/bash
# Watches Still Done from its own server every few minutes and pushes a phone
# notification (ntfy) only when something changes: the service goes down or
# comes back, Caddy or the service stops, or the disk passes 85 %.
# The ntfy topic lives in /etc/stilldone/monitor.env, never in the repository.
set -u
HOST="$1"
. /etc/stilldone/monitor.env   # NTFY_TOPIC=...
STATE=/var/lib/stilldone-monitor; mkdir -p "$STATE"

push() {  # push <title> <priority> <message>
  curl -fsS -m 15 -H "Title: $1" -H "Priority: $2" -H "Tags: stilldone" \
    -d "$3" "https://ntfy.sh/$NTFY_TOPIC" >/dev/null || true
}

check() {
  local code
  code=$(curl -s -m 15 -o /dev/null -w '%{http_code}' "https://$HOST/healthz") || true
  [ "$code" = 200 ] && return 0
  sleep 20
  code=$(curl -s -m 15 -o /dev/null -w '%{http_code}' "https://$HOST/healthz") || true
  [ "$code" = 200 ] && return 0
  echo "healthz answered ${code:-nothing} twice; stilldone $(systemctl is-active stilldone), caddy $(systemctl is-active caddy)"
  return 1
}

was=$(cat "$STATE/up" 2>/dev/null || echo up)
if why=$(check); then
  [ "$was" = down ] && push "Still Done is back up" default "https://$HOST/healthz answers 200 again ($(date -u +%H:%M) UTC)."
  echo up > "$STATE/up"
else
  [ "$was" = up ] && push "Still Done is DOWN" urgent "$why at $(date -u +%H:%M) UTC. On the server: journalctl -u stilldone -n 100; systemctl status stilldone caddy"
  echo down > "$STATE/up"
fi

used=$(df --output=pcent / | tail -1 | tr -dc 0-9)
if [ "$used" -ge 85 ]; then
  last=$(cat "$STATE/disk" 2>/dev/null || echo 0)
  now=$(date +%s)
  if [ $((now - last)) -ge 86400 ]; then
    push "Still Done server disk at ${used}%" high "Biggest users: $(du -xsh /var/lib/docker /var/lib/stilldone /var/log 2>/dev/null | tr '\n' ' '). Try: docker image prune -f"
    echo "$now" > "$STATE/disk"
  fi
fi
