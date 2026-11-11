#!/usr/bin/env bash
# Build locally, ship to ganymede, install units, restart. Secrets are never copied by this script.
set -euo pipefail
HOST=${HOST:-ganymede}
cd "$(dirname "$0")/.."

npm run --silent typecheck
npm test --silent >/dev/null
rm -rf dist && npm run --silent build

rsync -az --delete --exclude node_modules --exclude .git \
  dist package.json package-lock.json deploy design config.example.toml "$HOST":/tmp/mormo-release/
ssh "$HOST" 'sudo bash -s' <<'REMOTE'
set -euo pipefail
rsync -a --delete /tmp/mormo-release/ /opt/mormo/
cd /opt/mormo && PATH=/opt/node/bin:$PATH npm ci --omit=dev --no-audit --no-fund --silent
chown -R root:root /opt/mormo
install -m 0644 /opt/mormo/deploy/mormo.service /opt/mormo/deploy/signal-cli.service /etc/systemd/system/
systemctl daemon-reload
if grep -q '^MORMO_SIGNAL_ACCOUNT=+' /etc/mormo/env; then systemctl enable --now signal-cli; fi
if [ -f /var/lib/mormo/config.toml ] && grep -q '^ANTHROPIC_API_KEY=' /etc/mormo/env; then
  systemctl enable mormo && systemctl restart mormo && sleep 2 && systemctl --no-pager --lines=5 status mormo
else
  echo "mormo not started: needs /var/lib/mormo/config.toml and ANTHROPIC_API_KEY in /etc/mormo/env"
fi
REMOTE
