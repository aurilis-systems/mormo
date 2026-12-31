# Development

Node 22.13 or later. The server runs Node 24.

    npm ci
    npm run typecheck      # src/ and chat/
    npm test               # no network or API key needed
    npm run console        # talk to it in the terminal
    npm run dev            # from source, with the channel in your config
    npm run build          # compile to dist/
    npm start              # run the compiled service

The [README](../README.md#try-it) has the smallest config for console mode. To keep test state apart from your
own, set `MORMO_HOME` to an empty folder that has a `config.toml` in it.

The command-line client is Go: `make test` and `make vet` in `cli/`.

| Part | Language | What it is |
|---|---|---|
| `src/` | TypeScript | The service: channels, agent, tools, scheduler, private web app |
| `cli/` | Go | `mormo`, a command-line client for the server it runs on |
| `src/relay/` | TypeScript | iMessage relay that runs on a Mac |
| `deploy/selfedit/` | Bash, systemd | The builder and shipper that change Mormo's code |
| `chat/` | TypeScript | A demo of a separate end-to-end encrypted chat app; not in use |

## Behaviour suite

`src/eval/scenarios.ts` holds scripted conversations that run against the real model and check what
Mormo does. A full run costs $1 to $2 (December 2026). Run it when you change the prompt, the
agent or a tool. A scenario that misses gets two more runs and passes only if both do; the ones
marked `strict` get no second chance.

    npm run build && npm run eval                  # locally, with ANTHROPIC_API_KEY
    npm run eval -- NAME --runs 3                  # one scenario, three times
    scripts/eval.sh NAME --runs 3                  # on the server

`MORMO_EVAL_MODEL` and `MORMO_EVAL_EFFORT` choose the model and effort (Sonnet 5.6 at medium by
default). Scenarios that read the
chain are skipped unless `MORMO_EVAL_RPC` points at an Ethereum node.

## Deploying by hand

Most changes ship as [self-edits](self-edits.md). By hand, `scripts/deploy.sh` runs the typecheck and tests, builds, takes a snapshot, deploys and restarts.
If Mormo isn't healthy it goes back to the snapshot and exits with an error.

- It refuses a checkout that is missing commits from `origin/main`, because self-edits land there.
- Deploying doesn't push, and pushing doesn't deploy.
- Don't deploy or push while a self-edit is building or shipping. A push makes the running build unshippable.
- It doesn't install `deploy/selfedit/`. After changing that, run its setup script on the server
  ([self-edits](self-edits.md#installing-it)).

To go back later, on the server:

    sudo mormo-snapshot list
    sudo mormo-snapshot rollback NAME      # that release, with today's data
    sudo mormo-snapshot restore-db NAME    # that database too

## Releases

Changes collect under "Unreleased" in [CHANGELOG.md](../CHANGELOG.md), and ship as they're ready. A
release gives a batch of them a number. Versions are `0.MINOR.PATCH`: a minor for new features or changes
you'd notice, a patch for fixes only. With no self-edit building or shipping:

    npm version 0.3.0 --no-git-tag-version     # package.json and the lockfile

Move the "Unreleased" lines under a heading with that version and date, dropping any for a change
that was reverted (a revert leaves its line behind), then commit, tag and push:

    git commit -am "Release 0.3.0"
    git tag -a v0.3.0 -m "Mormo 0.3.0"
    git push origin main v0.3.0

The running Mormo says the new number after its next deploy or ship.

## Scripts

Scripts that reach the server need `MORMO_HOST`, the ssh host Mormo runs on.

| Script | What it does |
|---|---|
| `scripts/setup-host.sh` | One-time host setup: Node and the `mormo` user (`--signal` adds the deprecated signal-cli) |
| `scripts/deploy.sh` | Deploy by hand |
| `scripts/setup-vault.sh` | The document folder and its sync |
| `scripts/setup-sites.sh` | Static sites, private and public |
| `scripts/setup-whisper.sh` | Voice-note transcription |
| `scripts/setup-relay.sh` | The iMessage relay, run on the Mac |
| `scripts/google-auth.ts` | Sign in to a Google account: `npm run auth:google` |
| `scripts/set-traveller.sh` | Enter traveller details without the model seeing them |
| `scripts/pair-dash.sh` | Pair a Mac running pasiphae-dash, a separate desktop client (deprecated) |
| `scripts/eval.sh` | Run the behaviour suite on the server |
| `scripts/restore-test.sh` | Prove the newest backup decrypts and is intact |
