# Apps

Mormo can build and ship other repositories the way it ships itself: you approve the request, a sandboxed builder
makes the change and runs the checks, you approve the exact diff, and it ships. "In the shop app, show late orders
first" is enough. Each app is set up by hand first, and nothing Mormo or a build does can change that setup.

It's the same pipeline as [self-edits](self-edits.md), so that page explains the steps. This one covers what's
different.

[The example](apps-guide.md) goes through it with a small order list, and shows definitions for other kinds of project.

## Kept apart

An app that's broken into, or a build of one that turns hostile, must not be a way into Mormo or another app.

- **Three users per app:** one builds, one checks again before a ship, one runs it. Each app has its own
  folders, queue, GitHub key and service, and sees no one else's.
- **No network:** a build can reach the public package registries and the model, through a gateway, and nothing
  else: not the internet, the tailnet or this server's other services. The gateway adds the API key itself, so no
  build ever has it.
- **The running app has no network at all.** Requests come in through a socket file that only root and Mormo's
  group can open.
- **Its rules are outside its repository,** in a file only root can write. Changes to `.github/`, `.claude/`,
  `.mcp.json`, `.npmrc`, `.gitattributes` and `.gitmodules` are always refused, and binary files unless you say
  where they may go.
- **Its own line:** an app's builds and ships never hold up Mormo's, or another app's.

## Setting one up

As root, on a server with the [self-edit pipeline](self-edits.md#installing-it). Write `/etc/mormo-apps/shop.json`; the
file's name is the app's name, 2 to 16 of `a-z`, `0-9` and `-`:

```json
{
  "title": "Shop",
  "about": "Orders for a small bakery. Used by two people on their phones.",
  "repo": "git@github.com:owner/shop.git",
  "test": "npm test",
  "ship": "service",
  "start": "node dist/main.js"
}
```

Then run this. The first time, it prints a deploy key to add to the GitHub repository, and you run it again:

    sudo bash /opt/mormo/deploy/selfedit/add-app.sh shop

`add-app.sh shop off` stops the app and its builds, and keeps its files and data.

| Field | What it is |
|---|---|
| `title`, `repo`, `test`, `ship` | Needed. `repo` can also be the path of a bare repository on the server. |
| `about` | A line or two for the builder: what the app is and who uses it |
| `ship` | `push`: a change goes to the repository, and that's all. `service`: it also runs here. |
| `start`, `health` | For a service: the command that runs it, and the path that answers when it's healthy (`/healthz`) |
| `install`, `typecheck`, `build` | Commands. Without `install`, `npm ci` with install scripts off, if there's a lockfile. |
| `branch` | `main` unless you say |
| `versions` | `false` for no version and changelog entry on each change. Otherwise the repository needs a `CHANGELOG.md` with `## Unreleased`, and a version in `package.json` or a file called `VERSION`. |
| `protected`, `binaries` | More paths a build may not touch, and folders that may hold binary files |
| `budget` | Dollars one build may spend: 8 unless you say, 25 at most |

A mistake in the file stops every build of that app, with the reason. It can use what's on the server: Node, and Python
without packages of its own. Anything else needs more work first.

## What a service can count on

- It listens on `HOST` and `PORT`, and keeps what it stores in `DATA_DIR`. The rest of the disk is read-only.
- Its settings and keys go in `/etc/mormo-app-env/<name>`, as `NAME=value` lines, never in the repository.
- A release that isn't healthy within two minutes is replaced by the one before. Its data stays as it is, so
  a change to stored data has to work for both versions. The builder is told so.
- Its log: `sudo journalctl -u mormo-app@<name>`.

## Not yet

There's no public address, no way for an app to call other services, no backup of its data, no regular updates, and
no approvals by anyone but Mormo's owner. [Repairs](self-edits.md#repairs) are for Mormo's own builds. The order is in the
[roadmap](roadmap.md#where-this-is-going).

The code: `deploy/selfedit/project.sh` (what differs between projects), `egress.mjs` (the gateway), `verify-app.sh`,
`add-app.sh` and the `mormo-app*` units beside them, and `SelfEdit.projects` in `src/selfedit.ts`.
