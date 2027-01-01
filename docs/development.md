# Development

Node 22.13 or later. The server runs the major that `mormo.node` in `package.json` names.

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
| `src/` | TypeScript | The service: channels, agent, tools, scheduler, private web app ([its parts](app.md#working-on-it)) |
| `cli/` | Go | `mormo`, a command-line client for the server it runs on |
| `src/relay/` | TypeScript | iMessage relay that runs on a Mac |
| `deploy/selfedit/` | Bash, systemd | The builder and shipper for Mormo's own code and for [apps](apps.md) |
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
- Push within 15 minutes of deploying. Mormo starts no update builds until then, since they'd be from the old `main`.
- Once Mormo is healthy, it also installs the self-edit pipeline's scripts and the [host updater](host.md#updates).

To go back later, on the server:

    sudo mormo-snapshot list
    sudo mormo-snapshot rollback NAME      # that release, with today's data
    sudo mormo-snapshot restore-db NAME    # that database too

Snapshots are cleaned up every day by the [host updater](host.md#updates), or on each deploy where that isn't set up.
After 14 days a snapshot's database, documents and secrets are deleted. The newest five keep their app code, so
`rollback` still works on them. For older data, use a [nightly backup](setup.md#7-backups).
`sudo mormo-snapshot prune --dry-run` says what would go.

## Releases

Everything that runs has a version, a section in [CHANGELOG.md](../CHANGELOG.md) and a git tag. Versions are
`0.MINOR.PATCH`: a minor when "Unreleased" has something Added, Changed, Deprecated or Removed, a patch for fixes
and internal work. `deploy/selfedit/release.mjs` works it out from those headings.

- **Self-edits:** the builder does it in the same commit, and the shipper pushes the tag with it.
- **By hand:** commit your work, then

      scripts/release.sh "What it is"          # version, changelog, commit and tag
      scripts/deploy.sh                        # refuses a commit without its own version
      git push --atomic origin main vX.Y.Z

`MORMO_UNRELEASED=1` lets `deploy.sh` try something out first. A revert is a new version too, and the reverted
change's changelog line stays.

## Scripts

Scripts that reach the server need `MORMO_HOST`, the ssh host Mormo runs on.

| Script | What it does |
|---|---|
| `scripts/setup-host.sh` | One-time host setup: Node and the `mormo` user (`--signal` adds the deprecated signal-cli) |
| `scripts/release.sh` | Give a change made by hand its version |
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
