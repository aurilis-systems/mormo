#!/usr/bin/env bash
# Root: install the pipeline's scripts and units from this folder. Run by setup.sh, and by
# scripts/deploy.sh after each healthy deploy, so the server never runs older ones than its release.
# Files are replaced, not rewritten, so one that's running finishes as it was.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
to=/usr/local/lib/mormo-selfedit
install -d -m 0755 "$to"
install -m 0755 "$here/builder.sh" "$here/shipper.sh" "$here/refresh-src.sh" "$here/repair.sh" "$to/"
install -m 0644 "$here/ship-lib.sh" "$here/release.mjs" "$to/"
install -m 0644 "$here"/mormo-builder.service "$here"/mormo-builder.path "$here"/mormo-builder.timer "$here"/mormo-shipper.service "$here"/mormo-shipper.path "$here"/mormo-repair.service "$here"/mormo-repair.path /etc/systemd/system/
systemctl daemon-reload
