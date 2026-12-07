#!/bin/sh
# Register this Mac's pasiphae-dash key with Mormo, so the dash can chat and silence alerts.
# The key lives in the Mac's Secure Enclave; only its public half is sent, over ssh.
#   scripts/pair-dash.sh            pair this Mac
#   scripts/pair-dash.sh --list     show registered devices
set -eu
HOST=${MORMO_HOST:?set MORMO_HOST to the ssh host Mormo runs on}
KEYS=/var/lib/mormo/secrets/dash-device-keys
if [ "${1:-}" = "--list" ]; then
  ssh "$HOST" "sudo cat $KEYS 2>/dev/null | awk '{print \$2, substr(\$1, length(\$1)-15)}'"
  exit 0
fi
PUB="$HOME/Library/Application Support/PasiphaeDash/mormo-device-key.pub"
[ -f "$PUB" ] || { echo "no dash key yet: launch Pasiphae Dash once (it makes the key), then run this again"; exit 1; }
KEY=$(tr -d '\n' < "$PUB")
case "$KEY" in MFkw*) ;; *) echo "that doesn't look like a P-256 public key"; exit 1 ;; esac
LABEL=$(scutil --get LocalHostName 2>/dev/null || hostname -s)
FP=$(printf %s "$KEY" | base64 -d | shasum -a 256 | cut -c1-16 | tr a-f A-F | sed 's/..../& /g; s/ $//')
echo "pairing $LABEL, key fingerprint $FP (should match the dash's chat window)"
printf '%s %s\n' "$KEY" "$LABEL" | ssh "$HOST" "sudo -u mormo sh -c 'touch $KEYS; chmod 600 $KEYS; read -r line; grep -qF \"\${line%% *}\" $KEYS || echo \"\$line\" >> $KEYS' && sudo systemctl restart mormo && echo 'paired; Mormo restarted'"
