#!/usr/bin/env bash
# The self-edit shipper. Runs as root under mormo-shipper.service, only when Mormo has
# written an approval (after the owner's code-checked "yes") to /var/lib/mormo-jobs/approved.
# It trusts nothing the builder reported: it re-derives the diff from the builder's branch,
# checks it's byte-for-byte the one the owner approved (sha256), re-checks forbidden paths,
# re-runs typecheck, tests and the build as the unprivileged builder user, then deploys with
# automatic rollback, and pushes to GitHub (with a key that can only write this repo) only
# once the new Mormo is healthy.
set -uo pipefail
JOBS=/var/lib/mormo-jobs
SRC=/var/lib/mormo-src
BUILDER_REPO=/var/lib/mormo-builder/repo
VERIFY=/var/lib/mormo-builder/verify
export PATH=/opt/node/bin:/usr/bin:/bin
export GIT_SSH_COMMAND="ssh -i /etc/mormo-shipper/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mormo-shipper/known_hosts"
FORBIDDEN='^(deploy/|scripts/|\.github/|src/selfedit\.ts$|src/tools/selfedit\.ts$)'
git() { command git -c safe.directory='*' "$@"; }

status() { # id status detail
  mkdir -p "$JOBS/shipped"
  jq -n --arg id "$1" --arg st "$2" --arg d "$3" '{id:$id,status:$st,detail:$d,at:(now|floor)}' > "$JOBS/shipped/$1.json.new"
  chmod 0640 "$JOBS/shipped/$1.json.new" && chgrp mormo-jobs "$JOBS/shipped/$1.json.new" && mv "$JOBS/shipped/$1.json.new" "$JOBS/shipped/$1.json"
  echo "shipper: #$1 $2: $3"
}

healthy() { systemctl is-active -q mormo && curl -sf -m 5 http://100.64.0.10:8787/healthz >/dev/null; }
wait_healthy() { local s; s=$(date +%s); until healthy; do [ $(( $(date +%s) - s )) -ge 120 ] && return 1; sleep 3; done; sleep 30; healthy; }

ship() {
  local id=$1 hash=$2 res=$JOBS/results/$1/result.json
  [ -f "$res" ] || { status "$id" failed "no build result"; return; }
  [ "$(jq -r .status "$res")" = ready ] || { status "$id" failed "build isn't ready ($(jq -r .status "$res"))"; return; }
  local base commit
  base=$(jq -r .base "$res"); commit=$(jq -r .commit "$res")
  [[ "$base" =~ ^[0-9a-f]{40}$ && "$commit" =~ ^[0-9a-f]{40}$ ]] || { status "$id" failed "bad commit ids"; return; }

  cd "$SRC" || return
  git fetch -q origin || { status "$id" failed "couldn't fetch from GitHub"; return; }
  git checkout -q -f main && git reset -q --hard origin/main
  [ "$(git rev-parse HEAD)" = "$base" ] || { status "$id" failed "main changed since this was built; ask Mormo to rebuild it"; return; }
  git fetch -q "$BUILDER_REPO" "job-$id:refs/jobs/$id" || { status "$id" failed "couldn't read the builder's branch"; return; }
  [ "$(git rev-parse "refs/jobs/$id")" = "$commit" ] || { status "$id" failed "the builder's branch moved after the build"; return; }
  [ "$(git rev-parse "refs/jobs/$id^")" = "$base" ] || { status "$id" failed "the change isn't a single commit on main"; return; }
  # The exact diff the owner approved, re-derived here.
  [ "$(git diff "$base" "$commit" | sha256sum | cut -d' ' -f1)" = "$hash" ] || { status "$id" failed "the diff doesn't match the one you approved"; return; }
  local bad; bad=$(git diff --name-only "$base" "$commit" | grep -E "$FORBIDDEN" || true)
  [ -z "$bad" ] || { status "$id" refused "touches protected files: $(echo $bad)"; return; }

  # Re-check and build as the unprivileged builder, from a clean checkout of the approved commit.
  rm -rf "$VERIFY"
  if ! runuser -u mormo-builder -- bash -c "set -e; export PATH=/opt/node/bin:/usr/bin:/bin CI=1; git -c safe.directory='*' clone -q '$SRC' '$VERIFY'; cd '$VERIFY'; git fetch -q '$BUILDER_REPO' 'job-$id'; git checkout -q '$commit'; npm ci --no-audit --no-fund --silent; npm run --silent typecheck; npm test --silent >/dev/null; rm -rf dist; npm run --silent build" >"$JOBS/results/$id/ship-verify.log" 2>&1; then
    status "$id" failed "checks failed when re-run before shipping (ship-verify.log)"; return
  fi

  # Deploy, keeping the current release to roll back to.
  rsync -a --delete /opt/mormo/ /opt/mormo.prev/
  rsync -a --delete --exclude node_modules "$VERIFY/dist" "$VERIFY/package.json" "$VERIFY/package-lock.json" "$VERIFY/design" "$VERIFY/config.example.toml" /opt/mormo/
  (cd /opt/mormo && npm ci --omit=dev --no-audit --no-fund --silent) && chown -R root:root /opt/mormo && chmod -R go-w /opt/mormo
  systemctl restart mormo
  if ! wait_healthy; then
    rsync -a --delete /opt/mormo.prev/ /opt/mormo/
    systemctl restart mormo
    status "$id" rolled_back "Mormo wasn't healthy on the new code, so the previous version is back"
    return
  fi
  git merge -q --ff-only "refs/jobs/$id" && git push -q origin main \
    && status "$id" shipped "deployed and pushed ($(git rev-parse --short HEAD))" \
    || status "$id" shipped "deployed, but the push to GitHub failed; push it from the Mac"
}

for a in "$JOBS"/approved/*.json; do
  [ -e "$a" ] || exit 0
  id=$(jq -r .id "$a"); hash=$(jq -r .diff_hash "$a")
  mkdir -p "$JOBS/approvals-done" && mv "$a" "$JOBS/approvals-done/$(basename "$a")"
  [[ "$id" =~ ^[0-9]+$ && "$hash" =~ ^[0-9a-f]{64}$ ]] || continue
  [ -f "$JOBS/shipped/$id.json" ] && continue
  ship "$id" "$hash"
done
