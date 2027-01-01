#!/usr/bin/env bash
# The shipper's own run of an app's checks and build, on a clean copy of the approved commit. Runs as the
# app's verify user in a sandbox with no network but the package registries (shipper.sh starts it).
# What it leaves in ./src is the release. usage: MORMO_PROJECT=<name> verify-app.sh <tar>
set -euo pipefail
. "$(dirname "$0")/project.sh"
open_gateway
rm -rf src && mkdir src && tar -xf "$1" -C src && cd src
"${INSTALL[@]}"
[ ${#TYPECHECK[@]} = 0 ] || "${TYPECHECK[@]}"
"${TESTS[@]}"
[ ${#BUILD[@]} = 0 ] || "${BUILD[@]}"
# What only the checks needed doesn't get deployed.
if [ "$SHIPS" = service ] && [ -f package-lock.json ]; then npm prune --omit=dev --ignore-scripts --no-audit --no-fund --silent; fi
