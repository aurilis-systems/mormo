# Research runner

Mormo can try public software (a GitHub repo at a tag or commit, or an npm or PyPI package at
an exact version) in a throwaway sandbox, so a later self-edit build can integrate what passed.
Builds have no network (#166 failed on that), so the trial runs outside the self-edit pipeline,
and its report goes into the later build's brief.

Tools: `research_trial` (source, commands, network mode, limits → job id) and `research_report`
(id → report). Code: `src/research-core.ts` (shared: formats, limits, egress policy),
`src/research.ts` (Mormo's side), `src/research-worker.ts` (the worker), `src/research-egress.ts`
(the egress proxy), `src/tools/research.ts`. Tests: `test/research.test.ts`. Host setup:
`docs/research-runner-setup.sh`.

**Until the host setup below is done, both tools fail with "research runner host setup not
done"** and nothing is queued. Mormo checks for the worker's heartbeat file, that it's fresh
(under 3 minutes old), and that all of the worker's own setup checks passed (bubblewrap with user
namespaces, a delegated cgroup, a writable spool).

**A stuck runner is never silent.** The worker writes its heartbeat (time, current job, version)
to `state/worker.json` every 15 s. Both tools return `runner`: "worker alive, last heartbeat Ns
ago" or "no heartbeat for N min: worker not running" (a minute without a beat counts as not
running). A job queued over 2 minutes that no worker is taking gets a plain `note` with the fix
(`systemctl status` and `journalctl -u mormo-research.service`, or rerun the setup script). Over
5 minutes with no heartbeat, one notify alert goes out; it closes by itself when the worker
beats again. fleet_status shows the runner as `research-runner`: down without a heartbeat,
degraded when the worker is alive but runs nothing, with queue depth and the oldest job's age.

**The page:** `/ops/research` on the private host (linked from ops and home; `src/research-page.ts`)
shows the runner (worker up or down, heartbeat age, idle or running, queue depth, oldest queued
job) with a warning line and the fix when something's wrong, every job ever run with status and
source filters, and each job's detail: commands, limits, step exit codes, source hash, outbound
requests, error, output, and artifacts as downloads. It's read-only and owner-only (the app
session; portal users never get it). It refreshes every 10 s while a job is queued or running.
Job files and reports go after 30 days, so the list comes from `research_jobs`, filled from the
spool on each load. The trial's output is only ever escaped text in `<pre>`, and artifacts are
always sent as attachments (`application/octet-stream`, `application/pdf` for `.pdf`) with
`nosniff` and a CSP sandbox. Each job links its activity entry: `research_trial` is logged even
when it runs without an approval, and the entry's summary names the job id.

## How it works

1. `research_trial` validates the source. Only pinned sources are accepted: no branches, ranges
   or "latest". It writes a job file to `/srv/mormo-research/jobs/` and returns its id. It asks
   the owner first when private data is in the conversation: the commands are Mormo's, and they
   reach the internet. The approval shows the source, mode, limits and every command.
2. The worker runs as its own system user, `mormo-research`, under its own unit. Its unit makes
   `/var/lib/mormo`, `/etc/mormo`, `/run/mormo`, `/root` and the home directories inaccessible.
   It picks up the job and downloads the source:
   - GitHub: it looks up the commit the tag points at, then fetches that commit's tarball from
     codeload.
   - npm: the registry's tarball, checked against the registry's sha512 integrity.
   - PyPI: the sdist (else a wheel), checked against PyPI's sha256.

   Every download hop goes through the fetch-mode policy below, and the sha256 is recorded.
   Downloads over 512 MB are refused.
3. The trial runs in bubblewrap (rootless, `--unshare-all`):
   - Visible read-only: `/usr`, the CA certificate directories, Node's install directory, and
     the job's own directory (source archive, commands, init script).
   - Writable: only a tmpfs at `/work` (capped at `disk_mb`; HOME and TMPDIR are inside it) and
     a 16 MB `/tmp`. Both vanish with the sandbox.
   - Not visible: home directories, `/var`, `/srv`, `/etc/mormo`, Mormo's database, secrets,
     vault, keys or repo credentials. Environment cleared, all capabilities dropped, its own PID,
     IPC, UTS, cgroup and network namespaces.
   - The source is unpacked inside the sandbox, and the commands run in order in it, stopping at
     the first failure. Files written to `/work/out` are kept as artifacts.
4. The trial runs in its own cgroup under the worker's delegated one: `memory.max` (tmpfs pages
   count too, swap off), `cpu.max`, `pids.max` 512. At `time_s` the worker kills the whole cgroup.
   Peak memory comes from `memory.peak`; a kill by the memory cap shows up in `memory.events` and
   is reported as `memory_limit`.
5. The worker writes `results/<id>/report.json`. It keeps stdout and stderr (first and last 32 KB
   each), exit code, wall time, peak memory, every outbound request (host, port, resolved
   address, allowed or denied and why, bytes), the source hash and the artifacts. The per-job
   work directory is removed whatever happened. Reports and artifacts are deleted after 30 days
   (the worker sweeps results, Mormo sweeps its job files).
6. `research_report` returns the report. The worker's own measurements (status, sha256, exit
   code, time, memory, denied count) are plain fields. Everything the trial produced is wrapped
   as untrusted: output, request hosts, artifact names, step markers, the download URL and error
   text. Its `brief` field is a ready block for a later build brief. The measurements come first,
   and the trial's output stays inside an `<untrusted>` wrapper there too.

Limits: `time_s` 10–1800 (default 600), `memory_mb` 128–4096 (1024), `cpus` 0.25–2 (1),
`disk_mb` 64–4096 (1024). One trial runs at a time.

Artifacts from a trial that hit its time limit are lost (the tmpfs goes with the kill). Write
screenshots early if a run may be long.

## Network

The sandbox has no network interface besides its own loopback. Its `HTTP(S)_PROXY` points at a
small relay inside the sandbox, which forwards to the worker's egress proxy over a unix socket.
That proxy is the only way out, and it enforces the mode:

- **fetch** (default): `github.com`, `api.github.com`, `codeload.github.com`,
  `raw.githubusercontent.com`, `objects.githubusercontent.com`, `registry.npmjs.org`, `pypi.org`,
  `files.pythonhosted.org`, port 443 only.
- **public-web**: any public host on 80 or 443, for page tests. Local names (`localhost`,
  `.local`, `.internal`, `.ts.net`, ...) are refused before any lookup.

Always denied, in both modes, checked against every address a name resolves to: loopback,
RFC 1918, 100.64.0.0/10 (CGNAT and the tailnet), link-local and cloud metadata (169.254.0.0/16,
fe80::/10, fd00:ec2::254), unique-local, multicast, reserved ranges, IPv4 carried in IPv6
(mapped, NAT64, 6to4), and the host's own addresses (its interfaces plus
`MORMO_RESEARCH_HOST_IPS`). If any resolved address is denied, the request is refused.

**DNS rebinding:** the proxy connects to the exact address it checked, never to a second lookup.
A name that answers public first and 127.0.0.1 next can't reach loopback. The test checks this
with a resolver that does just that.

The host's nftables table `inet mormo_research` refuses the same ranges, plus anything local to
the host, for every packet from the `mormo-research` user except DNS to the configured resolver
and TCP 80/443. That way a bug in the proxy still can't reach the tailnet or the host's services.
Trial code can't originate packets on the host at all, because it's in its own network namespace.

## Trust

- Downloaded code runs only inside the sandbox, never as `mormo` and never as the worker outside
  bubblewrap. Mormo's process never executes or unpacks it.
- Anything a trial prints can claim anything, including the step markers and a passing exit
  code. A malicious package can also behave well in a trial. A pass means "worked here, with
  this hash", not "safe". The hash in the brief lets the later build install exactly what was
  tried.
- The worker parses the artifact tar stream itself. It keeps only regular files, flattens names
  to one safe segment, drops links and devices, and caps the count (200) and total size (64 MB).
  Files are written 0640, never executable.

## Host setup (owner)

Root-level, so builds can't do it. The script is `docs/research-runner-setup.sh` (in `docs/`
because builds may not write `scripts/`; move it if you like). Read it first. It doesn't start
anything or touch Mormo's unit; you do that in steps 3–5.

1. Build and deploy Mormo as usual, so `/opt/mormo/dist/research-worker.js` exists.
2. Apply. This installs `bubblewrap` and `nftables`; creates the `mormo-research` user, the
   `mormo-research-spool` group (with `mormo` in it) and the spool under `/srv/mormo-research`;
   and writes `/etc/mormo-research.nft`, `mormo-research-nft.service` and
   `mormo-research.service`:

   ```sh
   sudo NODE=/opt/node/bin/node bash docs/research-runner-setup.sh apply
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
   sudo bash docs/research-runner-setup.sh verify
   ```

   As `mormo-research` it checks that the user can't list `/var/lib/mormo`, `/etc/mormo`,
   `/home` or `/root`, and that a bubblewrap sandbox sees none of them. It checks that
   127.0.0.1, 10.0.0.1, 100.64.0.1, 169.254.169.254, 192.168.1.1 and the host's own addresses
   are refused while registry.npmjs.org works, that the worker's heartbeat is fresh with all
   checks passing, and that a job file Mormo's code writes under umask 077 is 0640 and readable
   by the worker. Apply sets `/home` to 0711 if it was 0755, so it can't be listed.
   `journalctl -u mormo-research` shows why a check failed.

Mormo writes job files 0640 (fchmod, so its unit's `UMask` can't change that), via a temp file
and rename. A job file the worker can't read or parse gets an `error` report with the reason,
which `research_report` shows, and one journal line with the job id and errno, never the contents.

7. Tell Mormo it's done. `research_trial` works from then on. The next planned step is the
   Blood-language trial ([bloodlang-eval.md](../../plans/bloodlang-eval.md)), whose blood-browser job
   replaces the old browser trial plan.

If bubblewrap fails with "No permissions to create new namespace", user namespaces are off
(`sysctl kernel.unprivileged_userns_clone`) or AppArmor restricts them. Debian has them on by
default; don't change this without reading why it was off.

### Rollback

```sh
sudo bash docs/research-runner-setup.sh rollback
sudo systemctl edit mormo        # remove the ReadWritePaths line
sudo systemctl restart mormo
```

This stops and removes both units, deletes the nftables table and file, deletes
`/srv/mormo-research` (only trial output is in there), and removes the user and group. The tools
go back to "host setup not done".

## Testing

`test/research.test.ts` covers:

- Source pinning.
- The egress policy: 127.0.0.1, 10.x, 100.64.x, 169.254.169.254, IPv6 forms and the host's own
  addresses denied in both modes; hosts off the fetch list refused before any lookup.
- The proxy end to end, with a fake resolver and dialler: denials, plain-http forwarding, and DNS
  rebinding.
- The bubblewrap command line: no writable binds, nothing from home, `/var`, `/run/mormo` or
  `/etc/mormo`, network unshared, workdir size-capped.
- Cgroup limits and reading back `memory.peak` and `memory.events`.
- Running real jobs through the init script without bubblewrap: steps, artifacts, first-failure
  stop, timeout kill including background children, memory-cap reporting, egress to 127.0.0.1
  refused through the in-sandbox relay, a failed download running nothing, and cleanup of the
  work directory and cgroup.
- Mormo's side: "host setup not done" in each case, queue and report, broken reports, the 30-day
  sweep.
- The tools: approval policy, untrusted wrapping of output and the brief.
- Ready-made trial specs in `test/research/`: each job parses as `research_trial` input, its
  shell and Python parse, and a job with unfilled pins stops at its first command.

A live bubblewrap test (home, the db path and a secrets file unreadable, no network, `/usr`
read-only) runs where bubblewrap works and is skipped elsewhere, as in the builder sandbox. On
the host, the setup script's `verify` covers the same ground.
