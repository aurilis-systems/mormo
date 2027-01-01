# Example: an app from start to finish

Setting up a small order list, changing it by asking, and then how the same steps fit other kinds of project. The
rules and every setting are in [Apps](apps.md).

The example is in [`examples/orders/`](../examples/orders/server.js): one page and a small API over SQLite, with a test. Everything in it is
invented.

## 1. Start with a repository

Mormo changes a repository that already exists, so it needs a first commit, a test command that passes, and a
`CHANGELOG.md` with `## Unreleased`. Copy the example out of this repository and try it:

```sh
cp -R examples/orders ~/orders && cd ~/orders
npm test
npm start            # http://127.0.0.1:8080, Ctrl-C to stop
git init -b main && git add -A && git commit -m "First version"
```

Then push it to a new private GitHub repository.

Two files do a lot of the work later:

- **The tests** decide whether a change can ship. Cover what would hurt if it broke.
- **`CLAUDE.md`** is what the builder reads first. Put the app's own rules there, such as "stored data only grows".

## 2. Tell the server about it

On the server, write `/etc/mormo-apps/orders.json` ([`examples/orders.json`](../examples/orders.json), with your repository in it):

```json
{
  "title": "Orders",
  "about": "An order list for a small shop. Two people use it, mostly on their phones.",
  "repo": "git@github.com:owner/orders.git",
  "test": "npm test",
  "ship": "service",
  "start": "node server.js"
}
```

Then run this twice. The first run prints a deploy key: add it to the repository on GitHub, with write access. The second
finishes the setup.

    sudo bash /opt/mormo/deploy/selfedit/add-app.sh orders

The app isn't running yet. It starts with the first change you ship.

## 3. Ask for a change

Write to Mormo as you would about anything else:

> In the orders app, put late orders first and mark them "late". An order is late when its due date is before
> today. Keep the search working.

1. Mormo writes that up as a brief and shows you all of it. **You approve the brief.** The builder sees only the brief
   and the repository, not your conversation, so check that nothing is missing.
2. The builder makes the change and runs the tests, in its sandbox.
3. You get a summary, the checks and the diff. **You approve that exact diff.**
4. The tests run again on a clean copy. Then it's released, checked for health, and pushed with a version and a
   changelog entry. If it isn't healthy, the version before comes back.

A good request says what should be different, how you'd know it worked, and what to leave alone. One change at a time is
easier to check and to undo.

## 4. Look after it

| To | Do this |
|---|---|
| See what's happening | "how's the orders build going?", or ops → builds in the app |
| Find out why a build failed | "why did #231 fail?" |
| Undo something that shipped | "undo #231". It's built, checked and approved like any change. |
| Check that it's up, on the server | `sudo curl --unix-socket /run/mormo-apps/orders.sock http://app/healthz` |
| Read its log | `sudo journalctl -u mormo-app@orders` |
| Give it a setting or a key | A `NAME=value` line in `/etc/mormo-app-env/orders`, then `sudo systemctl restart mormo-app@orders` |
| Change how it's built or run | Edit `/etc/mormo-apps/orders.json`. The next build uses it. For a new `start`, restart the app too. |
| Stop it, keeping its data | `sudo bash /opt/mormo/deploy/selfedit/add-app.sh orders off` |

## Other kinds of project

Only the definition changes. Asking, approving and undoing stay the same.

**One that's hosted somewhere else.** A website, a library, or an app that already deploys when its `main` changes. Mormo
pushes the approved change and its part ends there. This is the easiest way to start with a repository you already have.

```json
{
  "title": "Website",
  "repo": "git@github.com:owner/website.git",
  "test": "npm test",
  "build": "npm run build",
  "versions": false,
  "binaries": ["public/images/"],
  "ship": "push"
}
```

**A TypeScript service.** The release is what's left after the build, without the packages only the checks needed.

```json
{
  "title": "Bookings",
  "about": "Appointments for a repair shop.",
  "repo": "git@github.com:owner/bookings.git",
  "typecheck": "npm run typecheck",
  "test": "npm test",
  "build": "npm run build",
  "ship": "service",
  "start": "node dist/main.js",
  "health": "/up",
  "budget": 12
}
```

**Python, with nothing but its standard library.** The version goes in a file called `VERSION`.

```json
{
  "title": "Price List",
  "repo": "git@github.com:owner/prices.git",
  "test": "python3 -m unittest",
  "ship": "service",
  "start": "python3 app.py"
}
```

**One part of a bigger repository.** Work on a branch of its own, in one folder, with paths no build may touch.

```json
{
  "title": "Shop Admin",
  "about": "Only the admin folder is ours to change.",
  "repo": "git@github.com:owner/shop.git",
  "branch": "admin",
  "install": "cd admin && npm ci --ignore-scripts",
  "test": "cd admin && npm test",
  "protected": ["api/", "payments/", "package.json"],
  "versions": false,
  "ship": "push"
}
```

## Before anyone else uses one

Apps are new, and some things a real customer needs [aren't built yet](apps.md#not-yet). For this example, that means:

- It has no address, so you can only reach it from the server. It also has no sign-in, and needs one before it gets an
  address.
- Its orders aren't backed up.
- It can't call other services, so it can search orders but can't answer questions in plain English.
