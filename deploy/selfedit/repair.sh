#!/usr/bin/env bash
# Repairs Mormo may ask for. Runs as root under mormo-repair.service when Mormo writes a request to
# /var/lib/mormo-jobs/repair, which its code does only for pipeline_repair, after the owner's
# approval, or for pipeline_log, which only reads.
#
# A request names a repair from the list below, and at most a build number. Nothing in it becomes
# part of a command except that number, checked to be digits and to be the build that's running.
# So the worst a broken Mormo can do here is restart or stop its own builds and trials. Not on the
# list, on purpose: stopping a ship, rolling back, restarting Mormo or the host, editing files.
set -uo pipefail
# For test/selfedit-scripts.test.ts; the unit sets neither.
JOBS=${MORMO_JOBS:-/var/lib/mormo-jobs}
export PATH=${MORMO_SHIPPER_PATH:-/usr/sbin:/usr/bin:/sbin:/bin}
umask 027
BUILDER=mormo-builder.service SHIPPER=mormo-shipper.service RESEARCH=mormo-research.service
# A request found late (the host was down) isn't what the owner wants any more.
MAX_AGE=600

answer() { # request-id done|refused|failed detail
  local f=$JOBS/repaired/$1.json
  jq -n --arg id "$1" --arg st "$2" --arg d "$3" '{id:$id,status:$st,detail:$d,at:(now|floor)}' > "$f.new" && chmod 0640 "$f.new" && chgrp mormo-jobs "$f.new" && mv "$f.new" "$f"
  echo "repair: $1 $2: $3"
}

running() { case "$(systemctl show -p ActiveState --value "$1")" in active|activating|reloading|deactivating) return 0 ;; esac; return 1; }

# The build under way, or nothing. result.json is the builder's: data only, never through a symlink.
building() {
  local r id
  for r in "$JOBS"/results/*/result.json; do
    [ -f "$r" ] && [ ! -L "$r" ] || continue
    [ "$(jq -r '.status // empty' "$r" 2>/dev/null)" = building ] || continue
    id=$(basename "$(dirname "$r")")
    [[ "$id" =~ ^[0-9]+$ ]] && { echo "$id"; return; }
  done
}

try() { # request-id what-it-did command…
  local id=$1 what=$2 out; shift 2
  if out=$("$@" 2>&1); then answer "$id" "done" "$what"; else answer "$id" failed "$(head -1 <<<"$out" | cut -c1-200)"; fi
}

handle() { # request-id file
  local id=$1 f=$2 action build at now
  action=$(jq -r '.action // empty' "$f" 2>/dev/null); build=$(jq -r '.build // empty' "$f" 2>/dev/null); at=$(jq -r '.at // 0 | floor' "$f" 2>/dev/null)
  now=$(date +%s)
  [[ "$at" =~ ^[0-9]+$ ]] && [ $((now - at)) -le $MAX_AGE ] || { answer "$id" refused "the request is more than 10 minutes old, so nothing was done"; return; }
  case "$action" in
    run_queue)
      try "$id" "the builder is starting: it retries a failed push, then builds what's queued" systemctl start --no-block $BUILDER ;;
    restart_build|give_up_build)
      # The approval named a build. If that one has finished meanwhile, don't stop another.
      [[ "$build" =~ ^[0-9]+$ ]] && [ "$(building)" = "$build" ] || { answer "$id" refused "build #${build//[^0-9]/} isn't the one running now, so nothing was stopped"; return; }
      running $BUILDER || { answer "$id" refused "the builder isn't running, so build #$build is already dead; run the queue and it's marked failed"; return; }
      # Without its queue file, the builder closes a stopped build as failed instead of requeueing it.
      [ "$action" = give_up_build ] && rm -f "$JOBS/queue/$build.json"
      systemctl stop $BUILDER || { answer "$id" failed "the builder didn't stop"; return; }
      if [ "$action" = restart_build ]; then try "$id" "build #$build was stopped and is starting over" systemctl start --no-block $BUILDER
      else try "$id" "build #$build was stopped and marked failed; its logs are kept" systemctl start --no-block $BUILDER; fi ;;
    restart_research)
      try "$id" "the research worker restarted; a trial that was running starts over" systemctl restart $RESEARCH ;;
    start_ship)
      compgen -G "$JOBS/approved/*.json" >/dev/null || { answer "$id" refused "no approved ship is waiting"; return; }
      running $SHIPPER && { answer "$id" refused "the shipper is already running"; return; }
      systemctl reset-failed $SHIPPER 2>/dev/null
      try "$id" "the shipper is starting on the ship you approved" systemctl start --no-block $SHIPPER ;;
    log_builder|log_shipper|log_research)
      local unit; case "$action" in log_builder) unit=$BUILDER ;; log_shipper) unit=$SHIPPER ;; *) unit=$RESEARCH ;; esac
      local log=$JOBS/repaired/$id.log
      journalctl -u $unit -n 100 -o short-iso --no-pager 2>&1 | tail -c 40000 > "$log"; chmod 0640 "$log"; chgrp mormo-jobs "$log"
      answer "$id" "done" "the last 100 lines of $unit" ;;
    *) answer "$id" refused "not a repair on the list" ;;
  esac
}

find "$JOBS/repaired" -maxdepth 1 -type f -mtime +7 -delete 2>/dev/null
for f in "$JOBS"/repair/*.json; do
  [ -e "$f" ] || [ -L "$f" ] || exit 0
  id=$(basename "$f" .json)
  # Taken before it's read, so one that breaks this script can't start it over and over.
  taken=$(mktemp) || exit 1
  if [ -f "$f" ] && [ ! -L "$f" ]; then head -c 2000 "$f" > "$taken"; fi
  rm -rf "$f"
  if [[ "$id" =~ ^[a-z0-9]{12}$ ]]; then handle "$id" "$taken"; fi
  rm -f "$taken"
done
