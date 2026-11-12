#!/usr/bin/env bash
# Root, before each build: fast-forward the source checkout to GitHub's main.
set -euo pipefail
# This runs inside the builder's unit, which sets UMask=0027; the checkout must stay readable.
umask 022
export GIT_SSH_COMMAND="ssh -i /etc/mormo-shipper/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mormo-shipper/known_hosts"
cd /var/lib/mormo-src
git -c safe.directory='*' fetch -q origin
git -c safe.directory='*' checkout -q -f main
git -c safe.directory='*' reset -q --hard origin/main
chmod -R a+rX /var/lib/mormo-src
