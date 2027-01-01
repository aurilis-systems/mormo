#!/usr/bin/env bash
# Root, before each build: fast-forward the project's source checkout to GitHub's main (project.sh).
set -euo pipefail
# This runs inside the builder's unit, which sets UMask=0027; the checkout must stay readable.
umask 022
. "$(dirname "$0")/ship-lib.sh"
# The shipper holds this lock for its whole run and works in the same checkout: wait for it.
exec 9>"$LOCK"
flock 9
close_dead_ship
settle_unpushed || { echo "a deployed change isn't on GitHub yet; no build starts without it"; exit 1; }
g fetch -q origin
g checkout -q -f "$BRANCH"
g reset -q --hard "origin/$BRANCH"
chmod -R a+rX "$SRC"
