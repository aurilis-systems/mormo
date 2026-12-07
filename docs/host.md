# The host: security posture and updates

The host-level setup, as code in `deploy/host/`. Both scripts are idempotent; re-run them after
changes (`rsync -a deploy/host/ "$MORMO_HOST":/tmp/g/ && ssh "$MORMO_HOST" 'sudo bash /tmp/g/harden.sh'`).

## Network

- **Public internet** (eno1, 203.0.113.10): ufw default-deny. Open: Ethereum p2p (Erigon 30303 and
  42069, Lighthouse 9000), and 443 from Cloudflare's ranges only (for `<host>.pasiphae.io` → rpcgate).
  Verified from outside: 22, 80, 443, 3000, 8787 and 9100 don't answer.
- **Tailnet** (tailscale0): ufw allows everything; services decide what they expose there. SSH,
  Caddy (the `*.skunk` names, `mormo.pasiphae.io`), Mormo's pages, and Mormo's Syncthing.
- **Loopback only**: Erigon RPC, Lighthouse API, Prometheus, node-exporter, Grafana (via Caddy),
  signal-cli (and only the `mormo` user may connect to it), Proton Bridge, rpcgate.
- LLMNR and mDNS are off (they answered on the public interface).

## Host

- **SSH**: keys only, `AllowUsers debian`, no root login, no X11 or agent forwarding, 3 tries.
  TCP forwarding stays on for pasiphae-dash's tunnel.
- **Kernel** (`/etc/sysctl.d/90-mormo-host.conf`): kernel pointers hidden, same-user ptrace off,
  unprivileged BPF off, kexec off, no ICMP redirects or source routing, martians logged.
- **Binaries** that services run are root-owned. Before, `lighthouse` owned erigon's binary and
  `debian` owned rpcgate's.
- **systemd sandboxing**:

  | Service | Exposure score before | After |
  |---|---|---|
  | Erigon, Lighthouse, Caddy, node-exporter | 9.2 | 3.1 to 3.3 |
  | healthcheck | 9.5 | 3.4 |
  | rpcgate | 7.5 | 3.1 |

  Caddy gets its port capability from the unit, so binary upgrades can't break it.

## Updates

| What | How | When |
|---|---|---|
| Debian (security and point releases), Tailscale, Grafana, Google Cloud SDK | unattended-upgrades; needrestart restarts affected services | daily |
| Kernel and anything else that needs a reboot | automatic reboot | 04:30 New York, only when needed |
| Node.js (Mormo's runtime), within v24 | `mormo-host-update`: signature checked with Node's release keys | daily 02:15, after 24 h (security releases right away) |
| signal-cli | `mormo-host-update`: signature checked with AsamK's key | after 24 h |
| Caddy (with the Cloudflare module) | `mormo-host-update` via `caddy upgrade` | after 48 h |
| Lighthouse | `mormo-host-update`: signature checked with Sigma Prime's key | after 48 h |
| Erigon | `mormo-host-update`: checksum checked | after 72 h |
| Proton Bridge | its own updater, which checks Proton's signatures | automatic |
| Mormo's npm packages | Dependabot PRs (security right away, the rest weekly), plus a daily `npm audit` | deployed after tests |

`mormo-host-update` installs each release beside the old one, restarts the service, and checks that
it really works: Mormo's healthz, signal-cli's check, Caddy serving, Erigon's RPC, Lighthouse's
health. If it doesn't, it rolls back. Erigon and Lighthouse roll back only if they crash-loop,
because a slow start after an update can be a database migration. Major versions are never
installed automatically; they're reported instead.

Mormo reads `/var/lib/mormo-host-update/status.json` every hour and sends a notify alert for any of
these:

- a failed update;
- a held major release of Erigon or Lighthouse;
- npm advisories;
- apt errors;
- a reboot that has been waiting more than 36 hours;
- the updater not having run in two days.

Successful updates show up in the morning brief.

Manual runs: `sudo mormo-host-update --dry-run` shows what it would do;
`sudo mormo-host-update lighthouse` updates one component.

## Still worth doing (needs the Tailscale admin console)

- **Disable key expiry for the host.** Its node key expires on 2027-01-12, and when it does,
  the host drops off the tailnet (Mormo, the dash, SSH).
- **A tailnet ACL.** At the moment any device on the tailnet can reach any port the host exposes there.
