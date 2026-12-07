#!/usr/bin/env bash
# Installs or updates the chat app on the Mormo host (docs/chat-app-run.md). Run with sudo from a repo
# checkout or from a copy of the chat/ folder:
#
#   sudo bash chat/deploy/install.sh [--domain chat.example.org] [--dry-run]
#
# Safe to run again: each step compares what's there with what it would install and changes only
# what differs. The service is restarted only when something changed (a restart drops queued
# messages), or started if it isn't running. --dry-run prints every change without making it.
#
# What it never does: edit another Caddy site, the firewall, or Mormo's config. Those are printed
# as exact commands at the end, because they're shared with other services (rpcgate) or Mormo's own.
set -euo pipefail

DOMAIN="${CHAT_DOMAIN:-chat.butterbooties.online}"
DRY_RUN=0
# rpcgate's public site, which today relies on the firewall letting only Cloudflare reach 443.
# Only named in the printed firewall steps; set it to your rpcgate site's Caddy host name.
RPCGATE_HOST="${RPCGATE_HOST:-<rpcgate site>}"

usage() {
  cat <<'EOF'
Usage: sudo bash chat/deploy/install.sh [--domain HOST] [--dry-run]

  --domain HOST   the chat app's public host name (default chat.butterbooties.online,
                  or $CHAT_DOMAIN)
  --dry-run       print what would change, change nothing (no root needed)
EOF
}

while (($#)); do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --domain) [[ $# -ge 2 ]] || { usage >&2; exit 2; }; DOMAIN="$2"; shift ;;
    --domain=*) DOMAIN="${1#--domain=}" ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# A plain lowercase host name only: it goes into a sed expression, the Caddyfile and a unit file.
if [[ ! "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]]; then
  printf 'not a host name: %s\n' "$DOMAIN" >&2
  exit 2
fi
ORIGIN="https://$DOMAIN"

# Paths. These match chat-app.service: the code lives apart from /opt/mormo (which the unit makes
# inaccessible), state in /var/lib/chat, the socket in /run/chat (made by systemd's RuntimeDirectory=).
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR=/opt/chat-app
NODE=/opt/node/bin/node
UNIT=/etc/systemd/system/chat-app.service
DROPIN_DIR=/etc/systemd/system/chat-app.service.d
DROPIN="$DROPIN_DIR/origin.conf"
JOURNALD_CONF=/etc/systemd/journald@chat.conf
CADDYFILE=/etc/caddy/Caddyfile
SITE_FILE=/etc/caddy/chat-app.caddy
IMPORT_LINE="import $SITE_FILE"
SOCKET=/run/chat/admin.sock
MORMO_CONFIG=/var/lib/mormo/config.toml
PORT=8790

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

CHANGED=0   # anything the running service would see (code, unit, drop-in)
WARNINGS=()

step() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
warn() { printf '   WARNING: %s\n' "$*"; WARNINGS+=("$*"); }
dry() { ((DRY_RUN)); }

# Runs a command, or in dry-run prints it (shell-quoted, so it can be pasted).
run() {
  if dry; then
    printf '   [dry-run] '; printf '%q ' "$@"; printf '\n'
  else
    "$@"
  fi
}

# Installs file $1 as $2 with mode $3, owned by root, unless $2 already has the same content and
# mode. Sets FILE_CHANGED so callers know whether to reload what reads it.
FILE_CHANGED=0
put_file() {
  local src="$1" dest="$2" mode="$3"
  if [[ -f "$dest" ]] && cmp -s "$src" "$dest" && [[ "$(stat -c %a "$dest")" == "${mode#0}" ]]; then
    note "unchanged: $dest"
    FILE_CHANGED=0
  else
    note "install: $dest"
    run install -o root -g root -m "$mode" "$src" "$dest"
    FILE_CHANGED=1
  fi
}

# ── Preflight: refuse before changing anything. In dry-run these are reported, not fatal.
step "Checks before installing"
fail() {
  if dry; then warn "$* (a real run would stop here)"; else printf '   ERROR: %s\n' "$*" >&2; exit 1; fi
}
if ((EUID != 0)); then
  if dry; then note "not root: dry-run reads what it can"; else fail "run with sudo"; fi
fi
for f in src/main.ts public package.json deploy/chat-app.service deploy/journald@chat.conf deploy/Caddyfile.chat; do
  [[ -e "$SRC_DIR/$f" ]] || fail "missing $SRC_DIR/$f: run this from a repo checkout or a full copy of chat/"
done
# The app runs its TypeScript directly and uses node:sqlite, both needing Node 24 (chat/package.json).
if [[ -x "$NODE" ]]; then
  node_major="$("$NODE" -p 'process.versions.node.split(".")[0]')"
  ((node_major >= 24)) || fail "$NODE is Node $node_major; the chat app needs 24 or later"
  note "node: $("$NODE" --version)"
else
  fail "$NODE not found (the unit runs the app with it, like Mormo's)"
fi
command -v systemctl >/dev/null || fail "systemctl not found"
CADDY="$(command -v caddy || true)"
[[ -n "$CADDY" ]] || { fail "caddy not found"; CADDY=caddy; }
[[ -f "$CADDYFILE" ]] || fail "$CADDYFILE not found"
# Mormo's user, from its unit when it's installed; it's the one that needs the admin socket.
MORMO_USER="${MORMO_USER:-}"
if [[ -z "$MORMO_USER" ]] && command -v systemctl >/dev/null; then
  MORMO_USER="$(systemctl show -p User --value mormo 2>/dev/null || true)"
fi
MORMO_USER="${MORMO_USER:-mormo}"
id "$MORMO_USER" >/dev/null 2>&1 || fail "user $MORMO_USER (Mormo's) doesn't exist"
note "domain: $DOMAIN, Mormo's user: $MORMO_USER, source: $SRC_DIR"

# ── Users. The app runs as chat with primary group chat-admin, so its socket belongs to that group;
# Mormo's user joins chat-admin and nothing else of the chat app's.
step "Users and groups"
if getent group chat-admin >/dev/null; then note "exists: group chat-admin"; else run groupadd --system chat-admin; fi
if id chat >/dev/null 2>&1; then
  note "exists: user chat"
else
  run useradd --system --user-group --home-dir /var/lib/chat --no-create-home --shell /usr/sbin/nologin chat
fi
if id -nG "$MORMO_USER" 2>/dev/null | tr ' ' '\n' | grep -qx chat-admin; then
  note "$MORMO_USER is already in chat-admin"
else
  run usermod -aG chat-admin "$MORMO_USER"
fi

# ── Code: root-owned, readable by chat, not writable by it. Staged next to the target and swapped
# in, so a failed copy never leaves half a tree.
step "Code in $APP_DIR"
code_same=1
for f in src public package.json; do
  diff -rq "$SRC_DIR/$f" "$APP_DIR/$f" >/dev/null 2>&1 || code_same=0
done
if ((code_same)); then
  note "unchanged: $APP_DIR"
else
  note "copy: src/ public/ package.json -> $APP_DIR"
  run rm -rf "$APP_DIR.new"
  run install -d -o root -g root -m 0755 "$APP_DIR.new"
  run cp -R "$SRC_DIR/src" "$SRC_DIR/public" "$SRC_DIR/package.json" "$APP_DIR.new/"
  run chown -R root:root "$APP_DIR.new"
  run chmod -R u=rwX,go=rX "$APP_DIR.new"
  run rm -rf "$APP_DIR"
  run mv "$APP_DIR.new" "$APP_DIR"
  CHANGED=1
fi

# ── systemd and journald. The unit is installed as is; the origin goes in a drop-in, so the unit
# file stays identical to the repo's and updates don't need hand edits.
step "systemd unit and journald namespace"
put_file "$SRC_DIR/deploy/chat-app.service" "$UNIT" 0644
if ((FILE_CHANGED)); then CHANGED=1; fi
printf '# Written by chat/deploy/install.sh.\n[Service]\nEnvironment=CHAT_ORIGIN=%s\n' "$ORIGIN" >"$WORK/origin.conf"
[[ -d "$DROPIN_DIR" ]] || run install -d -o root -g root -m 0755 "$DROPIN_DIR"
put_file "$WORK/origin.conf" "$DROPIN" 0644
if ((FILE_CHANGED)); then CHANGED=1; fi
put_file "$SRC_DIR/deploy/journald@chat.conf" "$JOURNALD_CONF" 0644
journald_changed=$FILE_CHANGED
if ((CHANGED)); then run systemctl daemon-reload; fi
# The namespace's journald only reads its config at start; it's RAM only, so a restart loses
# at most two days of event codes.
if ((journald_changed)); then run systemctl try-restart systemd-journald@chat.service; fi

# ── Caddy. The site goes in its own file, pulled in by one import line; no other site is touched.
step "Caddy site for $DOMAIN"
{
  printf '# Written by chat/deploy/install.sh from chat/deploy/Caddyfile.chat; edits here are replaced\n'
  printf '# on the next run.\n'
  grep -v '^#' "$SRC_DIR/deploy/Caddyfile.chat" | sed "s/chat\.example\.org/$DOMAIN/g"
} >"$WORK/site.caddy"
caddy_skip=0
if [[ ! -r "$CADDYFILE" ]]; then
  note "can't read $CADDYFILE: skipping Caddy"
  caddy_skip=1
elif ! grep -qxF "$IMPORT_LINE" "$CADDYFILE" && grep -qF "$DOMAIN" "$CADDYFILE"; then
  # Added by hand before this script existed: leave it, a second block would clash.
  warn "$CADDYFILE already mentions $DOMAIN; leaving Caddy as it is. To let this script manage it, remove that block and run again."
  caddy_skip=1
fi
if ((!caddy_skip)); then
  cp "$CADDYFILE" "$WORK/Caddyfile.before"
  if [[ -f "$SITE_FILE" ]]; then cp "$SITE_FILE" "$WORK/site.before"; fi
  # A full validate can fail on its own when the Caddyfile reads secrets from the unit's
  # environment (the Cloudflare module). So test the current file first, in place (relative
  # imports resolve as Caddy sees them): if it doesn't validate here either, the new one gets a
  # syntax check, and the reload decides.
  check=validate
  if ! dry && ! "$CADDY" validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
    check=adapt
    note "the current Caddyfile doesn't validate outside Caddy's unit; checking syntax only"
  fi
  put_file "$WORK/site.caddy" "$SITE_FILE" 0644
  site_changed=$FILE_CHANGED
  if grep -qxF "$IMPORT_LINE" "$CADDYFILE"; then
    note "unchanged: $CADDYFILE already imports $SITE_FILE"
  else
    note "append to $CADDYFILE: $IMPORT_LINE"
    if ! dry; then
      [[ -e "$CADDYFILE.before-chat-app" ]] || cp -p "$CADDYFILE" "$CADDYFILE.before-chat-app"
      printf '\n# The chat app (chat/deploy/install.sh).\n%s\n' "$IMPORT_LINE" >>"$CADDYFILE"
    fi
    site_changed=1
  fi
  if ((site_changed)); then
    # Puts Caddy's files back as they were; Caddy keeps serving its old config until a reload works.
    caddy_restore() {
      cp "$WORK/Caddyfile.before" "$CADDYFILE"
      if [[ -f "$WORK/site.before" ]]; then cp "$WORK/site.before" "$SITE_FILE"; else rm -f "$SITE_FILE"; fi
    }
    if dry; then
      run "$CADDY" validate --config "$CADDYFILE" --adapter caddyfile
      run systemctl reload caddy
    else
      # A Caddy failure doesn't stop the rest: the app and its admin socket don't depend on it.
      if ! "$CADDY" "$check" --config "$CADDYFILE" --adapter caddyfile >"$WORK/caddy.out" 2>&1; then
        caddy_restore
        sed 's/^/   caddy: /' "$WORK/caddy.out" | tail -n 20
        warn "Caddy refused the new site; $CADDYFILE and $SITE_FILE put back as they were"
      elif ! systemctl reload caddy; then
        caddy_restore
        warn "Caddy reload failed (it keeps its old config); files put back. See: journalctl -u caddy -n 30"
      else
        note "Caddy reloaded"
      fi
    fi
  fi
fi

# ── Start. enable is idempotent; restart only when something changed, since a restart drops
# queued messages.
step "Service"
run systemctl enable chat-app.service
if ((CHANGED)); then
  run systemctl restart chat-app.service
elif ! systemctl is-active --quiet chat-app.service 2>/dev/null; then
  run systemctl start chat-app.service
else
  note "running and unchanged: not restarted"
fi

# ── Checks.
step "Checks"
if dry; then
  note "[dry-run] would check: systemctl is-active chat-app; $SOCKET is a socket, group chat-admin;"
  note "[dry-run]   $MORMO_USER can write to it; http://127.0.0.1:$PORT/; $ORIGIN/ through Caddy and from outside"
else
  for _ in $(seq 1 20); do [[ -S "$SOCKET" ]] && break; sleep 0.5; done
  if systemctl is-active --quiet chat-app.service; then
    note "ok: chat-app is active"
  else
    warn "chat-app is not active"
    systemctl --no-pager --lines=0 status chat-app.service || true
    journalctl --namespace=chat -u chat-app --no-pager -n 20 || true
  fi
  if [[ -S "$SOCKET" ]]; then
    note "ok: $(ls -l "$SOCKET")"
    # runuser starts a fresh login, so it sees the new group even before Mormo is restarted.
    if runuser -u "$MORMO_USER" -- test -w "$SOCKET"; then
      note "ok: $MORMO_USER can reach the admin socket"
    else
      warn "$MORMO_USER can't write to $SOCKET"
    fi
  else
    warn "$SOCKET doesn't exist"
  fi
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/" || true)"
  if [[ "$code" == 200 ]]; then
    note "ok: app answers on 127.0.0.1:$PORT (200)"
  else
    warn "app on 127.0.0.1:$PORT answered '$code'"
  fi
  # Through Caddy on this machine, so DNS and the firewall don't matter for this one.
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" "$ORIGIN/" || true)"
  if [[ "$code" == 200 ]]; then
    note "ok: Caddy serves $ORIGIN locally (200)"
  else
    warn "Caddy served $ORIGIN locally with '$code' (000 usually means no certificate yet: see the firewall step below)"
  fi
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$ORIGIN/" || true)"
  if [[ "$code" == 200 ]]; then
    note "ok: $ORIGIN answers through DNS (200)"
  else
    warn "$ORIGIN through DNS answered '$code' (check the A/AAAA record, DNS only, and the firewall step below)"
  fi
fi

# ── Firewall: printed, not done. Opening 443 to everyone would also open rpcgate, which relies on
# the firewall for Cloudflare-only; its Caddy block is the owner's, so the filter is added by hand.
step "Firewall (manual)"
open443=0
cf_ranges=""
if command -v ufw >/dev/null && ((EUID == 0)); then
  ufw_rules="$(ufw status 2>/dev/null | sed 's/ (v6)//g' || true)"
  grep -qE '^443(/tcp)? +ALLOW( IN)? +Anywhere *$' <<<"$ufw_rules" && open443=1
  cf_ranges="$(awk '$1 ~ /^443(\/tcp)?$/ && $2 == "ALLOW" { s = ($3 == "IN") ? $4 : $3; if (s != "Anywhere") printf "%s ", s }' <<<"$ufw_rules")"
  cf_ranges="${cf_ranges% }"
fi
if ((open443)); then
  note "ok: ufw already allows 443/tcp from anywhere"
else
  [[ -n "$cf_ranges" ]] || cf_ranges="<Cloudflare's ranges, from https://www.cloudflare.com/ips/>"
  cat <<EOF
   443 is open only to Cloudflare (for rpcgate). The chat app needs it open to everyone (and so
   does Caddy's certificate, unless it uses the DNS challenge). Do these in order, so rpcgate is
   never exposed to anyone but Cloudflare:

   1. In $CADDYFILE, add these two lines first inside the $RPCGATE_HOST { ... } block:

        @notcloudflare not remote_ip $cf_ranges
        abort @notcloudflare

   2. sudo caddy validate --config $CADDYFILE && sudo systemctl reload caddy

   3. sudo ufw allow 443/tcp comment 'https: chat app public; rpcgate filtered in Caddy'

   The old Cloudflare-only 443 rules are then redundant and can stay. Caddy retries the certificate
   for $DOMAIN by itself; then: curl -sI $ORIGIN/
EOF
fi

# ── Mormo: printed, not done; its config is its own.
step "Mormo (manual)"
if [[ -r "$MORMO_CONFIG" ]] && grep -q '^\[chat\]' "$MORMO_CONFIG"; then
  note "$MORMO_CONFIG already has a [chat] section; make sure it reads:"
else
  note "Add to $MORMO_CONFIG:"
fi
cat <<EOF

   [chat]
   public_url = "$ORIGIN"

   then restart Mormo (this also gives it the chat-admin group):

   sudo systemctl restart mormo
   sudo -u $MORMO_USER test -w $SOCKET && echo ok
EOF

step "Done"
if dry; then note "dry-run: nothing was changed"; fi
if ((${#WARNINGS[@]})); then
  note "${#WARNINGS[@]} warning(s):"
  for w in "${WARNINGS[@]}"; do note "- $w"; done
else
  note "no warnings"
fi
