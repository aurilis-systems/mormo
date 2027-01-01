<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/mormo-wordmark-white.png">
    <img src="design/mormo-wordmark-black.png" width="420" alt="Mormo">
  </picture>
</p>

**A self-healing app builder with a human in the loop.**

The first app Mormo builds is itself. It runs on your own server and looks after your mail, calendar,
money and machines. When you need something it can't do, ask: it writes the code, tests it, and shows you
the exact change. Once you say yes, it ships, checks that it's healthy, and goes back to the last version
if it isn't.

It can rewrite itself, but not the pipeline that builds and ships it. **Next comes other software that works
the same way** ([where this is going](docs/roadmap.md#where-this-is-going)).

<p align="center">
  <img src="docs/images/inbox.png" width="31%" alt="The inbox: two requests waiting, each with Approve and Deny">
  <img src="docs/images/build.png" width="31%" alt="A self-edit's review page: its status, brief and summary">
  <img src="docs/images/ops.png" width="31%" alt="Ops: what needs attention, what's waiting on you, and what Mormo is doing now">
</p>
<p align="center"><sub>The app, with made-up data</sub></p>

> **Prototype.** One person relies on Mormo every day, and the edges are still rough. Today the only full
> app it builds and looks after is itself. There is no hosted version yet. It runs only on Claude; other
> models are [planned](docs/roadmap.md#any-model). It has only been run on one kind of setup, and some
> optional extras, such as public sites and the restore test, still have the original owner's domains in
> them and need editing first ([the plan](docs/plans/generalization-plan.md)).

## How it changes itself

1. **Something's missing.** You ask for it, or Mormo notices: an update is out, or a build failed.
2. **It can try things out.** New software can run in a [sandbox](docs/research-runner.md) first, away from your
   data.
3. **It builds.** A separate user with no access to your data or secrets writes the change and runs the tests.
4. **You decide.** You see every file, every check and the full diff, and approve that exact version.
5. **It ships.** Another separate service checks it all again on a clean copy, deploys it, and watches. If Mormo
   isn't healthy, the last version comes back.
6. **It learns why.** When a build fails, Mormo works out the likely cause and proposes a fix, twice at most.

For example, when a new long-term version of Node.js came out, Mormo built the move, tested itself on the old and the
new, and asked. One approval shipped it. Every change now gets a version number and a [changelog](CHANGELOG.md) entry.

Between mid-November and the end of December 2026 it built 216 changes to itself and shipped 103. The rest failed,
turned out not to be needed, or were never shipped. [Self-edits](docs/self-edits.md) has the details.

## Try it

You need Node 22.13 or later and an Anthropic API key. This runs Mormo in your terminal, with no
phone number, server or accounts:

    npm ci
    mkdir -p ~/.mormo
    printf '[channel]\nkind = "console"\n' > ~/.mormo/config.toml
    export ANTHROPIC_API_KEY=...
    npm run console

`/help` lists the commands. Notes, reminders, standing tasks and web research work straight away.
The rest appears as you [configure it](docs/configuration.md).

## Run it for real

You need a Linux machine that stays on, a private way to reach it, and a name with HTTPS. That can be a rented
server, a box at home or your own private cloud, on a VPN or your LAN, behind whichever proxy you like.

[Setup](docs/setup.md) goes step by step through the one combination that's in daily use: Debian, Tailscale and Caddy.
That's how it's run today, not how it has to be. [Ways to run it](docs/deployments.md) covers the others, and which
parts still expect that one.

You then talk to Mormo in **[the app](docs/app.md)** (a private web app with chat, an inbox for what needs
you, passkey approvals, and a live view of what Mormo is doing), or from the server's
**[command line](cli/README.md)**. **[iMessage](docs/imessage.md)** can sit beside it, through a Mac that stays on.
The app and Mormo's private pages answer only on your private network.

## What it does

- **Mail and calendar:** sorts new mail and tells you only what matters, tracks replies you owe,
  drafts, and picks up invites and bookings.
- **Tasks and reminders:** "every Monday, check flight prices and tell me if any are under $500".
- **Documents and pages:** a markdown folder synced to your computer, and briefs and reports as
  private web pages, or public ones when you ask.
- **Research:** the web through its own search and browser, company filings, news and weather, and a sandbox for
  trying out public software.
- **Travel:** flights, hotels and bookings.
- **Money, mostly read-only:** wallets, prices and positions. It prepares transfers, and you sign
  them in your own wallet.
- **Alerts:** from "mention it in the brief" to "page me until I answer".
- **Secrets:** cards and door codes, through one-time links. The model sees only their labels.
- **Small sites:** a game or a demo, private until you publish it.
- **Its own upkeep:** packages, Node.js, Claude models, map data and most of the server's software stay current by
  themselves. Each update is checked, and a bad one is undone ([how](docs/host.md#updates)).

[The guide](docs/GUIDE.md) has example messages for all of it.

## How it stays safe

- **Code checks approvals, not the model.** Mormo asks before anything that reaches other people, spends money,
  publishes, or changes its own code. You see exactly what will run, and it runs only when you use your passkey or
  reply `yes CODE`. The model never sees that code.
- **One exception, which you can turn off:** routine package updates ship without asking, once every check has passed
  and only version numbers changed.
- **Outside text is data.** Mail, web pages and calendar text are marked untrusted, and the call that
  sorts new mail has no tools.
- **Small keys.** Each integration gets the least access that works. Mormo never holds the keys to
  your own wallets.
- **Self-edits can't loosen their own rules.** The builder can't deploy, the shipper checks again the diff you
  approved, and both refuse changes to the pipeline itself.

Your messages, and whatever Mormo looks up to answer them, mail included, go to Anthropic. Voice notes
are transcribed on your server and sent as text. See [security](docs/security.md) and
[models](docs/models.md).

## More

- [All the docs](docs/README.md), and [how to work on Mormo](docs/development.md)
- [What changed](CHANGELOG.md), [what's planned](docs/roadmap.md) and [open issues](ISSUES.md)

## License

Mormo is licensed under the Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). It comes as is:
sections 7 and 8 of the license cover warranty and liability.

[NOTICES](NOTICES.md) lists the third-party software, keys and data it uses. [Security](docs/security.md) says what
protects you, and where [reporting a problem](docs/security.md#versions-and-reporting-a-problem) stands.
