#!/usr/bin/env bash
# One-time, idempotent: Mormo's vault folder (a git repo) and a tailnet-only Syncthing.
# Run on the host as root after deploy:  ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-vault.sh
set -euo pipefail
V=/var/lib/mormo/vault; H=/var/lib/mormo/syncthing
TAILNET_IP=$(tailscale ip -4 | head -1)
install -d -m 0700 -o mormo -g mormo "$V" "$H" "$V/drafts" "$V/notes" "$V/research" "$V/briefs"
if [ ! -d "$V/.git" ]; then
  sudo -u mormo git -C "$V" init -q -b main
  printf '.stfolder\n.stversions/\n.stignore\n.obsidian/workspace*\n.DS_Store\n.trash/\n' | sudo -u mormo tee "$V/.gitignore" >/dev/null
  printf '# Mormo vault\n\nDocs Mormo writes for you, synced to your Mac. Edit anything; Mormo sees your changes.\n\n- drafts/: things to send or publish\n- notes/: reference notes\n- research/: write-ups\n- briefs/: morning briefs and digests\n' | sudo -u mormo tee "$V/README.md" >/dev/null
  sudo -u mormo git -C "$V" -c user.name=Mormo -c user.email="mormo@$(hostname -s)" add -A
  sudo -u mormo git -C "$V" -c user.name=Mormo -c user.email="mormo@$(hostname -s)" commit -q -m "Start the vault"
fi
# Never sync .git: history lives on the host only, and two-way-synced git dirs corrupt.
printf '.git\n.DS_Store\n' | sudo -u mormo tee "$V/.stignore" >/dev/null
systemctl enable --now syncthing-mormo >/dev/null 2>&1
for i in $(seq 1 30); do [ -f "$H/config.xml" ] && grep -q "<apikey>" "$H/config.xml" && break; sleep 1; done
KEY=$(sed -n 's:.*<apikey>\(.*\)</apikey>.*:\1:p' "$H/config.xml")
api() { sudo -u mormo curl -sf -H "X-API-Key: $KEY" -H "Content-Type: application/json" "http://127.0.0.1:8385$@"; }
for i in $(seq 1 30); do api /rest/system/ping >/dev/null 2>&1 && break; sleep 1; done
api /rest/config/options -X PATCH -d "{\"listenAddresses\":[\"tcp://$TAILNET_IP:22000\"],\"globalAnnounceEnabled\":false,\"localAnnounceEnabled\":false,\"relaysEnabled\":false,\"natEnabled\":false,\"urAccepted\":-1,\"crashReportingEnabled\":false,\"autoUpgradeIntervalH\":0,\"startBrowser\":false}" >/dev/null
api /rest/config/folders/default -X DELETE >/dev/null 2>&1 || true
api /rest/config/folders/mormo-vault >/dev/null 2>&1 || api /rest/config/folders -X POST -d "{\"id\":\"mormo-vault\",\"label\":\"Mormo\",\"path\":\"$V\",\"type\":\"sendreceive\",\"fsWatcherEnabled\":true,\"versioning\":{\"type\":\"trashcan\",\"params\":{\"cleanoutDays\":\"30\"}}}" >/dev/null
echo "host device id: $(api /rest/system/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["myID"])')"
echo "listening on tcp://$TAILNET_IP:22000 (tailnet only)"
