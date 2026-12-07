#!/usr/bin/env bash
# Host hardening for the machine Mormo runs on. Idempotent: safe to re-run after changes.
#   sudo bash deploy/host/harden.sh
# Every change here was checked against what runs on the owner's host (see docs/host.md).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
changed=()
put() { # put <path> <mode>: write stdin to path if different
  local tmp; tmp=$(mktemp)
  cat > "$tmp"
  if ! cmp -s "$tmp" "$1" 2>/dev/null; then install -m "$2" "$tmp" "$1"; changed+=("$1"); fi
  rm -f "$tmp"
}

# ── SSH: keys only, no root, no X11/agent forwarding. Port 22 is only reachable on
# tailscale0 (ufw). TCP forwarding stays: pasiphae-dash tunnels Prometheus over it.
put /etc/ssh/sshd_config.d/10-mormo-host.conf 0644 <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AllowUsers debian
X11Forwarding no
AllowAgentForwarding no
MaxAuthTries 3
LoginGraceTime 30
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
sshd -t
systemctl reload ssh

# ── Kernel: hide kernel pointers, stop same-user ptrace, no redirects or source routing.
# rp_filter is loose (2) because Tailscale needs asymmetric routing.
put /etc/sysctl.d/90-mormo-host.conf 0644 <<'EOF'
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
kernel.yama.ptrace_scope = 1
kernel.unprivileged_bpf_disabled = 1
net.core.bpf_jit_harden = 2
kernel.kexec_load_disabled = 1
fs.protected_fifos = 2
fs.protected_regular = 2
net.ipv4.conf.all.rp_filter = 2
net.ipv4.conf.default.rp_filter = 2
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.secure_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_source_route = 0
net.ipv4.conf.all.log_martians = 1
net.ipv4.tcp_rfc1337 = 1
EOF
sysctl -q --system

# ── Name resolution: LLMNR and mDNS answer on every interface (the public one too) and nothing needs them.
mkdir -p /etc/systemd/resolved.conf.d
put /etc/systemd/resolved.conf.d/10-mormo-host.conf 0644 <<'EOF'
[Resolve]
LLMNR=no
MulticastDNS=no
EOF
systemctl restart systemd-resolved

# ── Services that listened on every interface but are only used locally.
# node-exporter: Prometheus scrapes it on localhost.
if ! grep -q 'web.listen-address=127.0.0.1:9100' /etc/default/prometheus-node-exporter; then
  sed -i 's|^ARGS=.*|ARGS="--web.listen-address=127.0.0.1:9100"|' /etc/default/prometheus-node-exporter
  changed+=(node-exporter); systemctl restart prometheus-node-exporter
fi
# Grafana: only reached through Caddy (the monitoring hostname → localhost:3000).
if ! grep -qE '^http_addr = 127.0.0.1' /etc/grafana/grafana.ini; then
  sed -i 's|^;\?http_addr *=.*|http_addr = 127.0.0.1|' /etc/grafana/grafana.ini
  grep -qE '^http_addr = 127.0.0.1' /etc/grafana/grafana.ini || sed -i '/^\[server\]/a http_addr = 127.0.0.1' /etc/grafana/grafana.ini
  changed+=(grafana); systemctl restart grafana-server
fi

# ── Boot: eno2 is unused, so "wait for every interface" always failed; any one will do.
mkdir -p /etc/systemd/system/systemd-networkd-wait-online.service.d
put /etc/systemd/system/systemd-networkd-wait-online.service.d/any.conf 0644 <<'EOF2'
[Service]
ExecStart=
ExecStart=/usr/lib/systemd/systemd-networkd-wait-online --any --timeout=60
EOF2

# ── Boot: services that bind the tailnet address (Caddy's tailnet sites, Syncthing, Mormo's
# pages and dash) used to start before tailscaled had assigned it, and failed with "cannot
# assign requested address": Caddy came back on its restart timer, Syncthing on its own
# retries, Mormo's pages not at all (2026-11-13). tailnet-ip waits for the address (up to
# 90s, then lets them start anyway rather than blocking boot), and they start after it.
put /etc/systemd/system/tailnet-ip.service 0644 <<'EOF2'
[Unit]
Description=Wait for this host's tailnet address
After=tailscaled.service
Wants=tailscaled.service

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=120
ExecStart=/bin/sh -c 'for i in $(seq 1 90); do ip -4 -o addr show dev tailscale0 2>/dev/null | grep -q " inet 100\\." && exit 0; sleep 1; done; echo "no tailnet address after 90s; starting dependents anyway"'

[Install]
WantedBy=multi-user.target
EOF2
for unit in caddy syncthing-mormo; do
  mkdir -p "/etc/systemd/system/$unit.service.d"
  put "/etc/systemd/system/$unit.service.d/20-tailnet-ip.conf" 0644 <<'EOF2'
[Unit]
After=tailnet-ip.service
Wants=tailnet-ip.service
EOF2
done
systemctl daemon-reload
systemctl enable -q tailnet-ip.service

# ── Tailscale isn't in unattended-upgrades' origins (it's Tailscale's own repo), so it never
# updated itself. Its built-in auto-update installs new stable releases through apt.
tailscale set --auto-update=true

# ── pasiphae-watch ran as debian, which has passwordless sudo: a bug in it was a root bug.
# It only reads local services (RPC, Prometheus, systemctl, tailscale status) and posts to
# ntfy, so it gets its own unprivileged user and a sandbox. Config and state move with it.
if ! id pasiphae-watch >/dev/null 2>&1; then
  useradd --system --home-dir /var/lib/pasiphae-watch --create-home --shell /usr/sbin/nologin pasiphae-watch
  changed+=(pasiphae-watch-user)
fi
W=/var/lib/pasiphae-watch
install -d -o pasiphae-watch -g pasiphae-watch -m 0700 "$W" "$W/.config" "$W/.config/pasiphae-watch" "$W/.local" "$W/.local/state" "$W/.local/state/pasiphae-watch"
for f in .config/pasiphae-watch/config.json .local/state/pasiphae-watch/state.json; do
  if [ -f "/home/debian/$f" ] && [ ! -f "$W/$f" ]; then
    install -o pasiphae-watch -g pasiphae-watch -m 0600 "/home/debian/$f" "$W/$f"; changed+=("$W/$f")
  fi
done
mkdir -p /etc/systemd/system/pasiphae-watch.service.d
put /etc/systemd/system/pasiphae-watch.service.d/50-own-user.conf 0644 <<'EOF2'
[Service]
User=pasiphae-watch
Group=pasiphae-watch
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/pasiphae-watch
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
LockPersonality=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
EOF2
# The runtime dir (problems.json, read by Mormo) was created by debian; let systemd recreate it.
[ "$(stat -c %U /run/pasiphae-watch 2>/dev/null)" = debian ] && rm -rf /run/pasiphae-watch

# ── healthcheck ran as nobody, which other daemons share; a throwaway user per run instead.
mkdir -p /etc/systemd/system/healthcheck.service.d
put /etc/systemd/system/healthcheck.service.d/40-dynamic-user.conf 0644 <<'EOF2'
[Service]
User=
DynamicUser=yes
EOF2

# ── erigon and rpcgate had StartLimitIntervalSec=0 under [Service], where systemd ignores it.
# It belongs under [Unit]: keep restarting however often they fail.
for unit in erigon rpcgate; do
  mkdir -p "/etc/systemd/system/$unit.service.d"
  put "/etc/systemd/system/$unit.service.d/30-no-start-limit.conf" 0644 <<'EOF2'
[Unit]
StartLimitIntervalSec=0
EOF2
done

# ── Lighthouse's QUIC peer port: it listens on 9001/udp, which ufw dropped, so it peered over TCP only.
if ! ufw status | grep -qE '^9001/udp +ALLOW IN +Anywhere'; then
  ufw allow 9001/udp comment 'lighthouse quic' >/dev/null; changed+=(ufw-9001-udp)
fi
systemctl daemon-reload

# ── Binaries root runs as other users must be root-owned, or that user can replace them
# (erigon's binary was owned by the lighthouse user, rpcgate's by debian).
for b in /usr/local/bin/erigon /usr/local/bin/lighthouse /usr/local/bin/rpcgate /usr/local/bin/caddy /usr/local/bin/healthcheck; do
  [ -e "$b" ] && chown root:root "$b" && chmod 0755 "$b"
done
chown -R root:root /opt/rpcgate /opt/healthcheck 2>/dev/null || true
chmod 0755 /opt/mormo /opt/rpcgate /opt/healthcheck 2>/dev/null || true

# ── systemd sandboxing for the long-running services that had none. Each set was checked
# against what the service touches: erigon/lighthouse write only /data, Caddy only its state
# dir, the others nothing. Caddy gets its port capability from the unit, so a binary upgrade
# (which drops file capabilities) can't break it.
sandbox='NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK'
for unit in erigon lighthouse healthcheck prometheus-node-exporter rpcgate caddy; do
  systemctl cat "$unit" >/dev/null 2>&1 || continue
  case "$unit" in
    # Caddy binds 80/443 (from the unit, so a binary upgrade can't drop the capability)
    # and keeps its certificates in /home/caddy: every other home is hidden.
    caddy) extra=$'ProtectSystem=full\nProtectHome=tmpfs\nBindPaths=/home/caddy\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\nAmbientCapabilities=CAP_NET_BIND_SERVICE' ;;
    # rpcgate already had ProtectSystem=strict; don't loosen it.
    rpcgate) extra=$'ProtectSystem=strict\nProtectHome=yes\nCapabilityBoundingSet=' ;;
    *) extra=$'ProtectSystem=full\nProtectHome=yes\nCapabilityBoundingSet=' ;;
  esac
  mkdir -p "/etc/systemd/system/$unit.service.d"
  put "/etc/systemd/system/$unit.service.d/50-sandbox.conf" 0644 < <(printf '[Service]\n%s\n%s\n' "$sandbox" "$extra")
done
systemctl daemon-reload

echo "harden: ${#changed[@]} changes"; printf '  %s\n' "${changed[@]}"
echo "Restart sandboxed services to apply (the script doesn't, so you choose when):"
echo "  systemctl restart healthcheck prometheus-node-exporter rpcgate caddy lighthouse erigon"
