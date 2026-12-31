#!/usr/bin/env bash
# One-time, idempotent host setup. Run on the host as root: sudo bash setup-host.sh
# --signal also installs signal-cli, for the deprecated Signal channel (docs/signal.md).
set -euo pipefail

NODE_VERSION=v24.22.3
SIGNAL_VERSION=0.14.10
# A host that already has signal-cli keeps getting its updates here.
signal=; if [ "${1:-}" = --signal ] || [ -x /opt/signal-cli/bin/signal-cli ]; then signal=yes; fi

id mormo >/dev/null 2>&1 || useradd --system --home-dir /var/lib/mormo --shell /usr/sbin/nologin mormo
install -d -m 0700 -o mormo -g mormo /var/lib/mormo /var/lib/mormo/secrets
[ -z "$signal" ] || install -d -m 0700 -o mormo -g mormo /var/lib/mormo/signal
install -d -m 0755 /opt/mormo
install -d -m 0750 -o root -g mormo /etc/mormo
[ -f /etc/mormo/env ] || install -m 0640 -o root -g mormo /dev/null /etc/mormo/env

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

if [ "$(/opt/node/bin/node -v 2>/dev/null)" != "$NODE_VERSION" ]; then
  base=https://nodejs.org/dist/$NODE_VERSION
  f=node-$NODE_VERSION-linux-x64.tar.xz
  curl -fsSL -o "$tmp/$f" "$base/$f"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep " $f\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/node && mkdir -p /opt/node && tar -xJf "$tmp/$f" -C /opt/node --strip-components=1
fi

if [ -n "$signal" ] && ! /opt/signal-cli/bin/signal-cli --version 2>/dev/null | grep -q "$SIGNAL_VERSION"; then
  f=signal-cli-$SIGNAL_VERSION-Linux-native.tar.gz
  curl -fsSL -o "$tmp/$f" "https://github.com/AsamK/signal-cli/releases/download/v$SIGNAL_VERSION/$f"
  rm -rf /opt/signal-cli && mkdir -p /opt/signal-cli/bin && tar -xzf "$tmp/$f" -C /opt/signal-cli/bin
  chmod 0755 /opt/signal-cli/bin/signal-cli
fi

echo "node $(/opt/node/bin/node -v)${signal:+, $(/opt/signal-cli/bin/signal-cli --version)}"
