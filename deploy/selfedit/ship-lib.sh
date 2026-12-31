# Shared by shipper.sh and refresh-src.sh: both run as root and hold /run/mormo-selfedit.lock, so
# whatever these find half done belongs to a ship that's dead. Sourced, not run. The MORMO_* paths
# are for test/selfedit-scripts.test.ts; the units set none of them.
JOBS=${MORMO_JOBS:-/var/lib/mormo-jobs}
SRC=${MORMO_SRC:-/var/lib/mormo-src}
WORK=${MORMO_SHIPPER_WORK:-/var/lib/mormo-shipper}
APP=${MORMO_APP:-/opt/mormo}
LOCK=${MORMO_LOCK:-/run/mormo-selfedit.lock}
export GIT_SSH_COMMAND="ssh -i /etc/mormo-shipper/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mormo-shipper/known_hosts"

# The ship under way and its step, for Mormo to show; gone once the ship has an outcome.
CURRENT=$JOBS/shipped/current.json
# "<id> <commit>" deployed but not on GitHub. Builds and ships start from GitHub's main, so going
# on without this commit would undo it: both wait until it's pushed (settle_unpushed).
UNPUSHED=$WORK/unpushed

g() { git -c safe.directory='*' -C "$SRC" "$@"; }

ship_file() { # file, then jq args: a file only root writes and Mormo can read
  local f=$1; shift
  jq -n "$@" > "$f.new" && chmod 0640 "$f.new" && chgrp mormo-jobs "$f.new" && mv "$f.new" "$f"
}

status() { # id status detail [extra fields, as JSON]
  local extra=${4:-null}
  ship_file "$JOBS/shipped/$1.json" --arg id "$1" --arg st "$2" --arg d "$3" --argjson x "$extra" '{id:$id,status:$st,detail:$d,at:(now|floor)} + ($x // {})'
  # An outcome ends the ship, so a kill right after this has nothing left to close.
  if [ "$(jq -r .id "$CURRENT" 2>/dev/null)" = "$1" ]; then rm -f "$CURRENT"; fi
  echo "shipper: #$1 $2: $3"
}

ship_step() { # id step [commit]
  local started; started=$(jq -r --arg id "$1" 'select(.id==$id).started_at' "$CURRENT" 2>/dev/null)
  ship_file "$CURRENT" --arg id "$1" --arg step "$2" --arg c "${3:-}" --argjson s "${started:-null}" '{id:$id,step:$step,commit:$c,step_at:(now|floor),started_at:($s // (now|floor))}'
}

restart_mormo() {
  systemctl restart mormo
  # The research worker runs from the same release; without this it keeps running the old code.
  systemctl try-restart mormo-research 2>/dev/null || true
}

# A commit's version, or nothing. The builder wrote it, and it names a tag: only plain numbers will do.
version_of() { g show "$1:package.json" 2>/dev/null | jq -r '.version // ""' 2>/dev/null | grep -xE '[0-9]{1,5}(\.[0-9]{1,5}){2}'; }

# Push a deployed commit to GitHub's main, with its version's tag: both or neither. After three tries it's left in $UNPUSHED, with why in push_error.
push_main() { # id commit
  local out i tag; tag=v$(version_of "$2")
  [ "$tag" = v ] || g rev-parse -q --verify "refs/tags/$tag" >/dev/null || g -c user.name="Mormo shipper" -c user.email="shipper@mormo.invalid" tag -a "$tag" -m "Mormo ${tag#v}" "$2"
  # A tag of that name on another commit is someone else's: leave it.
  [ "$(g rev-parse -q --verify "refs/tags/$tag^{commit}")" = "$2" ] || tag=
  for i in 1 2 3; do
    if out=$(g push -q --atomic origin "$2:refs/heads/main" ${tag:+"refs/tags/$tag"} 2>&1); then rm -f "$UNPUSHED"; return 0; fi
    [ "$i" = 3 ] || sleep "${MORMO_PUSH_WAIT:-10}"
  done
  echo "$1 $2" > "$UNPUSHED"
  push_error=$(grep -E 'rejected|error|fatal|denied|timed out|resolve' <<<"$out" | head -1 | cut -c1-160)
  push_error=${push_error:-no reason given}
  return 1
}

not_pushed() { # id why
  status "$1" shipped "deployed and running, but not on GitHub: $2" '{"push":"failed"}'
}

# Before anything resets to GitHub's main: get an earlier ship's commit there first. Non-zero means
# it still isn't, and nothing may build or ship.
settle_unpushed() {
  [ -s "$UNPUSHED" ] || return 0
  local id commit why
  read -r id commit < "$UNPUSHED"
  g fetch -q origin || return 1
  if g merge-base --is-ancestor "$commit" origin/main; then
    rm -f "$UNPUSHED"
    status "$id" shipped "deployed, and now on GitHub (${commit:0:8})"
    return 0
  fi
  if g merge-base --is-ancestor origin/main "$commit"; then
    push_main "$id" "$commit" && { status "$id" shipped "deployed, and the retried push reached GitHub (${commit:0:8})"; return 0; }
    return 1
  fi
  # Someone pushed other work meanwhile: a person has to merge. Said once, not on every try.
  why="GitHub's main has other commits since; merge ${commit:0:8} from the server's checkout by hand"
  jq -e --arg w "$why" '.detail | endswith($w)' "$JOBS/shipped/$id.json" >/dev/null 2>&1 || not_pushed "$id" "$why"
  return 1
}

# A ship that died midway (killed, out of time, a reboot) left its step in $CURRENT. Put things
# right for where it was, and say so: otherwise nobody hears of it again.
close_dead_ship() {
  [ -s "$CURRENT" ] || return 0
  local id step commit
  id=$(jq -r .id "$CURRENT"); step=$(jq -r .step "$CURRENT"); commit=$(jq -r .commit "$CURRENT")
  [[ "$id" =~ ^[0-9]+$ ]] || { rm -f "$CURRENT"; return 0; }
  systemctl stop "mormo-verify-$id.service" 2>/dev/null || true
  case "$step" in
    deploying|"health check")
      # The release may be half copied, and nobody saw it healthy.
      if [ -f "$APP.prev/dist/main.js" ]; then rsync -a --delete "$APP.prev/" "$APP/"; restart_mormo; fi
      status "$id" rolled_back "the ship was cut off while $step, so the previous version is back" '{"again":true}' ;;
    pushing)
      echo "$id $commit" > "$UNPUSHED"
      not_pushed "$id" "the ship was cut off before the push" ;;
    *) status "$id" failed "the ship was cut off while $step; nothing was deployed" '{"again":true}' ;;
  esac
  rm -f "$CURRENT"
}
