#!/usr/bin/env bash
# Root: install the host updater, its release keys and the timers' units from this folder. Run by
# updates.sh, and by scripts/deploy.sh after each healthy deploy, so the server never runs an older
# updater than its release. Checked first, and put back as it was if the new one doesn't run.
# It leaves the rest alone: packages and apt's settings are updates.sh's, the firewall and SSH harden.sh's.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
bin=/usr/local/sbin/mormo-host-update keys=/etc/mormo-host-update units=/etc/systemd/system
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/new" "$work/old"

cp "$here/mormo-host-update" "$here"/mormo-host-update.{service,timer} "$here"/mormo-data.{service,timer} "$work/new/"
for k in "$here"/keys/*.asc; do gpg --batch --quiet --homedir "$work" --dearmor < "$k" > "$work/new/$(basename "$k" .asc).gpg"; done
at() { case "$1" in mormo-host-update) echo "$bin" ;; *.gpg) echo "$keys/$1" ;; *) echo "$units/$1" ;; esac; }
changed=()
for f in $(ls "$work/new"); do
  cmp -s "$work/new/$f" "$(at "$f")" && continue
  changed+=("$f"); [ ! -e "$(at "$f")" ] || cp -p "$(at "$f")" "$work/old/$f"
done
[ ${#changed[@]} -gt 0 ] || { echo "host scripts: already current"; exit 0; }

bash -n "$work/new/mormo-host-update"
systemd-analyze verify "$work"/new/*.service "$work"/new/*.timer

# Files are replaced, not rewritten, so an update that's running finishes as it was.
put() { install -m "$([ "$1" = mormo-host-update ] && echo 0755 || echo 0644)" "$2/$1" "$(at "$1").new" && mv -f "$(at "$1").new" "$(at "$1")"; }
install -d -m 0755 "$keys" /var/lib/mormo-host-update
for f in "${changed[@]}"; do put "$f" "$work/new"; done
systemctl daemon-reload
# A dry run changes nothing. It must finish and say something about each part, whatever the network does.
if ! timeout 300 "$bin" --dry-run > "$work/dry" 2>"$work/err" || ! sed -n '/^\[/,$p' "$work/dry" | jq -e 'length >= 5 and all(.component != "" and .action != "")' >/dev/null; then
  for f in "${changed[@]}"; do if [ -e "$work/old/$f" ]; then put "$f" "$work/old"; else rm -f "$(at "$f")"; fi; done
  systemctl daemon-reload
  tail -n 5 "$work/err" "$work/dry"
  echo "host scripts: the new updater doesn't run, so the old one is back"; exit 1
fi
# A changed schedule counts only once its timer restarts.
for f in "${changed[@]}"; do case "$f" in *.timer) systemctl try-restart "$f" ;; esac; done
echo "host scripts: installed ${changed[*]}"
