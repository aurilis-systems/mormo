# The host

How the server is locked down and kept up to date, as code in `deploy/host/`. It was written for a server
that runs Debian and Tailscale, and an Ethereum node too, so read `harden.sh` before using it on yours. None of it is
needed to run Mormo ([ways to run it](deployments.md)). Both scripts are safe to run
again after a change:

    rsync -a deploy/host/ "$MORMO_HOST":/tmp/g/ && ssh "$MORMO_HOST" 'sudo bash /tmp/g/harden.sh'

## What can be reached

- **From the internet:** nothing of Mormo's, except public sites on 443, and only from Cloudflare's
  addresses. The Ethereum node's own ports are open.
- **From the tailnet:** SSH, Caddy, Mormo's pages and Syncthing.
- **From the server itself only:** signal-cli (and only Mormo's user may connect to it), Proton Bridge, the
  Ethereum node's API and monitoring.

Two things to do in the Tailscale admin console:

- Turn off key expiry for the server. When its key expires it drops off the tailnet, and SSH goes with it.
- Set an access policy, because by default every device can reach every port.
  [tailscale-policy.hujson](tailscale-policy.hujson) is a draft.

## Hardening

- **SSH:** keys only, one allowed user, no root login.
- **Kernel** (`/etc/sysctl.d/90-mormo-host.conf`): hides kernel pointers, and turns off same-user debugging,
  unprivileged BPF, kexec and ICMP redirects.
- **Programs that services run** belong to root, so a compromised service can't replace its own.
- **systemd** sandboxes each service.

## Updates

| What | How | When |
|---|---|---|
| Debian, Tailscale, Grafana, Google Cloud SDK | unattended-upgrades | Daily |
| Reboots | Automatic, only when needed | 04:30 New York |
| Node.js, within its major version | `mormo-host-update`, after checking the signature | After a day; security releases at once |
| Node.js, to the next long-term major | Tested by a self-edit, which you approve, then `mormo-host-update` | A month after it becomes LTS |
| signal-cli | The same | After a day |
| Caddy, Lighthouse | `mormo-host-update` | After 2 days |
| Erigon | `mormo-host-update`, after checking the checksum | After 3 days |
| Proton Bridge | Its own updater | Automatic |
| Claude Code, for self-edits | `mormo-host-update`, after checking the checksum | After a day |
| The browser | Mormo, after a trial in the sandbox ([how](research-runner.md#the-browser)) | After a day |
| Map data and Wikipedia | `mormo-data` ([its own search](own-search.md#the-data)) | Every 7 and 30 days |
| A package's new major version | The self-edit builder installs it, a model adapts the code, and you approve the ship | After 3 weeks |
| Claude models | Tried against the one in use ([how](models.md#new-versions)); you approve the switch | Checked daily |
| Old deploy snapshots | Cleaned up by `mormo-host-update` ([what stays](development.md#deploying-by-hand)) | Daily, after 14 days |
| Mormo's npm packages | A build with no model in it, after every check | Weekly, or within 2 days of an advisory; ships itself at night |

`mormo-host-update` runs at 02:15. It installs each release beside the old one, checks the service really
works, and goes back if it doesn't. Erigon and Lighthouse go back only if they keep crashing, because a slow
start can be a database migration. A version that was rolled back isn't tried again for a week. Major versions
are reported, never installed, except Node's. The updater puts a new long-term Node beside the one in use. A
self-edit then sets `mormo.node` in `package.json` and runs Mormo's tests on both. Once you've approved it and it
has shipped, the updater moves the server to it on its next run, with the same rollback.

`scripts/deploy.sh` installs the updater itself, its keys and the timers from the release (`deploy/host/install.sh`).
It does a dry run with the new one first and puts the old one back if that fails. Packages and apt settings
(`updates.sh`) and the firewall (`harden.sh`) are still run by hand.

The npm packages run beside Mormo's secrets, so code (`src/autoship.ts`) decides whether an update is routine.
The build takes releases at least three days old, or a security fix at once, and runs the tests and the behaviour
suite. It ships by itself only if everything passed, nothing changed but version numbers and hashes, no major
version is new, and the last update wasn't rolled back. A model reads the release notes and can only ask you
instead. `[updates] auto_ship = false` makes every one ask. Dependabot opens pull requests for security fixes only.

Ask Mormo "is everything up to date?" for the whole list.

You get a notify alert when an update fails, a major version is waiting, a package has a known
vulnerability, a reboot is more than 36 hours overdue, the updater hasn't run for two days, or
the browser, the search data or the server's own scripts have fallen behind.

    sudo mormo-host-update --dry-run       # what it would do
    sudo mormo-host-update lighthouse      # one component
