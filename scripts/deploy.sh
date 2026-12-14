#!/usr/bin/env bash
# Run on your laptop, from the repo: copies the committed code to the server
# and runs the setup there. Use it for the first install and for updates.
#   scripts/deploy.sh <user>@<public-ip>
set -euo pipefail
TARGET="${1:?usage: scripts/deploy.sh <user>@<public-ip>}"
IP="${TARGET#*@}"
cd "$(git rev-parse --show-toplevel)"
git archive --format=tar HEAD | ssh "$TARGET" 'sudo rm -rf /opt/stilldone.new && sudo mkdir -p /opt/stilldone.new && sudo tar -x -C /opt/stilldone.new \
  && if [ -d /opt/stilldone/service/node_modules ]; then sudo mv /opt/stilldone/service/node_modules /opt/stilldone.new/service/; fi \
  && sudo rm -rf /opt/stilldone && sudo mv /opt/stilldone.new /opt/stilldone'
ssh "$TARGET" "sudo bash /opt/stilldone/scripts/setup-server.sh $IP"
