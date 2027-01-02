# Research jobs and trials

## Research jobs

"Look into this repo", "research this" or "report on X" starts a research job: a separate run that reads the web,
tries the software and writes one private report page. The chat gets a one or two line verdict and the link, or
why it failed. A quick question is answered in the chat as before.

**A job never asks you to approve a link or a trial,** because it has nothing private to give away. The code sees to
that, in `src/research-jobs.ts`:

- **It starts from your message, word for word,** and nothing else: no chat history, notes, mail, calendar, portfolio
  or vault. If Mormo has to add words ("yes, do that one"), you approve that exact text first.
- **It has seven tools:** `search_web`, `browse_page` (text only), `wikipedia`, `research_trial` (GitHub, npm and
  PyPI only), `research_report` for its own trials, and `research_publish`. Any other is refused, whatever a page
  tells it.
- **Only your own message can start one,** not an email, a web page, an event or a task.
- **Its report is untrusted** when Mormo reads it back, since it's made from strangers' pages. Sources are linked only
  if the job really came across that address.

If you link something on GitHub, npm or PyPI, the report can't be published without a trial of it, or why there
couldn't be one. Each trial's version, commands and result on the page come from the code, not the model.

**ops → research** lists jobs with a cancel button; "how's that research going?" and "cancel it" work too. After a
restart a job carries on from its last step. A trial that's already running when you cancel ends at its own time limit.

| `[research]` setting | Default | What it limits |
|---|---|---|
| `max_minutes` | 60 | Time per job. The last quarter is kept for writing up. |
| `max_cost_usd` | 3 | Model cost per job. One step can go slightly over. |
| `max_trials` | 4 | Trials per job |
| `max_running` | 2 | Jobs at once |

## Trials

Mormo can try public software in a throwaway sandbox and report what happened: a GitHub repository at a tag
or commit, or an npm or PyPI package at an exact version. A self-edit can then use what passed, because
self-edit builds have almost no network of their own.

"Try the npm package left-pad 1.3.0" is enough. The app shows every trial under **ops → research**,
with its commands, output and files. Results are kept for 30 days.

## How it works

1. **Mormo queues the trial** (`research_trial`). If private data is in the conversation it asks first,
   because the trial can reach the internet. The card sums it up, and its page has every command.
2. **A separate worker downloads the source,** as its own user, checks it against the registry's hash and
   records the hash.
3. **It runs in a sandbox** (bubblewrap) with an empty disk, no view of Mormo's files or anyone's home, and no
   network except through a filter. Commands run in order and stop at the first failure.
4. **The report** (`research_report`) has the output, exit codes, time, memory, every network request, and
   any files left in `/work/out`. Everything the software printed is marked untrusted.

One trial runs at a time. [Pages Mormo reads](#the-browser) don't wait for it.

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

## The browser

Mormo's headless browser is [blood-browser](https://github.com/context-dot-dev/blood-browser), a small browser
with its own engine. Mormo reads the web with it (`browse_page`, in `src/tools/browse.ts`): opening search
results, checking facts, and "screenshot example.com" or "save that page as a PDF". With `search_web`, that
makes looking things up Mormo's own, whatever model it runs on.

It's young and unaudited, and its authors say not to run it beside secrets. So each page gets a sandbox of its
own, as a trial does: an empty disk, no logins and the network filter. That limits what a hostile page can
reach, not what Mormo can look up. On top of that:

- **Mormo picks only the address and the output:** text, a screenshot or a PDF. The commands are fixed in the code.
- **The program is checked** against the hash of the version that passed its trial before it runs, and nothing is installed on the server.
- **It opens without asking** any address you typed, or that a search or a page it read gave it. It asks about
  any other once private data is in the conversation, such as a link in an email, because an address can carry
  data out (`src/agent/seen.ts`).
- **What the page says is untrusted,** pictures included.

A page takes a few seconds. Up to three open at once, beside a trial, and they aren't listed with the trials.
It can't read a PDF, so Anthropic's `web_fetch` does that. Screenshots and PDFs are kept with
[your files](app.md#sending). Some pages come out wrong. There's no second browser for those yet.

**It updates itself,** because its makers fix only the latest release (`src/updates.ts`). Twice a day Mormo looks
for a version that has been out for a day, and tries it in the sandbox: a plain page, one that needs JavaScript, a
screenshot and a PDF. If it does all four, Mormo uses it from then on. If not, the old one stays, and you get an
alert when it's more than two days behind. The version in the code is the oldest it will ever run.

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
`src/research-core.ts` (limits and rules).
