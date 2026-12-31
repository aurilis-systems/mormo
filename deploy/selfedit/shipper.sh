#!/usr/bin/env bash
# The self-edit shipper. Runs as root under mormo-shipper.service, only when Mormo has
# written an approval (after the owner's code-checked "yes") to /var/lib/mormo-jobs/approved.
#
# It trusts nothing the builder controls. The builder runs arbitrary code by design (tests,
# npm), so it's treated as possibly hostile:
#   - the builder is stopped for the whole run, so nothing of it is live
#   - its commit arrives as a git bundle (plain data); root never runs git inside its repo
#   - the diff is re-derived (no rename detection, binary content as text) and must hash to
#     exactly what the owner approved; protected paths, binary files and packages from
#     anywhere but the npm registry are refused
#   - checks and the build run on a clean export of that commit, in a throwaway sandbox user
#     with no git/npm config and no install scripts, then root installs with scripts off too
#   - root never opens a path inside the builder's directories
# then deploys with automatic rollback, and pushes (a repo-only deploy key) once healthy.
#
# Every approval it takes gets an outcome in shipped/<id>.json, even if this script is killed:
# each step is noted first, and ExecStopPost (--stopped) or the next run closes what was left.
set -uo pipefail
. "$(dirname "$0")/ship-lib.sh"
BUILDER_REPO=${MORMO_BUILDER_REPO:-/var/lib/mormo-builder/repo}
VERIFY=${MORMO_VERIFY:-/var/lib/mormo-verify}
export PATH=${MORMO_SHIPPER_PATH:-/opt/node/bin:/usr/sbin:/usr/bin:/sbin:/bin}
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
FORBIDDEN='^(deploy/|scripts/|\.github/|src/selfedit\.ts$|src/tools/selfedit\.ts$|src/autoship\.ts$)'
BINARY_OK='^design/.*\.(png|jpe?g|ico|icns)$'
umask 022
install -d -m 0755 "$WORK"

healthy() { systemctl is-active -q mormo && curl -sf -m 5 "${MORMO_HEALTH_URL:-http://$(tailscale ip -4 2>/dev/null | head -1):8787/healthz}" >/dev/null; }
wait_healthy() { local s; s=$(date +%s); until healthy; do [ $(( $(date +%s) - s )) -ge 120 ] && return 1; sleep 3; done; sleep "${MORMO_HEALTH_WAIT:-30}"; healthy; }

# The same diff the builder hashed and Mormo showed: no rename detection, binary as text, and
# full hashes (short ones get longer as a repo grows, so two clones could disagree).
diff_of() { git diff --no-renames --text --full-index "$1" "$2"; }

ship() {
  local id=$1 hash=$2 log="$JOBS/shipped/$1.verify.log"
  : > "$log"; chmod 0640 "$log"; chgrp mormo-jobs "$log"
  # result.json is builder-written: read it as data only (jq on a regular file, no symlinks).
  local res="$JOBS/results/$id/result.json"
  [ -f "$res" ] && [ ! -L "$res" ] || { status "$id" failed "no build result"; return; }
  [ "$(jq -r .status "$res")" = ready ] || { status "$id" failed "build isn't ready"; return; }
  local base commit
  base=$(jq -r .base "$res"); commit=$(jq -r .commit "$res")
  [[ "$base" =~ ^[0-9a-f]{40}$ && "$commit" =~ ^[0-9a-f]{40}$ ]] || { status "$id" failed "bad commit ids"; return; }

  cd "$SRC" || { status "$id" failed "the source checkout is missing"; return; }
  settle_unpushed || { status "$id" failed "an earlier ship isn't on GitHub yet, and shipping this would undo it" '{"again":true}'; return; }
  git fetch -q origin || { status "$id" failed "couldn't fetch from GitHub" '{"again":true}'; return; }
  git checkout -q -f main && git reset -q --hard origin/main
  [ "$(git rev-parse HEAD)" = "$base" ] || { status "$id" failed "main changed since this was built; ask Mormo to rebuild it"; return; }

  # The builder packs its branch into a bundle in a fresh directory; root reads it as data.
  local tmp; tmp=$(mktemp -d "$WORK/bundle.XXXXXX")
  chown mormo-builder "$tmp" && chmod 0700 "$tmp"
  runuser -u mormo-builder -- env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c safe.directory='*' -C "$BUILDER_REPO" bundle create -q "$tmp/job.bundle" "job-$id" 2>>"$log"
  chown -R root:root "$tmp"
  if [ -L "$tmp/job.bundle" ] || ! git fetch -q "$tmp/job.bundle" "job-$id:refs/jobs/$id" 2>>"$log"; then
    rm -rf "$tmp"; status "$id" failed "couldn't read the builder's branch"; return
  fi
  rm -rf "$tmp"
  [ "$(git rev-parse "refs/jobs/$id")" = "$commit" ] || { status "$id" failed "the builder's branch moved after the build"; return; }
  [ "$(git rev-parse "refs/jobs/$id^")" = "$base" ] || { status "$id" failed "the change isn't a single commit on main"; return; }

  [ "$(diff_of "$base" "$commit" | sha256sum | cut -d' ' -f1)" = "$hash" ] || { status "$id" failed "the diff doesn't match the one you approved"; return; }
  local bad binary hosts
  bad=$(git diff --no-renames --name-only "$base" "$commit" | grep -E "$FORBIDDEN" || true)
  [ -z "$bad" ] || { status "$id" refused "touches protected files: $(echo $bad)"; return; }
  binary=$(git diff --no-renames --numstat "$base" "$commit" | awk -F'\t' '$1=="-"{print $3}' | grep -vE "$BINARY_OK" || true)
  [ -z "$binary" ] || { status "$id" refused "contains binary files: $(echo $binary)"; return; }
  hosts=$(git show "$commit:package-lock.json" 2>/dev/null | grep -o '"resolved": *"[^"]*"' | grep -v '"https://registry.npmjs.org/' || true)
  [ -z "$hosts" ] || { status "$id" refused "package-lock pulls packages from outside the npm registry"; return; }

  local ver; ver=$(version_of "$commit")
  [ -n "$ver" ] && [ "$ver" != "$(version_of "$base")" ] || { status "$id" failed "it has no version of its own; ask Mormo to rebuild it"; return; }

  ship_step "$id" "re-running the checks" "$commit"
  # Checks and build on a clean export of the approved commit, as mormo-verify (its own user,
  # no groups, a home only it and root can enter), sandboxed, with no git/npm config.
  rm -f "$WORK/job.tar"; git archive --format=tar -o "$WORK/job.tar" "$commit" && chmod 0644 "$WORK/job.tar"
  local rc=0
  systemd-run --wait --pipe --quiet --collect --unit "mormo-verify-$id" \
      -p User=mormo-verify -p Group=mormo-verify -p WorkingDirectory="$VERIFY" -p ReadWritePaths="$VERIFY" \
      -p Environment="HOME=$VERIFY CI=1 PATH=/opt/node/bin:/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null npm_config_userconfig=/dev/null npm_config_update_notifier=false" \
      -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes -p NoNewPrivileges=yes \
      -p InaccessiblePaths="/var/lib/mormo /etc/mormo /etc/mormo-shipper /etc/mormo-builder /var/lib/mormo-builder /var/lib/mormo-jobs /var/lib/mormo-src /var/lib/proton-bridge /data /root /home" \
      -p ReadOnlyPaths="$WORK/job.tar" \
      -p IPAddressDeny="100.64.0.0/10 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 fc00::/7 fe80::/10" \
      -p IPAddressAllow="100.100.100.100 fd7a:115c:a1e0::53" \
      /usr/bin/timeout -k 30 30m /bin/bash -c "set -e; rm -rf src; mkdir src; tar -xf $WORK/job.tar -C src; cd src; npm ci --ignore-scripts --no-audit --no-fund --silent; npm run --silent typecheck; npm test --silent; npm run --silent build" >>"$log" 2>&1 || rc=$?
  case $rc in
    0) ;;
    124|137) status "$id" failed "the checks didn't finish within 30 minutes when re-run before shipping (verify log)"; return ;;
    *) status "$id" failed "checks failed when re-run before shipping (verify log)"; return ;;
  esac
  local built=$VERIFY/src
  [ -d "$built/dist" ] || { status "$id" failed "the build produced no dist/"; return; }

  # Deploy, keeping the current release to roll back to. Install scripts stay off.
  ship_step "$id" "saving the running version" "$commit"
  rsync -a --delete "$APP/" "$APP.prev/" || { status "$id" failed "couldn't save the running version to roll back to; nothing was deployed"; return; }
  ship_step "$id" "deploying" "$commit"
  local since; since=$(date +%s)
  rsync -a --delete --exclude node_modules "$built/dist" "$built/package.json" "$built/package-lock.json" "$built/design" "$built/config.example.toml" "$APP/"
  echo "$commit" > "$APP/dist/REVISION"
  (cd "$APP" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent) && chown -R root:root "$APP" && chmod -R go-w "$APP"
  restart_mormo
  ship_step "$id" "health check" "$commit"
  if ! wait_healthy; then
    # What it said on the way down, or a rollback can't be explained.
    { echo "Mormo's log on the new version:"; journalctl -u mormo --since "@$since" -n 60 -o cat --no-pager; } >>"$log" 2>&1
    rsync -a --delete "$APP.prev/" "$APP/"
    restart_mormo
    status "$id" rolled_back "Mormo wasn't healthy on the new code, so the previous version is back"
    return
  fi
  ship_step "$id" "pushing" "$commit"
  git merge -q --ff-only "refs/jobs/$id" 2>>"$log"
  if push_main "$id" "$commit"; then status "$id" shipped "$ver is deployed and pushed ($(git rev-parse --short "$commit"))"
  else not_pushed "$id" "$push_error. It's retried every 15 minutes, and nothing else builds or ships until it's there"; fi
}

# Nothing of the builder may run while shipping. The lock first, then the stop: a build that
# starts after this waits in refresh-src.sh, which runs before any builder code.
exec 9>"$LOCK"
flock 9
if [ "${1:-}" = --stopped ]; then close_dead_ship; exit 0; fi
systemctl stop mormo-builder.service 2>/dev/null || true
# Afterwards, pick up whatever was queued or interrupted meanwhile.
trap 'systemctl start --no-block mormo-builder.service' EXIT
close_dead_ship

for a in "$JOBS"/approved/*.json; do
  [ -e "$a" ] || exit 0
  id=$(jq -r .id "$a"); hash=$(jq -r .diff_hash "$a")
  # Noted before the approval moves, so there's no moment when a ship is under way and unrecorded.
  [[ "$id" =~ ^[0-9]+$ ]] && ship_step "$id" "checking the diff"
  mkdir -p "$JOBS/approvals-done" && mv "$a" "$JOBS/approvals-done/$(basename "$a")"
  if [[ "$id" =~ ^[0-9]+$ && "$hash" =~ ^[0-9a-f]{64}$ ]]; then
    # Shipped or rolled back is final; a failed attempt (main moved, a glitch) can be approved again.
    case "$(jq -r .status "$JOBS/shipped/$id.json" 2>/dev/null)" in shipped|rolled_back) ;; *) ship "$id" "$hash" ;; esac
  fi
  rm -f "$CURRENT"
done
