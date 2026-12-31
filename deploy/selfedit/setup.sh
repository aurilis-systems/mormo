#!/usr/bin/env bash
# One-time (idempotent) setup of the self-edit pipeline on the host. Run as root:
#   sudo bash /opt/mormo/deploy/selfedit/setup.sh
#
#   mormo ──request (owner-approved)──▶ /var/lib/mormo-jobs/queue ──▶ mormo-builder (Claude Code, sandboxed)
#         ◀──────── result + diff ──────── /var/lib/mormo-jobs/results
#   mormo ──approval (owner's code, diff hash)──▶ /var/lib/mormo-jobs/approved ──▶ mormo-shipper (root)
#         ◀──────── shipped / rolled back ──────── /var/lib/mormo-jobs/shipped
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
REPO_SSH=git@github.com:aurilis-systems/mormo.git
# GitHub's published SSH host key (docs.github.com, "GitHub's SSH key fingerprints").
GITHUB_ED25519_FP="SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"

getent group mormo-jobs >/dev/null || groupadd --system mormo-jobs
usermod -aG mormo-jobs mormo
id mormo-builder >/dev/null 2>&1 || useradd --system --home-dir /var/lib/mormo-builder --create-home --shell /usr/sbin/nologin mormo-builder
chmod 0750 /var/lib/mormo-builder
# The shipper's verify build runs as its own user: not the builder, no groups.
id mormo-verify >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/mormo-verify --create-home --shell /usr/sbin/nologin mormo-verify
[ -L /var/lib/mormo-verify ] && rm -f /var/lib/mormo-verify   # left by an earlier DynamicUser StateDirectory
install -d -m 0700 -o mormo-verify -g mormo-verify /var/lib/mormo-verify

# Job directories: each side can write only where it must.
install -d -m 0750 -o root -g mormo-jobs /var/lib/mormo-jobs
install -d -m 2750 -o mormo -g mormo-jobs /var/lib/mormo-jobs/queue        # mormo writes, builder reads (can't add jobs)
install -d -m 0700 -o mormo -g mormo /var/lib/mormo-jobs/approved          # mormo writes, root reads
install -d -m 2750 -o mormo-builder -g mormo-jobs /var/lib/mormo-jobs/results  # builder writes, mormo reads
install -d -m 0750 -o root -g mormo-jobs /var/lib/mormo-jobs/shipped       # root writes, mormo reads
install -d -m 0700 -o root -g root /var/lib/mormo-jobs/approvals-done
install -d -m 0700 -o mormo -g mormo /var/lib/mormo-jobs/repair            # mormo asks, root reads
install -d -m 0750 -o root -g mormo-jobs /var/lib/mormo-jobs/repaired      # root answers, mormo reads

# The shipper's GitHub deploy key (write access to this one repo only) and GitHub's pinned host key.
install -d -m 0700 /etc/mormo-shipper
[ -f /etc/mormo-shipper/deploy_key ] || ssh-keygen -q -t ed25519 -N "" -C "mormo-shipper@$(hostname -s)" -f /etc/mormo-shipper/deploy_key
ssh-keyscan -t ed25519 github.com 2>/dev/null > /etc/mormo-shipper/known_hosts.new
fp=$(ssh-keygen -lf /etc/mormo-shipper/known_hosts.new | awk '{print $2}')
[ "$fp" = "$GITHUB_ED25519_FP" ] || { echo "github.com host key $fp doesn't match GitHub's published one; stopping"; exit 1; }
mv /etc/mormo-shipper/known_hosts.new /etc/mormo-shipper/known_hosts
export GIT_SSH_COMMAND="ssh -i /etc/mormo-shipper/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/mormo-shipper/known_hosts"

# The canonical checkout (root-owned, readable): the shipper merges and pushes from here.
if [ ! -d /var/lib/mormo-src/.git ]; then
  if ! git ls-remote -q "$REPO_SSH" HEAD >/dev/null 2>&1; then
    echo; echo "Add this deploy key to the GitHub repo (Settings → Deploy keys, allow write), then re-run:"
    cat /etc/mormo-shipper/deploy_key.pub; exit 2
  fi
  git clone -q "$REPO_SSH" /var/lib/mormo-src
fi
chmod 0755 /var/lib/mormo-src

# The builder: Claude Code in its own npm prefix, its own checkout, and an API key only it reads.
install -d -m 0750 -o root -g mormo-builder /etc/mormo-builder
{ grep '^ANTHROPIC_API_KEY=' /etc/mormo/env; echo "DISABLE_AUTOUPDATER=1"; echo "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"; } > /etc/mormo-builder/env
chown root:mormo-builder /etc/mormo-builder/env && chmod 0640 /etc/mormo-builder/env
# Claude Code, root-owned so the builder can't replace the binary it runs.
PATH=/opt/node/bin:$PATH npm install -g --silent --prefix /usr/local/lib/mormo-claude @anthropic-ai/claude-code@latest >/dev/null
chown -R root:root /usr/local/lib/mormo-claude && chmod -R go-w /usr/local/lib/mormo-claude
rm -rf /var/lib/mormo-builder/.npm-global /var/lib/mormo-builder/.npmrc
runuser -u mormo-builder -- bash -c '
  set -e
  export HOME=/var/lib/mormo-builder PATH=/opt/node/bin:/usr/bin:/bin
  # Before cloning: the source checkout is root-owned, and git won't read another user's repo otherwise.
  git config --global safe.directory "*"
  [ -d "$HOME/repo/.git" ] || git clone -q /var/lib/mormo-src "$HOME/repo"
  /usr/local/lib/mormo-claude/bin/claude --version
'

install -d -m 0755 /usr/local/lib/mormo-selfedit
install -m 0755 "$here/builder.sh" "$here/shipper.sh" "$here/refresh-src.sh" "$here/repair.sh" /usr/local/lib/mormo-selfedit/
install -m 0644 "$here/ship-lib.sh" /usr/local/lib/mormo-selfedit/
install -m 0644 "$here"/mormo-builder.service "$here"/mormo-builder.path "$here"/mormo-builder.timer "$here"/mormo-shipper.service "$here"/mormo-shipper.path "$here"/mormo-repair.service "$here"/mormo-repair.path /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mormo-builder.path mormo-builder.timer mormo-shipper.path mormo-repair.path >/dev/null
echo "self-edit pipeline ready"
