#!/usr/bin/env bash
# Mormo's static sites (src/sites.ts): two Caddy-served roots, separate origins from
# mormo.pasiphae.io, nothing server-side.
#   preview-mormo.pasiphae.io  tailnet only (bound to the tailnet IP; DNS → tailnet IP, unproxied)
#   public-mormo.pasiphae.io   behind Cloudflare (proxied; 443 only accepts Cloudflare's ranges)
# Idempotent. Run on the host as root, then deploy (the mormo unit gets write access to the dir):
#   ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-sites.sh
set -euo pipefail

DIR=/srv/mormo-sites
PUBLIC_HOST=public-mormo.pasiphae.io
PREVIEW_HOST=preview-mormo.pasiphae.io
TAILNET_IP=$(tailscale ip -4)
PUBLIC_IP=${PUBLIC_IP:?set PUBLIC_IP to the server's public address}
CADDYFILE=/etc/caddy/Caddyfile
CONFIG=/var/lib/mormo/config.toml

# ── Directories: Mormo writes, Caddy (group) reads, nobody else ──────────────
# setgid, so everything Mormo creates inside belongs to group caddy.
install -d -o mormo -g caddy -m 2750 "$DIR" "$DIR/preview" "$DIR/public"
install -d -o mormo -g caddy -m 2750 "$DIR/.staging"   # outside both web roots

# ── Caddy ───────────────────────────────────────────────────────────────────
if ! grep -q "^$PUBLIC_HOST {" "$CADDYFILE"; then
  cp -p "$CADDYFILE" "$CADDYFILE.bak-$(date +%Y%m%d%H%M%S)"
  cat >> "$CADDYFILE" <<EOF

# ── Mormo's sites (scripts/setup-sites.sh, src/sites.ts) ──
# Static files only, served by Caddy; separate origins from mormo.pasiphae.io. The CSP keeps
# every load and fetch on the site's own host (no fetch() to tailnet services). It can't stop a
# page navigating away with data, so Mormo gates what gets published instead (src/sites.ts).
(mormo_site) {
    tls {
        dns cloudflare {env.CF_API_TOKEN}
    }
    encode zstd gzip
    header {
        Content-Security-Policy "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
        X-Content-Type-Options nosniff
        Referrer-Policy no-referrer
        Cross-Origin-Opener-Policy same-origin
        Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
        X-Robots-Tag "noindex, nofollow"
        Cache-Control no-cache
        -Server
    }
    @top path /
    respond @top 404
    file_server {
        hide .*
    }
}

$PUBLIC_HOST {
    import mormo_site
    root * $DIR/public
}

$PREVIEW_HOST {
    bind $TAILNET_IP
    import mormo_site
    root * $DIR/preview
}
EOF
  /usr/local/bin/caddy validate --config "$CADDYFILE" --adapter caddyfile --envfile /etc/caddy/cloudflare.env >/dev/null 2>&1 \
    || { echo "Caddyfile invalid; restoring backup"; cp -p "$(ls -t "$CADDYFILE".bak-* | head -1)" "$CADDYFILE"; exit 1; }
  systemctl reload caddy
  echo "caddy: added $PUBLIC_HOST and $PREVIEW_HOST"
fi

# ── DNS (Cloudflare, with Caddy's DNS token) ────────────────────────────────
set -a; . /etc/caddy/cloudflare.env; set +a
cf() { curl -fsS -H "Authorization: Bearer $CF_API_TOKEN" -H "Content-Type: application/json" "$@"; }
ZONE=$(cf "https://api.cloudflare.com/client/v4/zones?name=pasiphae.io" | jq -r '.result[0].id')
record() { # name ip proxied
  local n=$1 ip=$2 px=$3 id
  id=$(cf "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records?name=$n" | jq -r '.result[0].id // empty')
  local body; body=$(jq -nc --arg n "$n" --arg ip "$ip" --argjson px "$px" '{type:"A",name:$n,content:$ip,proxied:$px,ttl:1}')
  if [ -z "$id" ]; then cf -X POST --data "$body" "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records" >/dev/null && echo "dns: created $n → $ip (proxied=$px)"
  else cf -X PUT --data "$body" "https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records/$id" >/dev/null; fi
}
record "$PUBLIC_HOST" "$PUBLIC_IP" true
record "$PREVIEW_HOST" "$TAILNET_IP" false

# ── Mormo config ─────────────────────────────────────────────────────────────
if ! grep -q '^\[sites\]' "$CONFIG"; then
  printf '\n[sites]\ndir = "%s"\npreview_url = "https://%s"\npublic_url = "https://%s"\n' "$DIR" "$PREVIEW_HOST" "$PUBLIC_HOST" >> "$CONFIG"
  echo "config: added [sites]"
fi
echo "sites: ready. Deploy Mormo to pick it up."
