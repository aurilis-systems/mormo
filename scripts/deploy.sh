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

# Everything that runs has a version (docs/development.md, "Releases").
v=$(jq -r .version package.json)
if [ -z "${MORMO_UNRELEASED:-}" ] && [ "$(git rev-parse -q --verify "refs/tags/v$v^{commit}")" != "$(git rev-parse HEAD)" ]; then
  echo "this commit has no version of its own. Run: scripts/release.sh \"What it is\" (or set MORMO_UNRELEASED=1 to try something out)"; exit 1
fi

npm run --silent typecheck
tests=$(npm test --silent 2>/dev/null) || { sed -n '/failing tests/,$p' <<<"$tests"; echo "tests failed; nothing was deployed"; exit 1; }
rm -rf dist && npm run --silent build
git describe --always --dirty --abbrev=40 --exclude '*' > dist/REVISION

rsync -az --delete --exclude node_modules --exclude .git \
  dist package.json package-lock.json deploy design config.example.toml "$HOST":/tmp/mormo-release/
ssh "$HOST" 'sudo bash -s' <<'REMOTE'
set -euo pipefail
install -m 0755 /tmp/mormo-release/deploy/snapshot.sh /usr/local/sbin/mormo-snapshot
# Everything as it runs now, kept: the way back if this release is bad. No snapshot, no deploy.
if [ -f /opt/mormo/dist/main.js ] && [ -f /var/lib/mormo/mormo.db ]; then
  saved=$(mormo-snapshot create "before-$(cut -c1-7 /tmp/mormo-release/dist/REVISION)")
  echo "snapshot: $saved"
fi
rsync -a --delete /tmp/mormo-release/ /opt/mormo/
cd /opt/mormo && PATH=/opt/node/bin:$PATH npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
chown -R root:root /opt/mormo && chmod -R go-w /opt/mormo
# Only restart signal-cli when its unit actually changed: a restart drops the event stream for a moment.
before=$(sha256sum /etc/systemd/system/signal-cli.service 2>/dev/null | cut -d" " -f1)
install -m 0644 /opt/mormo/deploy/*.service /etc/systemd/system/
after=$(sha256sum /etc/systemd/system/signal-cli.service | cut -d" " -f1)
# Mormo's unit may write to apps' queues in here (docs/apps.md); a folder made after it starts would stay read-only.
install -d -m 0755 /var/lib/mormo-apps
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
  systemctl enable mormo && systemctl restart mormo
  for _ in $(seq 60); do sleep 2; curl -sf -m 5 "http://$(tailscale ip -4 | head -1):8787/healthz" >/dev/null && up=1 && break; done
  if [ -z "${up:-}" ]; then
    journalctl -u mormo -n 20 --no-pager -o cat
    [ -n "${saved:-}" ] && mormo-snapshot rollback "$saved"
    echo "the new release didn't come up healthy"; exit 1
  fi
  # The research worker runs from the same release.
  systemctl try-restart mormo-research 2>/dev/null || true
  # The self-edit pipeline, where it's set up, from the same release.
  [ ! -d /usr/local/lib/mormo-selfedit ] || bash deploy/selfedit/install.sh </dev/null
  # And the host updater. If its new version doesn't run, the old one stays and this deploy says so at the end.
  [ ! -d /etc/mormo-host-update ] || bash deploy/host/install.sh </dev/null || behind=1
  # Where that updater isn't set up to do it daily, old snapshots are cleaned up here.
  [ -d /etc/mormo-host-update ] || mormo-snapshot prune || echo "old snapshots weren't cleaned up (above)"
  systemctl --no-pager --lines=5 status mormo
  [ -z "${saved:-}" ] || echo "to go back: mormo-snapshot rollback $saved"
  [ -z "${behind:-}" ] || { echo "Mormo is deployed and healthy, but the host updater wasn't updated (above)"; exit 1; }
else
  echo "mormo not started: needs /var/lib/mormo/config.toml and ANTHROPIC_API_KEY in /etc/mormo/env"
fi
REMOTE
