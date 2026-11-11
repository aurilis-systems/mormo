#!/bin/sh
# signal-cli's HTTP API has no authentication: anything that can connect to it can
# read the owner's messages and send as Mormo. It's bound to loopback; this also
# limits loopback connections to processes running as the mormo user. Idempotent.
set -e
RULE="OUTPUT -o lo -p tcp --dport 7583 -m owner ! --uid-owner mormo -j REJECT --reject-with tcp-reset"
iptables -C $RULE 2>/dev/null || iptables -I $RULE
