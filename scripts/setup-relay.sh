#!/bin/sh
# Set up the iMessage relay on the Mac mini (run as the user signed in to Mormo's Apple ID).
#   scripts/setup-relay.sh +16465550100 henry@example.com     owner's handles (phone in E.164, emails)
# Builds the relay, creates ~/.mormo-relay (config + token), installs a launchd agent.
# See docs/imessage.md for the permissions macOS asks for and the Mormo host side.
set -eu
[ $# -ge 1 ] || { echo "usage: $0 <owner handle> [more handles...]"; exit 2; }
REPO=$(cd "$(dirname "$0")/.." && pwd)
NODE=$(command -v node) || { echo "install node 22+ first (brew install node)"; exit 1; }
DIR="$HOME/.mormo-relay"
LABEL=io.pasiphae.mormo-relay
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
TS_IP=$(tailscale ip -4 2>/dev/null || /Applications/Tailscale.app/Contents/MacOS/Tailscale ip -4)
MORMO_IP=${MORMO_IP:?set MORMO_IP to the tailnet address of the host Mormo runs on}

cd "$REPO" && npm ci --no-audit --no-fund --silent && npm run --silent build
mkdir -p "$DIR" && chmod 700 "$DIR"
if [ ! -f "$DIR/token" ]; then
  (umask 077 && openssl rand -hex 32 > "$DIR/token")
  echo "generated $DIR/token"
fi
HANDLES=$(printf '"%s",' "$@" | sed 's/,$//')
if [ ! -f "$DIR/config.json" ]; then
  cat > "$DIR/config.json" <<EOF
{
  "listen_host": "$TS_IP",
  "listen_port": 8788,
  "allowed_peers": ["$MORMO_IP"],
  "owner_handles": [$HANDLES],
  "mormo_handles": []
}
EOF
  chmod 600 "$DIR/config.json"
  echo "wrote $DIR/config.json"
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$REPO/dist/relay/main.js</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/relay.log</string>
  <key>StandardErrorPath</key><string>$DIR/relay.log</string>
  <key>EnvironmentVariables</key><dict><key>NODE_NO_WARNINGS</key><string>1</string></dict>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "relay installed and started ($LABEL), listening on $TS_IP:8788"
echo
echo "Next:"
echo "  1. System Settings → Privacy & Security → Full Disk Access: add $NODE"
echo "  2. Text Mormo's Apple ID from your phone, then: $NODE $REPO/dist/relay/main.js --doctor"
echo "  3. Copy the token to the Mormo host (it goes over ssh, never through chat):"
echo "     ssh ${MORMO_HOST:-<mormo-host>} 'sudo -u mormo tee /var/lib/mormo/secrets/imessage-relay-token >/dev/null && sudo chmod 600 /var/lib/mormo/secrets/imessage-relay-token' < $DIR/token"
echo "  4. Add [imessage] to /var/lib/mormo/config.toml (docs/imessage.md) and redeploy."
