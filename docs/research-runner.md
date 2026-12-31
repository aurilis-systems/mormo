# Research trials

Mormo can try public software in a throwaway sandbox and report what happened: a GitHub repository at a tag
or commit, or an npm or PyPI package at an exact version. A self-edit can then use what passed, because
self-edit builds have almost no network of their own.

"Try the npm package left-pad 1.3.0" is enough. The app shows every trial under **work → Research trials**,
with its commands, output and files. Results are kept for 30 days.

## How it works

1. **Mormo queues the trial** (`research_trial`). If private data is in the conversation it asks first,
   showing every command, because the trial can reach the internet.
2. **A separate worker downloads the source,** as its own user, checks it against the registry's hash and
   records the hash.
3. **It runs in a sandbox** (bubblewrap) with an empty disk, no view of Mormo's files or anyone's home, and no
   network except through a filter. Commands run in order and stop at the first failure.
4. **The report** (`research_report`) has the output, exit codes, time, memory, every network request, and
   any files left in `/work/out`. Everything the software printed is marked untrusted.

One trial runs at a time.

| Limit | Default | Range |
|---|---|---|
| Time | 10 minutes | 10 seconds to 30 minutes. Files from a trial that times out are lost. |
| Memory | 1 GB | 128 MB to 4 GB |
| CPUs | 1 | 0.25 to 2 |
| Disk | 1 GB | 64 MB to 4 GB |

## Network

- **fetch** (the default): GitHub, npm and PyPI only.
- **public-web:** any public website.

Private addresses, the tailnet, cloud metadata and the server itself are always refused, whatever name points
at them. A firewall rule for the worker's user refuses the same addresses, in case the filter has a bug.

**A pass means "it worked here, with this hash", not "it's safe".** Software can behave well in a trial and
badly later.

## Setup

As root on the server, with [research-runner-setup.sh](research-runner-setup.sh) copied there from this
folder. Read it first.

1. Deploy Mormo as usual, so `/opt/mormo/dist/research-worker.js` exists.
2. Apply. This installs `bubblewrap` and `nftables`; creates the `mormo-research` user, the
   `mormo-research-spool` group (with `mormo` in it) and the spool under `/srv/mormo-research`;
   and writes `/etc/mormo-research.nft`, `mormo-research-nft.service` and
   `mormo-research.service`:

   ```sh
   sudo NODE=/opt/node/bin/node bash research-runner-setup.sh apply
   ```

3. Check the worker unit. If the host's public address isn't on an interface (behind NAT), put
   it in `MORMO_RESEARCH_HOST_IPS`. Check the node and dist paths:

   ```sh
   sudo vim /etc/systemd/system/mormo-research.service
   sudo vim /etc/mormo-research.nft        # the resolver line came from /etc/resolv.conf
   sudo systemctl daemon-reload
   ```

4. Let Mormo write job files. Its unit sandboxes writes, so add the jobs directory and restart.
   The restart also picks up the new group:

   ```sh
   sudo systemctl edit mormo
   # [Service]
   # ReadWritePaths=/srv/mormo-research/jobs
   sudo systemctl restart mormo
   ```

5. Start the filter and the worker:

   ```sh
   sudo systemctl enable --now mormo-research-nft mormo-research
   ```

6. Verify:

   ```sh
   sudo bash research-runner-setup.sh verify
   ```

   It checks that the worker can't see Mormo's files or private addresses, that the package registries work,
   and that Mormo can queue a job. `journalctl -u mormo-research` shows why a check failed.

7. Tell Mormo it's done.

If it says "No permissions to create new namespace", user namespaces are turned off
(`sysctl kernel.unprivileged_userns_clone`).

To undo it all, run the script with `rollback`, take the `ReadWritePaths` line back out with
`sudo systemctl edit mormo`, and restart Mormo.

## When it's stuck

`fleet_status` and the trials page show whether the worker is running, and Mormo alerts you if a trial waits
5 minutes with no worker. Mormo can propose restarting it ([repairs](self-edits.md#repairs)), or on the
server:

    systemctl status mormo-research
    sudo journalctl -u mormo-research -n 100

The code: `src/research.ts` (Mormo's side), `src/research-worker.ts`, `src/research-egress.ts` (the filter) and
`src/research-core.ts` (limits and rules). Ready-made trials are in `test/research/`.
