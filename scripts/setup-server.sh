#!/usr/bin/env bash
# Sets up (or updates) the Still Done server on a fresh Ubuntu 24.04 VM.
# Run on the server as root, from the unpacked repo:
#   sudo bash /opt/stilldone/scripts/setup-server.sh <public-ip>
# Safe to run again after a code update: it reinstalls dependencies and restarts.
set -euo pipefail

IP="${1:?usage: setup-server.sh <public-ip>}"
REPO=/opt/stilldone
DATA=/var/lib/stilldone
HOST="${IP//./-}.sslip.io"
APP_ID="$(sed -n 's/^  id: \(ari:cloud:ecosystem::app\/[0-9a-f-]*\)$/\1/p' "$REPO/forge/manifest.yml")"
[ -n "$APP_ID" ] || { echo "no app id in forge/manifest.yml" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "== packages"
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https >/dev/null

if ! command -v docker >/dev/null; then
  echo "== docker"
  curl -fsSL https://get.docker.com | sh >/dev/null
fi

if ! command -v runsc >/dev/null; then
  echo "== gVisor"
  if curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" > /etc/apt/sources.list.d/gvisor.list \
    && apt-get update -qq && apt-get install -y -qq runsc >/dev/null; then
    runsc install
    systemctl restart docker
  else
    echo "gVisor could not be installed; sandboxes will use Docker's default runtime" >&2
  fi
fi
RUNTIME=""
if command -v runsc >/dev/null && docker run --rm --runtime=runsc mirror.gcr.io/library/alpine:3.20 true >/dev/null 2>&1; then
  RUNTIME=runsc
fi
echo "sandbox runtime: ${RUNTIME:-docker default}"
[ -n "$RUNTIME" ] || echo "note: without gVisor the judges' free-form console stays off" >&2

if ! node -v 2>/dev/null | grep -q '^v2[2-9]'; then
  echo "== node 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

if ! command -v caddy >/dev/null; then
  echo "== caddy"
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi

echo "== host firewall for sandboxes"
install -m 0755 "$REPO/scripts/sandbox-firewall.sh" /usr/local/sbin/stilldone-sandbox-firewall
printf '%s\n' '[Unit]' 'Description=Drop traffic from Still Done sandboxes to this host' 'After=network-online.target docker.service' '' \
  '[Service]' 'Type=oneshot' 'ExecStart=/usr/local/sbin/stilldone-sandbox-firewall' 'RemainAfterExit=yes' '' \
  '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/stilldone-firewall.service
systemctl daemon-reload
systemctl enable -q stilldone-firewall
systemctl restart stilldone-firewall

echo "== service"
id stilldone >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin stilldone
usermod -aG docker stilldone
mkdir -p "$DATA" && chown stilldone:stilldone "$DATA"
chown -R stilldone:stilldone "$REPO"
(cd "$REPO/service" && sudo -u stilldone -H npm ci --no-audit --no-fund --loglevel=error)
for img in postgres:14-alpine postgres:16-alpine; do docker pull -q "mirror.gcr.io/library/$img" >/dev/null; done

cat > /etc/systemd/system/stilldone.service <<EOF
[Unit]
Description=Still Done remote service
After=network-online.target docker.service
Requires=docker.service

[Service]
User=stilldone
Group=stilldone
WorkingDirectory=$REPO/service
Environment=FORGE_APP_ID=$APP_ID
Environment=DATA_DIR=$DATA
Environment=PORT=8080
Environment=SANDBOX_RUNTIME=$RUNTIME
Environment=SANDBOX_TTL_HOURS=72
Environment=SUPPORT_CONTACT=${SUPPORT_CONTACT:-mabhirama06@hotmail.com}
Environment=MAX_SANDBOXES=24
# Local overrides (capacity, TTL) without a redeploy; optional.
EnvironmentFile=-/etc/stilldone/stilldone.env
ExecStart=/usr/bin/node --import tsx src/main.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# Access log without request or response headers (they carry Forge tokens).
touch /var/lib/caddy/stilldone-access.log && chown caddy:caddy /var/lib/caddy/stilldone-access.log
SPIKE=""
if [ -f /etc/systemd/system/stilldone-spike.service ]; then
  SPIKE="  handle /spike/* {
    reverse_proxy 127.0.0.1:8090
  }"
fi
cat > /etc/caddy/Caddyfile <<EOF
$HOST {
  log {
    output file /var/lib/caddy/stilldone-access.log {
      roll_size 20MiB
      roll_keep 5
    }
    format filter {
      wrap json
      fields {
        request>headers delete
        resp_headers delete
      }
    }
  }
$SPIKE
  handle {
    reverse_proxy 127.0.0.1:8080
  }
}
EOF

echo "== journald and backups"
mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=500M\n' > /etc/systemd/journald.conf.d/stilldone.conf
systemctl restart systemd-journald
command -v sqlite3 >/dev/null || apt-get install -y -qq sqlite3 >/dev/null
install -m 0755 "$REPO/scripts/backup-db.sh" /usr/local/sbin/stilldone-backup-db
printf '%s\n' '[Unit]' 'Description=Back up the Still Done database' '' \
  '[Service]' 'Type=oneshot' "ExecStart=/usr/local/sbin/stilldone-backup-db $DATA" > /etc/systemd/system/stilldone-backup.service
printf '%s\n' '[Unit]' 'Description=Back up the Still Done database daily' '' \
  '[Timer]' 'OnCalendar=*-*-* 03:30:00 UTC' 'Persistent=true' '' '[Install]' 'WantedBy=timers.target' > /etc/systemd/system/stilldone-backup.timer
systemctl daemon-reload
systemctl enable -q --now stilldone-backup.timer

echo "== monitoring (pushes to the ntfy topic in /etc/stilldone/monitor.env)"
mkdir -p /etc/stilldone
[ -f /etc/stilldone/monitor.env ] || { echo "NTFY_TOPIC=stilldone-$(openssl rand -hex 8)" > /etc/stilldone/monitor.env; chmod 600 /etc/stilldone/monitor.env; }
install -m 0755 "$REPO/scripts/monitor.sh" /usr/local/sbin/stilldone-monitor
printf '%s\n' '[Unit]' 'Description=Check Still Done and push an alert when it changes' '' \
  '[Service]' 'Type=oneshot' "ExecStart=/usr/local/sbin/stilldone-monitor $HOST" > /etc/systemd/system/stilldone-monitor.service
printf '%s\n' '[Unit]' 'Description=Check Still Done every 5 minutes' '' \
  '[Timer]' 'OnBootSec=2min' 'OnUnitActiveSec=5min' '' '[Install]' 'WantedBy=timers.target' > /etc/systemd/system/stilldone-monitor.timer
systemctl daemon-reload
systemctl enable -q --now stilldone-monitor.timer

systemctl daemon-reload
systemctl enable -q --now stilldone
systemctl restart stilldone
systemctl reload caddy || systemctl restart caddy

echo "== checking https://$HOST/healthz (the certificate can take a minute)"
for i in $(seq 1 30); do
  if curl -fsS "https://$HOST/healthz" >/dev/null 2>&1; then
    echo "OK: Still Done is live at https://$HOST"
    echo "Put this in forge/manifest.yml under remotes -> baseUrl: https://$HOST"
    exit 0
  fi
  sleep 4
done
echo "not reachable yet; check: journalctl -u stilldone -n 50 and journalctl -u caddy -n 50" >&2
exit 1
