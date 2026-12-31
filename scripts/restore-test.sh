#!/usr/bin/env bash
# Prove the newest backups can be restored: download, decrypt with the private key that only lives on
# this Mac, and check what's inside. Nothing is kept. Mormo is told, with a value only its backup holds.
#   MORMO_BACKUP_BUCKET=… [MORMO_GCLOUD_CONFIG=…] scripts/restore-test.sh [path/to/age-identity]
#   scripts/restore-test.sh --install     the same every week, by itself (macOS); --uninstall removes it
# The identity is ~/localonly/security/mormo/backup-identity.txt unless given.
set -euo pipefail
label=mormo.restore-test
plist=$HOME/Library/LaunchAgents/$label.plist
state="$HOME/Library/Application Support/$label"
[ "${1:-}" = --uninstall ] && { launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true; rm -f "$plist"; echo "removed"; exit 0; }
: "${MORMO_BACKUP_BUCKET:?set MORMO_BACKUP_BUCKET to the bucket the backups are in}"
export PYTHONWARNINGS=ignore # gcloud's own, about its libraries
export CLOUDSDK_ACTIVE_CONFIG_NAME=${MORMO_GCLOUD_CONFIG:-${CLOUDSDK_ACTIVE_CONFIG_NAME:-default}}

if [ "${1:-}" = --install ]; then
  self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
  mkdir -p "$(dirname "$plist")" "$state"
  # Looked at daily, so a week the Mac spent asleep is made up for; --weekly does nothing if one passed lately.
  rm -f "$plist"
  plutil -create xml1 "$plist"
  plutil -insert Label -string "$label" "$plist"
  plutil -insert ProgramArguments -json "$(jq -nc --arg s "$self" '["/bin/bash",$s,"--weekly"]')" "$plist"
  plutil -insert EnvironmentVariables -json "$(jq -nc --arg p "$(dirname "$(command -v gcloud)"):$(dirname "$(command -v age)"):/usr/bin:/bin:/usr/sbin" --arg b "$MORMO_BACKUP_BUCKET" --arg c "$CLOUDSDK_ACTIVE_CONFIG_NAME" '{PATH:$p,MORMO_BACKUP_BUCKET:$b,MORMO_GCLOUD_CONFIG:$c}')" "$plist"
  plutil -insert StartCalendarInterval -json '{"Hour":11,"Minute":10}' "$plist"
  plutil -insert ProcessType -string Background "$plist"
  plutil -insert StandardOutPath -string "$state/last.log" "$plist"
  plutil -insert StandardErrorPath -string "$state/last.log" "$plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "installed: every week, around 11:10. Its last run: $state/last.log"
  exit 0
fi

work=$(mktemp -d)
weekly=
finish() {
  local rc=$?
  rm -rf "$work"
  [ -n "$weekly" ] && [ $rc != 0 ] && osascript -e 'display notification "The weekly test restore failed. Run scripts/restore-test.sh in the mormo folder to see why." with title "Mormo backups"' >/dev/null 2>&1
  exit $rc
}
trap finish EXIT
if [ "${1:-}" = --weekly ]; then
  shift; weekly=1
  [ -z "$(find "$state/passed" -mtime -6 2>/dev/null)" ] || { echo "$(date): one passed this week"; exit 0; }
  : > "$state/last.log"; date
fi
ID=${1:-$HOME/localonly/security/mormo/backup-identity.txt}
command -v age >/dev/null || { echo "install age: brew install age"; exit 1; }
bad=0
check() { if [ "$2" = ok ]; then echo "  ok       $1"; else echo "  FAILED   $1: $2"; bad=1; fi; }

fetch() { # mormo|host: the newest of that kind, unpacked in $work/<kind>
  local newest
  newest=$(gcloud storage ls "gs://$MORMO_BACKUP_BUCKET/$1/**" | sort | tail -n 1)
  [ -n "$newest" ] || { echo "no $1 backups found"; return 1; }
  echo "newest $1 backup: ${newest##*/}"
  gcloud storage cp "$newest" "$work/$1.age" >/dev/null 2>&1
  age -d -i "$ID" -o "$work/$1.tgz" "$work/$1.age"
  mkdir "$work/$1" && tar -xzf "$work/$1.tgz" -C "$work/$1"
  # They're nightly, and the date is in the name.
  local day; day=$(grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' <<<"${newest##*/}" | head -n 1)
  check "made in the last 3 days" "$([ $(( $(date +%s) - $(date -j -f %F "$day" +%s) )) -lt 345600 ] && echo ok || echo "it's from $day")"
}

fetch mormo
x=$work/mormo
check "the database is intact" "$(sqlite3 "$x/mormo.db" 'PRAGMA integrity_check;' 2>&1 | head -n 1)"
for t in messages notes reminders tasks alerts triage wallets; do printf '           %-10s %s rows\n' "$t" "$(sqlite3 "$x/mormo.db" "SELECT COUNT(*) FROM $t" 2>/dev/null || echo -)"; done
check "it has the conversation" "$([ "$(sqlite3 "$x/mormo.db" 'SELECT COUNT(*) FROM messages')" -gt 0 ] && echo ok || echo empty)"
if [ -f "$x/vault.bundle" ]; then git init -q "$work/v"; check "the vault's history" "$(git -C "$work/v" bundle verify -q "$x/vault.bundle" >/dev/null 2>&1 && echo ok || echo "the bundle doesn't verify")"; fi
for f in config.toml secrets etc-mormo-env; do check "$f" "$([ -e "$x/$f" ] && echo ok || echo missing)"; done
for d in "$x"/signal-db/*/account.db; do [ ! -f "$d" ] || check "a Signal database" "$(sqlite3 "$d" 'PRAGMA integrity_check;' 2>&1 | head -n 1)"; done

# The server's own settings, where they're backed up too.
if gcloud storage ls "gs://$MORMO_BACKUP_BUCKET/host/" >/dev/null 2>&1; then
  fetch host
  for f in etc/fstab etc/ssh etc/systemd/system packages; do check "$f" "$([ -e "$work/host/$f" ] && echo ok || echo missing)"; done
fi
[ $bad = 0 ] || { echo "restore test FAILED"; exit 1; }

if [ -f "$x/restore-proof" ]; then
  url=$(sed -n 's/^base_url *= *"\(.*\)".*/\1/p' "$x/config.toml" | head -n 1)
  curl -sf -m 20 -o /dev/null -X POST "$url/restored/$(cat "$x/restore-proof")" || { echo "the backup is good, but Mormo couldn't be told"; exit 1; }
  echo "Mormo has been told"
fi
[ -z "$weekly" ] || touch "$state/passed"
echo "restore test passed"
