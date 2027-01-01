# Ways to run it

Mormo needs a machine that stays on, a private way for you to reach it, and HTTPS. Which machine, network and
proxy is up to you. [Setup](setup.md) walks through one combination, a Debian server with Tailscale and Caddy, because
that's the one its first owner runs every day. **Nobody has run the others yet,** so expect to solve a few things yourself,
and please report what you find.

## What it needs

| Need | Setup uses | Also fine |
|---|---|---|
| A Linux machine with systemd, x86-64 | A rented Debian server | A box at home, a virtual machine, a private cloud. The install scripts are only tested on Debian 13. |
| A private network | Tailscale | Headscale, WireGuard or another VPN, a private cloud's network, or your LAN |
| A name with HTTPS, for passkeys and notifications | Caddy | nginx, Traefik or any other reverse proxy |
| A way out to the internet | Any | It calls Claude, and whatever you connect |

To look around first, you need none of this: [the console](../README.md#try-it) runs on your own computer.

## Another network

Mormo answers only its own machine and your private network, and by default that means Tailscale's addresses. Headscale
uses the same ones. For anything else, say which network is yours:

```toml
[pages]
listen_host = "192.168.1.10"            # this machine's address on that network
base_url = "https://mormo.example.com"
networks = ["192.168.1.0/24"]           # who may connect
```

Only private ranges are accepted, so this setting can't open Mormo to the internet. Several are fine. To keep Tailscale
as well, include `100.64.0.0/10` and `fd7a:115c:a1e0::/48`.

- **A VPN is the better choice,** even at home. On a plain LAN everything on your wifi can reach the sign-in page, and your
  phone can't reach Mormo when you're out.
- **Don't forward a port to it,** and don't put a public load balancer or tunnel in front. Some of them hide where a
  request came from, and Mormo would take a stranger for someone on your network.

## Another proxy

It has to do three things:

1. Serve your `base_url` with a certificate your phone trusts. For a private address that usually means proving you own
   the domain through DNS, or your own certificate authority.
2. Pass on the `Host` header, and add the visitor's address to `X-Forwarded-For`. Mormo refuses a request that came from
   outside your network.
3. Send replies on as they arrive, without buffering, or the chat won't update live.

## What isn't flexible yet

| Part | What it expects |
|---|---|
| [Self-edits](self-edits.md) | Tailscale: the shipper's health check and the builder's DNS both use it. Without it, a healthy release would be rolled back. |
| [The host updater](host.md#updates) | Tailscale for its health check, and Debian |
| [Documents synced to your computer](setup.md#6-documents-synced-to-your-mac), [iMessage](imessage.md) and [second users](setup.md#second-users) | Tailscale, and a Mac for the first two |
| Small sites and the public status page | Caddy, and Cloudflare for the public ones |
| [Hardening](host.md) | Debian, and the original server's own services |
| Backups | A Google Cloud Storage bucket |

Everything else, such as the app, chat, approvals, mail, calendar, tasks and research, doesn't depend on them. The aim is
to empty this table ([roadmap](roadmap.md#anyones-server)).
