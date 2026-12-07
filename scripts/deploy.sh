#!/usr/bin/env bash
# Build locally, ship to the host ($MORMO_HOST), install units, restart. Secrets are never copied by this script.
set -euo pipefail
HOST=${MORMO_HOST:?set MORMO_HOST to the ssh host Mormo runs on}
cd "$(dirname "$0")/.."

# Self-edits ship from the host straight to GitHub. Never deploy a checkout that's missing them,
# or this deploy would silently roll them back.
git fetch -q origin
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "origin/main has commits this checkout doesn't (probably a shipped self-edit). Run: git pull --rebase"; exit 1
fi

npm run --silent typecheck
npm test --silent >/dev/null
rm -rf dist && npm run --silent build

rsync -az --delete --exclude node_modules --exclude .git \
  dist package.json package-lock.json deploy design config.example.toml "$HOST":/tmp/mormo-release/
ssh "$HOST" 'sudo bash -s' <<'REMOTE'
set -euo pipefail
rsync -a --delete /tmp/mormo-release/ /opt/mormo/
cd /opt/mormo && PATH=/opt/node/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
chown -R root:root /opt/mormo && chmod -R go-w /opt/mormo
# Only restart signal-cli when its unit actually changed: a restart drops the event stream for a moment.
before=$(sha256sum /etc/systemd/system/signal-cli.service 2>/dev/null | cut -d" " -f1)
install -m 0644 /opt/mormo/deploy/*.service /etc/systemd/system/
after=$(sha256sum /etc/systemd/system/signal-cli.service | cut -d" " -f1)
systemctl daemon-reload
systemctl enable --now mormo-firewall >/dev/null 2>&1
# signal-cli reads only its account number, from its own file.
if [ ! -f /etc/mormo/signal.env ] && grep -q '^MORMO_SIGNAL_ACCOUNT=+' /etc/mormo/env; then
  grep '^MORMO_SIGNAL_ACCOUNT=' /etc/mormo/env > /etc/mormo/signal.env && chown root:mormo /etc/mormo/signal.env && chmod 640 /etc/mormo/signal.env
  sed -i '/^MORMO_SIGNAL_ACCOUNT=/d' /etc/mormo/env
fi
if [ -f /etc/mormo/signal.env ]; then
  systemctl enable signal-cli >/dev/null 2>&1
  if [ "$before" != "$after" ] || ! systemctl is-active --quiet signal-cli; then systemctl restart signal-cli; fi
fi
if [ -f /var/lib/mormo/config.toml ] && grep -q '^ANTHROPIC_API_KEY=' /etc/mormo/env; then
  systemctl enable mormo && systemctl restart mormo && sleep 2 && systemctl --no-pager --lines=5 status mormo
else
  echo "mormo not started: needs /var/lib/mormo/config.toml and ANTHROPIC_API_KEY in /etc/mormo/env"
fi
REMOTE
