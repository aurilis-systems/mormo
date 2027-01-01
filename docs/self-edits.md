# Self-edits

How Mormo changes its own code. You approve twice: the request, then the exact change. It can do the same for
[other repositories](apps.md), each kept apart from Mormo.

1. **Ask.** "Add a /weather command." Mormo writes a brief, and you approve its full text.
2. **Build.** A sandboxed user, `mormo-builder`, runs Claude Code on a fresh copy of `main`, then the
   typecheck and tests, and the behaviour suite if the agent or its tools changed. It takes 5 to 30
   minutes and costs $8 at most.
3. **Review.** You get a card with a link to the review page: the summary, every check and its log, every
   file and the full diff. Changes to safety-critical files are marked.
4. **Ship.** You approve that exact diff, identified by its hash. A separate service, the shipper, checks
   the hash, runs the checks again on a clean copy, deploys, and waits for Mormo to be healthy. If it
   isn't, the previous version comes back. If it is, the change is pushed to GitHub, tagged with its version.

"Revert #3" makes a normal `git revert` that goes through the same steps, and so does the weekly
[package update](host.md#updates), which npm makes without a model and which ships by itself when it's routine. A new major version of a package
or of Node is installed first, then a model adapts the code to it. You approve that one like any other.

Every self-edit is a [release](development.md#releases): the builder gives it a version and a changelog section, in
the diff you approve.

## Who can do what

| Part | Runs as | Can | Can't |
|---|---|---|---|
| Mormo | `mormo` | Queue an approved request, record your approval of a hash | Touch code or git |
| Builder | `mormo-builder` | Write a branch, logs and a diff | Deploy, push, or read Mormo's data, secrets or mail |
| Shipper | `root` | Deploy and push what you approved | Ship anything whose hash doesn't match |

The shipper treats the builder as hostile. Both refuse changes to `deploy/`, `scripts/`, `.github/`,
`src/selfedit.ts`, `src/tools/selfedit.ts` and `src/autoship.ts`, so a self-edit can't loosen these rules. Those files are changed
[by hand](development.md#deploying-by-hand). They also refuse binary files outside `design/`, and the
shipper refuses packages from outside the npm registry.

## When something goes wrong

- **A build fails:** Mormo says why and may propose a retry, twice at most for one request. If the tests
  also fail on `main` without the change, it proposes fixing `main` instead.
- **The review page of a failed build or ship** says why, and links the newest retry if there is one. If there isn't,
  it shows the diagnosis, or a Diagnose button that runs it. The button can only propose a retry. Retries are linked as
  they're queued; older ones are matched by title.
- **A self-edit you're done with** can be archived on its review page, if it failed or is ready and unshipped. That closes its
  open approvals, takes it out of the builds list and the counts, and stops it from shipping. The page, diff and logs stay,
  under "archived" in the list, and Unarchive undoes it. Mormo never archives one by itself.
- **A build is interrupted** by a ship or a restart: it goes back in the queue.
- **A ship is killed partway:** it's reported, and undone if it was deploying.
- **The push fails:** the change is live but GitHub doesn't have it. Everything else waits, and the push is
  retried every 15 minutes.
- **`main` moved since the build:** the change can't ship and has to be rebuilt.

"What's happening with that build?" shows the current step, how long it's taken and anything that's stuck.

## Repairs

Mormo can propose one of these, and it runs once you approve:

| Repair | What it does |
|---|---|
| Run the queue | Starts the builder, which retries a failed push and builds what's waiting |
| Restart the running build | Starts it over. What it has spent is lost. |
| Give up on the running build | Stops it and marks it failed. Its logs are kept. |
| Restart the research worker | A trial that was running starts again |
| Start an approved ship | For one that was approved but never started |

Mormo can only name a repair. A root-owned script, `deploy/selfedit/repair.sh`, holds the list and checks
each request again. Nothing on it stops a ship, rolls back, or restarts Mormo or the server. Mormo can also
read the last 100 lines of the builder's, shipper's and research worker's logs, without asking.

On the server you can do the same by hand:

    systemctl status mormo-builder mormo-shipper mormo-research
    sudo journalctl -u mormo-builder -n 100
    sudo systemctl start --no-block mormo-builder     # run the queue

## Installing it

As root, on a server where Mormo already runs. Set the repository at the top of the script first:

    sudo bash /opt/mormo/deploy/selfedit/setup.sh

It creates the users and services, and prints a deploy key to add to the GitHub repository. After that,
`scripts/deploy.sh` keeps the scripts and units current. Run it again only after changing `setup.sh`, and not
while something is building or shipping.

The code: `deploy/selfedit/` (builder, shipper, repairs; `project.sh` has the paths, commands and limits), `src/selfedit.ts`, `src/shipqueue.ts` (one ship at
a time), `src/diagnose.ts` (why a build failed), `src/archive.ts` (archiving), `src/pipeline.ts` (what's running) and `src/changes.ts` (the
review page).
