#!/usr/bin/env bash
# Runs an app's start command, from its definition, as the app's own user (mormo-app@.service).
set -euo pipefail
[[ "$1" =~ ^[a-z][a-z0-9-]{1,15}$ ]]
exec bash -c "$(jq -re .start "/etc/mormo-apps/$1.json")"
