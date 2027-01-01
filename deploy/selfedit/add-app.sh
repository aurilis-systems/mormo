#!/usr/bin/env bash
# Let Mormo build and ship another repository (docs/apps.md). As root, after writing /etc/mormo-apps/<name>.json:
#   sudo bash /opt/mormo/deploy/selfedit/add-app.sh <name>        set it up; safe to run again
#   sudo bash /opt/mormo/deploy/selfedit/add-app.sh <name> off    stop it; its data, builds and release stay
# Mormo can't run this, and neither can a build: what may be built here is decided by hand.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
lib=/usr/local/lib/mormo-selfedit
export MORMO_PROJECT=${1:?usage: add-app.sh <name> [off]}
. "$lib/ship-lib.sh"   # refuses a definition it can't use, and says why
cd /   # the app's users can't enter whatever folder this was started in
name=$PROJECT
units=("mormo-app-builder@$name.path" "mormo-app-builder@$name.timer" "mormo-app-shipper@$name.path")
if [ "${2:-}" = off ]; then
  systemctl disable --now "${units[@]}" "mormo-app-web@$name.socket" "mormo-app-web@$name.service" "mormo-app@$name.service" "mormo-app-builder@$name.service" 2>/dev/null || true
  echo "$NAME is stopped. Its files are still in $JOBS and $(dirname "$APP")."; exit 0
fi

getent group mormo-app-net >/dev/null || groupadd --system mormo-app-net
# Three users that have nothing to do with each other: one builds, one checks again, one runs it.
for part in b v a; do
  id "mormo-$part-$name" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir "$JOBS" --shell /usr/sbin/nologin "mormo-$part-$name"
done
usermod -aG mormo-app-net "mormo-b-$name"
usermod -aG mormo-app-net "mormo-v-$name"

# As in setup.sh: each side can write only where it must. The setgid folders hand new files to the reader's
# group, so neither side is in the other's.
install -d -m 0755 "$JOBS"
install -d -m 2750 -o mormo -g "mormo-b-$name" "$JOBS/queue"
install -d -m 0700 -o mormo -g mormo "$JOBS/approved"
install -d -m 2750 -o "mormo-b-$name" -g mormo-jobs "$JOBS/results"
install -d -m 0750 -o root -g mormo-jobs "$JOBS/shipped"
install -d -m 0700 "$JOBS/approvals-done"
install -d -m 0750 -o root -g "mormo-b-$name" "$JOBS/src"
install -d -m 0711 "$WORK"
install -d -m 0700 -o "mormo-b-$name" -g "mormo-b-$name" "$JOBS/builder"
install -d -m 0700 -o "mormo-v-$name" -g "mormo-v-$name" "$VERIFY"
install -d -m 0700 -o "mormo-a-$name" -g "mormo-a-$name" "$JOBS/data"
install -d -m 0755 /opt/mormo-apps
install -d -m 0750 -o root -g "mormo-a-$name" "$(dirname "$APP")"
install -d -m 0755 "$APP"
install -d -m 0700 /etc/mormo-app-env

# A deploy key for this repository alone.
install -d -m 0700 /etc/mormo-shipper/apps "$(dirname "$DEPLOY_KEY")"
repo=$(def repo)
if [ ! -d "$SRC/.git" ]; then
  if [[ "$repo" == git@* ]]; then
    [ -f "$DEPLOY_KEY" ] || ssh-keygen -q -t ed25519 -N "" -C "mormo-$name@$(hostname -s)" -f "$DEPLOY_KEY"
    if ! git ls-remote -q "$repo" HEAD >/dev/null 2>&1; then
      echo; echo "Add this deploy key to $repo (Settings → Deploy keys, allow write), then run this again:"
      cat "$DEPLOY_KEY.pub"; exit 2
    fi
  fi
  git clone -q "$repo" "$SRC"
fi
[ "$(g remote get-url origin)" = "$repo" ] || { echo "$SRC is a checkout of another repository than the definition names; stopping"; exit 1; }
g rev-parse -q --verify "origin/$BRANCH" >/dev/null || { echo "$repo has no branch $BRANCH yet: it needs a first commit"; exit 1; }
[ -z "$VERSIONS" ] || { [ -n "$(version_of "origin/$BRANCH")" ] && g show "origin/$BRANCH:CHANGELOG.md" 2>/dev/null | grep -q '^## Unreleased'; } \
  || { echo "for a version on every change, $BRANCH needs one in package.json or VERSION (like 0.1.0), and a CHANGELOG.md with \"## Unreleased\". Or set \"versions\": false"; exit 1; }
chmod -R a+rX "$SRC"
if [ ! -d "$JOBS/builder/repo/.git" ]; then
  # Before any of its code has run, so this is still our own git in an empty home.
  runuser -u "mormo-b-$name" -- env HOME="$JOBS/builder" bash -c 'git config --global safe.directory "*" && git clone -q "$1" "$HOME/repo"' _ "$SRC"
fi

systemctl enable --now mormo-egress.service "${units[@]}" >/dev/null 2>&1
[ "$SHIPS" != service ] || systemctl enable --now "mormo-app-web@$name.socket" >/dev/null 2>&1
# It starts with its first ship. Until then there's nothing to run.
[ "$SHIPS" != service ] || systemctl enable "mormo-app@$name.service" >/dev/null 2>&1
echo "$NAME is set up: ask Mormo for a change to it."
