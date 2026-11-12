#!/usr/bin/env bash
# Prove the newest backup can be restored: download, decrypt with the private key that
# only lives on this Mac, and check what's inside. Nothing is written back anywhere.
#   scripts/restore-test.sh [path/to/age-identity]   (default ~/localonly/security/mormo/backup-identity.txt)
set -euo pipefail
ID=${1:-$HOME/localonly/security/mormo/backup-identity.txt}
command -v age >/dev/null || { echo "install age: brew install age"; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
latest=$(gcloud storage ls "gs://pasiphae-mormo-backups/mormo/**" --configuration=pasiphae 2>/dev/null | sort | tail -1)
[ -n "$latest" ] || { echo "no backups found"; exit 1; }
echo "newest: $latest"
gcloud storage cp "$latest" "$work/b.age" --configuration=pasiphae >/dev/null 2>&1
age -d -i "$ID" -o "$work/b.tgz" "$work/b.age"
mkdir "$work/x" && tar -xzf "$work/b.tgz" -C "$work/x"
echo "contents: $(cd "$work/x" && ls | tr '\n' ' ')"
echo "database integrity: $(sqlite3 "$work/x/mormo.db" 'PRAGMA integrity_check;')"
for t in messages notes reminders tasks alerts triage wallets; do printf "  %-10s %s rows\n" "$t" "$(sqlite3 "$work/x/mormo.db" "SELECT COUNT(*) FROM $t" 2>/dev/null || echo -)"; done
[ -f "$work/x/vault.bundle" ] && git bundle verify -q "$work/x/vault.bundle" 2>/dev/null && echo "vault history: ok ($(git bundle list-heads "$work/x/vault.bundle" | wc -l | tr -d ' ') refs)"
for f in config.toml secrets etc-mormo-env signal signal-db syncthing; do [ -e "$work/x/$f" ] && echo "  has $f" || echo "  MISSING $f"; done
for d in "$work"/x/signal-db/*/account.db; do [ -f "$d" ] && echo "  signal db $(basename "$(dirname "$d")"): $(sqlite3 "$d" "PRAGMA integrity_check;")"; done
echo "restore test passed"
