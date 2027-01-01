#!/usr/bin/env bash
# Root: install the pipeline's scripts and units from this folder. Run by setup.sh, and by
# scripts/deploy.sh after each healthy deploy, so the server never runs older ones than its release.
# Files are replaced, not rewritten, so one that's running finishes as it was.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
to=/usr/local/lib/mormo-selfedit
install -d -m 0755 "$to"
# Where definitions of other projects go (docs/apps.md). Mormo's own unit names the second, so it has to exist.
install -d -m 0755 /etc/mormo-apps /var/lib/mormo-apps
cmp -s "$here/egress.mjs" "$to/egress.mjs" || gateway=changed
# What the others read goes first.
install -m 0644 "$here/ship-lib.sh" "$here/project.sh" "$here/release.mjs" "$here/egress.mjs" "$to/"
install -m 0755 "$here/builder.sh" "$here/shipper.sh" "$here/refresh-src.sh" "$here/repair.sh" "$here/verify-app.sh" "$here/app-start.sh" "$here/add-app.sh" "$to/"
install -m 0644 "$here"/mormo-*.service "$here"/mormo-*.path "$here"/mormo-*.timer "$here"/mormo-*.socket /etc/systemd/system/
systemctl daemon-reload
# Apps' builds go through it; where there are no apps it isn't running, and this does nothing.
[ -z "${gateway:-}" ] || systemctl try-restart mormo-egress.service
