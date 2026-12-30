<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/mormo-wordmark-white.png">
    <img src="design/mormo-wordmark-black.png" width="420" alt="Mormo">
  </picture>
</p>

**A self-healing app builder with a human in the loop.**

Mormo runs configured as you choose: on your own server, ours, someone else's, or locally. It looks
after your digital life, and builds what it's missing. It keeps its own memory, holds the keys, and
watches your mail, money and machines around the clock. When you need something it can't do, ask: it
writes the code, shows you the exact change, and ships it once you say yes.

The AI model does the thinking, but Mormo decides what's allowed, with your guidance and
configuration. The model is meant to be replaceable. Your data, rules and approvals stay put.

**Models.** Mormo runs only on Claude today. Bringing your own model, switching between models
automatically and pointing it at a local one are [in progress](docs/roadmap.md).

> **Prototype.** One person relies on Mormo every day, and the edges are still rough. It runs locally
> or on your own server. Some optional extras, such as public sites and the restore test, still have
> residual domains in them and need editing first ([the plan](docs/generalization-plan.md)).
> There is publically hosted version availible yet.

## Run it

You need Node 22.13 or later and an Anthropic API key. This runs Mormo in your terminal, with no
phone number, server or accounts:

    npm ci
    mkdir -p ~/.mormo
    printf '[channel]\nkind = "console"\n' > ~/.mormo/config.toml
    export ANTHROPIC_API_KEY=...
    npm run console

`/help` lists the commands. Notes, reminders, standing tasks and web research work straight away;
the rest appears as you configure it.

## On a server

You need Debian (x86-64), [Tailscale](https://tailscale.com), Caddy for TLS, and a Signal number of
Mormo's own, or an Apple ID and a Mac for iMessage.

    export MORMO_HOST=my-server                               # an ssh host you can sudo on
    ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-host.sh  # Node, signal-cli, the mormo user
    scripts/deploy.sh                                         # test, build, copy, restart

Then follow [docs/setup.md](docs/setup.md) for the configuration, accounts, app and backups. Later
deploys take a snapshot first, and go back to it if the new release isn't healthy.

Talk to it on **Signal or iMessage**, in **the app** (a private web app with chat, notifications and
passkey approvals), or from **the command line** ([cli/README.md](cli/README.md)). The app and
private pages answer only on your tailnet.

## Configure it

One file, `config.toml`, sets everything: channels, models, accounts, quiet hours, alerts and
backups. It lives in `~/.mormo`, or `/var/lib/mormo` on a server. Start from
[`config.example.toml`](config.example.toml), and restart Mormo after a change; it won't start on a
file with mistakes. Keys stay out of it, in files only Mormo's user can read.
[docs/configuration.md](docs/configuration.md) lists every setting.

## What it does

- **Mail and calendar:** sorts new mail and tells you only what matters, tracks replies owed, drafts,
  and picks up invites and bookings. Sending needs your approval.
- **Tasks and reminders:** "every Monday, check flight prices and tell me if any are under $500".
- **Documents and files:** a markdown folder synced to your computer, and the photos and PDFs you
  send, kept until you delete them.
- **Pages:** briefs, reports and long answers as private web pages, or public ones when you ask.
- **Research and travel:** web, news, weather, flights and hotels.
- **Money, mostly read-only:** wallets, Safes, prices, balances and a trade ledger. It can prepare a
  Safe transfer for you to sign. An optional trading bot, off by default, has its own wallet and hard
  limits.
- **Alerts:** from "mention it in the brief" to "page me until I answer".
- **Secrets:** cards and door codes, through one-time links. The model sees only their labels.
- **Self-edits:** changes to its own code, shipped with your approval.

[docs/GUIDE.md](docs/GUIDE.md) has example messages, and [docs/tools.md](docs/tools.md) every tool.

## How it stays safe

- **Code checks approvals, not the model.** You see exactly what will run, and it runs only when you
  reply `yes CODE` or use your passkey. The model never sees the code.
  [docs/approvals.md](docs/approvals.md) says what asks.
- **Outside text is data.** Mail, web pages and calendar text are marked untrusted, and the call that
  sorts new mail has no tools.
- **Small keys.** Each integration gets the least access that works. Mormo never holds the keys to
  your own wallets.
- **Builder and shipper are separate.** The builder can't deploy, and the shipper re-checks the diff
  you approved.

Your messages, and whatever Mormo looks up to answer them, mail included, go to Anthropic. Voice
notes are transcribed on your server and sent as text.
[docs/anthropic-integration.md](docs/anthropic-integration.md) has the detail.

## What's next

- **Any model:** your own choice of vendor, automatic switching, and local models, without losing
  data or changing how Mormo behaves.
- **The app first:** Signal and iMessage become optional, so an install needs no phone number.
- **Anyone's server:** no personal defaults in the code, and a guided setup.
- **Follow-through:** Mormo raises what it promised to do when the time comes.
- **Sturdier self-edits:** builds that keep up when the code moves under them.

[docs/roadmap.md](docs/roadmap.md) says what's done and left, and [ISSUES.md](ISSUES.md) lists open
problems; new issues go there.

## Develop

    npm run typecheck
    npm test
    npm run dev            # from source, with the channel in your config

[docs/development.md](docs/development.md) covers the behaviour suite and shipping,
[docs/architecture.md](docs/architecture.md) has diagrams, and [docs/README.md](docs/README.md)
indexes the rest.
