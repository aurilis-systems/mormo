#!/bin/sh
# signal-cli's HTTP API has no authentication: anything that can connect to it can
# read the owner's messages and send as Mormo. It's bound to loopback; this also
# limits loopback connections to processes running as the mormo user. Idempotent.
set -e
RULE="OUTPUT -o lo -p tcp --dport 7583 -m owner ! --uid-owner mormo -j REJECT --reject-with tcp-reset"
iptables -C $RULE 2>/dev/null || iptables -I $RULE

# Caddy's admin API (127.0.0.1:2019) can rewrite Caddy's whole config, and it has no
# authentication either: only root and the caddy user (its own reloads) may connect.
# No Caddy here (another proxy does HTTPS): nothing to guard.
id caddy >/dev/null 2>&1 || exit 0
iptables -N CADDY_ADMIN 2>/dev/null || true
iptables -F CADDY_ADMIN
iptables -A CADDY_ADMIN -m owner --uid-owner 0 -j RETURN
iptables -A CADDY_ADMIN -m owner --uid-owner caddy -j RETURN
iptables -A CADDY_ADMIN -p tcp -j REJECT --reject-with tcp-reset
iptables -C OUTPUT -o lo -p tcp --dport 2019 -j CADDY_ADMIN 2>/dev/null || iptables -I OUTPUT -o lo -p tcp --dport 2019 -j CADDY_ADMIN
