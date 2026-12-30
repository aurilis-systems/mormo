<p align="center"><img src="design/logo/mormo-logo.svg" width="160" alt="Mormo"></p>

# Mormo

**A self-healing app builder with a human in the loop.**

Mormo runs configured as you choose: on your own server, ours, someone else's, or locally. It looks
after your digital life, and builds what it's missing. It keeps its own memory, holds the keys, and
watches your mail, money and machines around the clock. When you need something it can't do, ask: it
writes the code, shows you the exact change, and ships it once you say yes.

The AI model does the thinking, but Mormo decides what's allowed, with your guidance and
configuration. The model is meant to be replaceable. Your data, rules and approvals stay put.

> **Prototype.** Mormo is in daily use by one owner and was built around their setup. Some domains,
> wallet names and personal defaults are still in the code. Anyone can run it locally; running it
> as a full server install takes editing. [Making that easy](docs/generalization-plan.md) is planned.
> There is no hosted version yet, and the main conversation runs only on Claude for now.

| Part | Language | What it is |
|---|---|---|
| `src/` | TypeScript | The service: channels, agent, tools, scheduler, private web app |
| `cli/` | Go | `mormo`, a command-line client for the server it runs on |
| `src/relay/` | TypeScript | iMessage relay that runs on a Mac |
| `deploy/selfedit/` | Bash, systemd | The builder and shipper that change Mormo's code |
| `chat/` | TypeScript | A demo of a separate end-to-end encrypted chat app; not in use |

## Run it

You need Node 22.13 or later and an Anthropic API key. This runs Mormo in your terminal, with no
phone number, server or accounts:

    npm ci
    mkdir -p ~/.mormo
    printf '[channel]\nkind = "console"\n' > ~/.mormo/config.toml
    export ANTHROPIC_API_KEY=...
    npm run console

Type to talk to it. `/help` lists the commands. State lives in `~/.mormo` (or `$MORMO_HOME`).
Notes, reminders, standing tasks and web research work straight away. Everything else appears as
you configure it, and Mormo tells you when you ask for something that isn't set up.

## On a server

The full install is a Debian x86-64 host with systemd and [Tailscale](https://tailscale.com), and
Caddy in front for TLS. It needs a Signal number of its own, or an Apple ID and a Mac for iMessage.

    export MORMO_HOST=my-server                               # an ssh host you can sudo on
    ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-host.sh  # Node, signal-cli, the mormo user
    scripts/deploy.sh                                         # test, build, copy, restart

The first deploy installs Mormo but doesn't start it, because it has no configuration yet.
[docs/setup.md](docs/setup.md) covers the rest: the Signal number, the API key, accounts, the app,
and backups. Later deploys take a snapshot first and go back to it if the new release isn't healthy.

You can then reach Mormo from:

- **Signal or iMessage**: text, voice notes, photos, PDFs;
- **the app**: a private web app you can install on a phone, with chat, push notifications and
  approvals by passkey;
- **the command line** on the server: `mormo chat`, `mormo status` ([cli/README.md](cli/README.md)).

The app and private pages answer only on your tailnet.

## Configure it

Everything is in one TOML file, `config.toml` in `~/.mormo`, or in `/var/lib/mormo` on a server
(`$MORMO_CONFIG` overrides the path). Start from [`config.example.toml`](config.example.toml).
Mormo checks the file when it starts and refuses to run if it is wrong. Restart it after a change.

| To set | Use |
|---|---|
| Where you talk to it | `[channel]`, `[signal]`, `[imessage]` |
| Your time zone, and what it should know about you | `[owner]`, `owner_context` |
| Models and effort | `model`, `advisor_model`, `smart_model`, `triage_model`, `effort` |
| Mail and calendars | `[[google]]`, `[[imap]]`, `[[ics]]` |
| The app's address | `[pages]` |
| Quiet hours and mail checks | `[triage]` |
| Backups and phone paging | `[backup]`, `[pushover]` |

Secrets never go in the file. The API key is an environment variable (`/etc/mormo/env` on a
server); every other key is a file of its own under `secrets/` that only Mormo's user can read.
[docs/configuration.md](docs/configuration.md) lists every section, its defaults and its key files.

## What it does today

- **Conversation** that survives restarts and starts afresh, with a recap, when it gets long or old.
  Three modes: `standard`, `smart` and `fast`.
- **Mail:** search, read, draft, archive, and send with your approval. New mail is sorted every few
  minutes and you hear only about what matters. It tracks the replies you owe and are owed.
- **Calendar:** reads and edits yours, and picks up invites and travel bookings from mail.
- **Standing tasks and reminders:** "every Monday, check flight prices and tell me if any are under
  $500". A run with nothing to report says nothing.
- **Documents:** a folder of markdown, kept in git and synced to your computer.
- **Files you send:** photos and PDFs are kept on your server until you ask Mormo to delete them.
- **Pages:** briefs, reports and long answers as private web pages, and public ones on request.
- **Research and travel:** web search, news, weather, flights and hotels.
- **Money, mostly read-only:** Ethereum wallets, Safes, prices, Coinbase balances and a trade ledger.
  It can prepare a Safe transfer, but you sign it elsewhere. An optional trading bot, off by
  default, has its own wallet and hard limits.
- **Alerts** at four levels, from "mention it in the brief" to "page my phone until I answer", for
  mail, wallets, server health and API spend.
- **Secrets** such as cards and door codes, saved and shown through one-time links. The model sees
  only their labels.
- **Self-edits:** changes to its own code, built and shipped with your approval.

[docs/GUIDE.md](docs/GUIDE.md) has example messages for all of it, and
[docs/tools.md](docs/tools.md) lists every tool.

## How it stays safe

- **Approvals are checked by code, not the model.** An action that needs your OK is stored, shown to
  you with a code, and run exactly as shown when you reply `yes CODE` or use your passkey in the app.
  The model never sees the code. [docs/approvals.md](docs/approvals.md) says what asks and what doesn't.
- **Outside text is data.** Mail, web pages and calendar text reach the model marked as untrusted, and
  the call that sorts new mail has no tools at all.
- **Small keys.** Each integration gets the narrowest access that works. Mormo holds no keys to your
  own wallets.
- **Builder and shipper don't trust each other.** The builder can't deploy. The shipper re-checks the
  diff you approved before it ships.

What goes to Anthropic: your messages, and whatever Mormo looks up to answer them, mail included.
Voice notes are transcribed on your server, but their text is sent like any message.
[docs/anthropic-integration.md](docs/anthropic-integration.md) has the detail.

## What's planned

This is a direction, not a schedule.

- **The app first.** Make the app the main way in, with Signal and iMessage optional, so an install
  needs no phone number.
- **Any model.** Let another vendor's model, or a local one, take over without losing data or
  changing how Mormo behaves.
- **Anyone's server.** Move the remaining personal defaults into configuration and add a guided setup.
- **Follow-through.** Mormo already records what it promised to do later. Next it raises those things
  itself when they become actionable.
- **Sturdier self-edits.** Builds that rebase themselves, and ships that wait for a running build.

[docs/roadmap.md](docs/roadmap.md) says what is done and left in each, and
[ISSUES.md](ISSUES.md) is the list of open problems; new issues go there.

## Develop

    npm run typecheck
    npm test
    npm run dev            # from source, with the channel in your config

[docs/development.md](docs/development.md) covers the behaviour suite, the scripts, and how changes
ship. [docs/architecture.md](docs/architecture.md) has diagrams, [docs/DESIGN.md](docs/DESIGN.md)
the reasons behind them, and [docs/](docs/README.md) the index of everything else.
