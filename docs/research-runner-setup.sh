#!/bin/bash
# Research runner host setup (docs/research-runner.md). Root-level, so the self-edit pipeline
# never runs it: the owner reads it, then runs it on the host.
#
#   sudo bash docs/research-runner-setup.sh apply     # user, spool, nftables table, units (not started)
#   sudo bash docs/research-runner-setup.sh verify    # checks; safe to rerun any time
#   sudo bash docs/research-runner-setup.sh rollback  # undoes apply
#
# apply doesn't start anything and doesn't touch Mormo's own unit; the doc's sudo vim / systemctl
# edit steps do that, so each change to a running service is one you made by hand.
#
# It lives in docs/ only because builds may not write scripts/; move it there if you like.

set -euo pipefail

USER_NAME=mormo-research
SPOOL_GROUP=mormo-research-spool
SPOOL=/srv/mormo-research
NFT_FILE=/etc/mormo-research.nft
NFT_UNIT=/etc/systemd/system/mormo-research-nft.service
UNIT=/etc/systemd/system/mormo-research.service
NODE=${NODE:-/opt/node/bin/node}
MORMO_DIST=${MORMO_DIST:-/opt/mormo/dist}

die() { echo "error: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"

# The resolver the worker may ask, from resolv.conf. It's often 127.0.0.53 or a private
# address, both of which the table otherwise refuses.
resolver() { awk '/^nameserver/ { print $2; exit }' /etc/resolv.conf; }

apply() {
  [ -x "$NODE" ] || die "node not found at $NODE (set NODE=/path/to/node)"
  apt-get install -y bubblewrap nftables python3 tar

  # Debian keeps unprivileged user namespaces on by default; bubblewrap needs them.
  if [ -e /proc/sys/kernel/unprivileged_userns_clone ] && [ "$(cat /proc/sys/kernel/unprivileged_userns_clone)" != 1 ]; then
    die "kernel.unprivileged_userns_clone is 0; bubblewrap needs it (see the doc before changing it)"
  fi

  getent group "$SPOOL_GROUP" >/dev/null || groupadd --system "$SPOOL_GROUP"
  id "$USER_NAME" >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin "$USER_NAME"
  usermod -aG "$SPOOL_GROUP" "$USER_NAME"
  usermod -aG "$SPOOL_GROUP" mormo

  # Root owns the root, so neither side can swap the other's directory.
  install -d -o root        -g root           -m 0755 "$SPOOL"
  install -d -o mormo       -g "$SPOOL_GROUP" -m 2750 "$SPOOL/jobs"     # Mormo writes, worker reads
  install -d -o "$USER_NAME" -g "$SPOOL_GROUP" -m 2750 "$SPOOL/results" # worker writes, Mormo reads
  install -d -o "$USER_NAME" -g "$SPOOL_GROUP" -m 2750 "$SPOOL/state"   # worker writes, Mormo reads
  install -d -o "$USER_NAME" -g "$USER_NAME"   -m 0700 "$SPOOL/work"    # worker only

  # Debian makes /home 0755, so any user (the worker too) can list who has a home. 0711 still
  # lets everyone reach their own home but lists nothing; it only tightens, so it's applied.
  if [ "$(stat -c %a /home 2>/dev/null)" = 755 ]; then chmod 711 /home && echo "chmod 711 /home (was 755)"; fi

  local dns
  dns=$(resolver)
  [ -n "$dns" ] || die "no nameserver in /etc/resolv.conf"
  local dnsrule
  case "$dns" in
    *:*) dnsrule="ip6 daddr $dns meta l4proto { udp, tcp } th dport 53 accept" ;;
    *) dnsrule="ip daddr $dns meta l4proto { udp, tcp } th dport 53 accept" ;;
  esac

  # Its own table, loaded by its own unit: nothing in /etc/nftables.conf changes, and rollback
  # is deleting the table. Only the worker's user is filtered; everyone else is accepted here
  # and goes on to whatever other rules the host has.
  cat >"$NFT_FILE" <<EOF
# Egress filter for the research worker (docs/research-runner.md). Second line of defence:
# the worker's proxy refuses the same addresses first.
table inet mormo_research {
  set denied4 {
    type ipv4_addr; flags interval
    elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16,
                 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15,
                 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 }
  }
  set denied6 {
    type ipv6_addr; flags interval
    elements = { ::/127, ::ffff:0:0/96, 64:ff9b::/96, 100::/64, 2001:db8::/32, 2002::/16,
                 fc00::/7, fe80::/10, fec0::/10, ff00::/8 }
  }
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid != "$USER_NAME" accept
    $dnsrule
    fib daddr type local counter reject comment "the host's own addresses"
    ip daddr @denied4 counter reject
    ip6 daddr @denied6 counter reject
    tcp dport { 80, 443 } accept
    counter reject
  }
}
EOF
  chmod 0644 "$NFT_FILE"
  nft -c -f "$NFT_FILE"

  cat >"$NFT_UNIT" <<EOF
[Unit]
Description=Egress filter for the Mormo research worker
Before=mormo-research.service
After=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f $NFT_FILE
ExecStop=/usr/sbin/nft delete table inet mormo_research

[Install]
WantedBy=multi-user.target
EOF

  # No ProtectKernelTunables, ProtectProc, PrivateDevices or RestrictNamespaces: each of those
  # either overmounts /proc (then bubblewrap can't mount a fresh one) or blocks the namespaces
  # bubblewrap makes. The sandbox inside is tighter than any of them.
  cat >"$UNIT" <<EOF
[Unit]
Description=Mormo research trial worker (bubblewrap sandbox, filtered egress)
Requires=mormo-research-nft.service
After=mormo-research-nft.service network-online.target
Wants=network-online.target

[Service]
User=$USER_NAME
Group=$USER_NAME
SupplementaryGroups=$SPOOL_GROUP
Environment=MORMO_RESEARCH_SPOOL=$SPOOL
# This host's public address(es), comma-separated, if they aren't on an interface (behind NAT).
Environment=MORMO_RESEARCH_HOST_IPS=
ExecStart=$NODE $MORMO_DIST/research-worker.js
Restart=on-failure
RestartSec=30
Delegate=yes
MemoryMax=6G
MemorySwapMax=0
TasksMax=1024
UMask=0027
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$SPOOL/results $SPOOL/state $SPOOL/work
InaccessiblePaths=-/var/lib/mormo -/etc/mormo -/run/mormo -/var/lib/mormo-builder -/root
LockPersonality=yes
RestrictRealtime=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  echo
  echo "Applied. Not started. Next (docs/research-runner.md, steps 3-5):"
  echo "  sudo vim $UNIT                 # set MORMO_RESEARCH_HOST_IPS if behind NAT; check paths"
  echo "  sudo systemctl edit mormo       # ReadWritePaths=$SPOOL/jobs, then restart mormo"
  echo "  sudo systemctl enable --now mormo-research-nft mormo-research"
  echo "  sudo bash $0 verify"
}

ok() { echo "  ok    $*"; }
bad() { echo "  FAIL  $*"; FAILED=1; }

verify() {
  FAILED=0
  echo "User and spool"
  id "$USER_NAME" >/dev/null 2>&1 && ok "user $USER_NAME" || bad "no user $USER_NAME"
  id -nG mormo | tr ' ' '\n' | grep -qx "$SPOOL_GROUP" && ok "mormo in $SPOOL_GROUP" || bad "mormo not in $SPOOL_GROUP"
  [ "$(stat -c %U:%a "$SPOOL" 2>/dev/null)" = "root:755" ] && ok "$SPOOL root 755" || bad "$SPOOL not root 755"
  [ "$(stat -c %U:%a "$SPOOL/jobs" 2>/dev/null)" = "mormo:2750" ] && ok "jobs mormo 2750" || bad "jobs owner/mode"
  [ "$(stat -c %U:%a "$SPOOL/work" 2>/dev/null)" = "$USER_NAME:700" ] && ok "work $USER_NAME 700" || bad "work owner/mode"

  echo "Isolation from Mormo"
  for p in /var/lib/mormo /etc/mormo /home /root; do
    if [ -e "$p" ]; then
      if sudo -u "$USER_NAME" ls "$p" >/dev/null 2>&1; then
        [ "$p" = /home ] && bad "$USER_NAME can list /home (fix: sudo chmod 711 /home, or rerun apply)" || bad "$USER_NAME can list $p"
      else
        ok "$USER_NAME can't list $p"
      fi
    fi
  done
  sudo -u "$USER_NAME" bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/bin /bin \
    --symlink usr/lib /lib --symlink usr/lib64 /lib64 --size 1048576 --tmpfs /work --proc /proc --dev /dev \
    -- /bin/sh -c 'ls /home /var /srv /etc/mormo 2>/dev/null && exit 1; exit 0' \
    && ok "bubblewrap runs as $USER_NAME and the sandbox sees no home, /var, /srv or /etc/mormo" \
    || bad "bubblewrap sandbox failed or saw host paths"

  echo "Egress filter (as $USER_NAME, through nftables)"
  if nft list table inet mormo_research >/dev/null 2>&1; then ok "table inet mormo_research loaded"; else bad "nftables table not loaded"; fi
  for t in 127.0.0.1 10.0.0.1 100.64.0.1 169.254.169.254 192.168.1.1; do
    sudo -u "$USER_NAME" curl -s -m 4 -o /dev/null "http://$t/" && bad "reached $t" || ok "refused $t"
  done
  for ip in $(hostname -I); do
    sudo -u "$USER_NAME" curl -s -m 4 -o /dev/null "http://$ip/" && bad "reached own address $ip" || ok "refused own address $ip"
  done
  sudo -u "$USER_NAME" curl -s -m 10 -o /dev/null https://registry.npmjs.org/ && ok "reached registry.npmjs.org" || bad "can't reach registry.npmjs.org (DNS or 443 blocked?)"

  echo "Worker"
  systemctl is-active --quiet mormo-research && ok "mormo-research running" || bad "mormo-research not running"
  if [ -r "$SPOOL/state/worker.json" ]; then
    python3 -I -c 'import json,sys,time; s=json.load(open(sys.argv[1])); age=time.time()-s["at"]/1000; bad=[k+": "+v["detail"] for k,v in s["checks"].items() if not v["ok"]]; print("  ok    heartbeat %ds old" % age if age < 180 else "  FAIL  heartbeat %ds old" % age); [print("  FAIL  check " + b) for b in bad]; sys.exit(1 if bad or age >= 180 else 0)' "$SPOOL/state/worker.json" || FAILED=1
  else
    bad "no $SPOOL/state/worker.json yet"
  fi
  sudo -u mormo test -w "$SPOOL/jobs" && ok "mormo can write jobs (plus ReadWritePaths in its unit)" || bad "mormo can't write $SPOOL/jobs"
  # A test job file written by Mormo's own code under the strictest umask its unit could set. The
  # name isn't a job id, so a running worker ignores it.
  local probe="verify-$$.probe"
  if sudo -u mormo sh -c "umask 077; cd /; \"$NODE\" -e 'import(process.argv[1]).then((m) => m.writeJobFile(process.argv[2], process.argv[3], \"{}\"))' \"$MORMO_DIST/research.js\" \"$SPOOL/jobs\" \"$probe\"" 2>/dev/null; then
    [ "$(stat -c %a "$SPOOL/jobs/$probe")" = 640 ] && ok "a fresh job file is mode 640 under umask 077" || bad "a fresh job file is mode $(stat -c %a "$SPOOL/jobs/$probe"), not 640 (redeploy Mormo)"
    sudo -u "$USER_NAME" cat "$SPOOL/jobs/$probe" >/dev/null 2>&1 && ok "$USER_NAME can read a fresh job file" || bad "$USER_NAME can't read a fresh job file (jobs dir group/setgid, or $USER_NAME not in $SPOOL_GROUP)"
    rm -f "$SPOOL/jobs/$probe"
  else
    bad "couldn't write a test job file as mormo with $MORMO_DIST/research.js (set NODE/MORMO_DIST, or redeploy Mormo)"
  fi

  echo
  [ "$FAILED" -eq 0 ] && echo "All checks passed. Ask Mormo to rerun the trial." || { echo "Some checks failed."; exit 1; }
}

rollback() {
  systemctl disable --now mormo-research.service 2>/dev/null || true
  systemctl disable --now mormo-research-nft.service 2>/dev/null || true
  nft delete table inet mormo_research 2>/dev/null || true
  rm -f "$UNIT" "$NFT_UNIT" "$NFT_FILE"
  systemctl daemon-reload
  # Reports and artifacts are untrusted trial output; nothing of Mormo's is in there.
  rm -rf "$SPOOL"
  gpasswd -d mormo "$SPOOL_GROUP" 2>/dev/null || true
  userdel "$USER_NAME" 2>/dev/null || true
  groupdel "$SPOOL_GROUP" 2>/dev/null || true
  echo "Rolled back. Remove ReadWritePaths=$SPOOL/jobs from 'sudo systemctl edit mormo' and restart mormo."
}

case "${1:-}" in
  apply) apply ;;
  verify) verify ;;
  rollback) rollback ;;
  *) echo "usage: sudo bash $0 apply|verify|rollback" >&2; exit 2 ;;
esac
