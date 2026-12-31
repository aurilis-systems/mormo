#!/usr/bin/env bash
# Automatic updates for the host. Idempotent: safe to re-run.
#   sudo bash deploy/host/updates.sh
#
# - apt (unattended-upgrades): Debian security + point releases, Tailscale, Grafana and the
#   Google Cloud SDK, daily. needrestart restarts services whose libraries changed.
#   When a kernel or libc update needs a reboot, it reboots at 09:30 UTC (04:30 New York).
# - Everything apt doesn't manage (Node for Mormo, signal-cli, Caddy, Erigon, Lighthouse):
#   mormo-host-update, daily, with signature or checksum checks and rollback (see that script).
# - The data behind Mormo's own search: mormo-data, daily, as its own user (docs/own-search.md).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)

DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades needrestart gpg gpgv jq xz-utils >/dev/null

cat > /etc/apt/apt.conf.d/52mormo-host-unattended <<'EOF'
// Managed by mormo deploy/host/updates.sh
Unattended-Upgrade::Origins-Pattern {
        "origin=Debian,codename=${distro_codename},label=Debian";
        "origin=Debian,codename=${distro_codename}-updates";
        "origin=Debian,codename=${distro_codename},label=Debian-Security";
        "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
        "site=pkgs.tailscale.com";
        "site=packages.grafana.com";
        "site=packages.cloud.google.com";
};
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-New-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "09:30";
Unattended-Upgrade::SyslogEnable "true";
EOF
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF

# Restart affected services automatically instead of asking.
mkdir -p /etc/needrestart/conf.d
cat > /etc/needrestart/conf.d/50-mormo-host.conf <<'EOF'
$nrconf{restart} = 'a';
$nrconf{kernelhints} = 0;
EOF

# The updater for everything else, its pinned release keys, and its timer.
install -d -m 0755 /etc/mormo-host-update /var/lib/mormo-host-update
for k in "$here"/keys/*.asc; do
  gpg --batch --quiet --dearmor < "$k" > "/etc/mormo-host-update/$(basename "$k" .asc).gpg"
done
chmod 0644 /etc/mormo-host-update/*.gpg
install -m 0755 "$here/mormo-host-update" /usr/local/sbin/mormo-host-update
install -m 0644 "$here/mormo-host-update.service" "$here/mormo-host-update.timer" /etc/systemd/system/

# Mormo's own search data. The worker's user can write its folder and nothing else.
id mormo-data >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin mormo-data
install -d -o mormo-data -g mormo-data -m 0755 /srv/mormo-data
install -d -o mormo-data -g mormo-data -m 0700 /srv/mormo-data/tmp
command -v bzip2 >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bzip2 >/dev/null
install -m 0644 "$here/mormo-data.service" "$here/mormo-data.timer" /etc/systemd/system/

systemctl daemon-reload
systemctl enable --now mormo-host-update.timer mormo-data.timer >/dev/null

unattended-upgrade --dry-run 2>&1 | grep -E "Allowed origins|Packages that will be upgraded" || true
echo "updates: configured. Timer: $(systemctl list-timers mormo-host-update.timer --no-legend | awk '{print $1, $2, $3}')"
