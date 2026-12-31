<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/mormo-wordmark-white.png">
    <img src="design/mormo-wordmark-black.png" width="420" alt="Mormo">
  </picture>
</p>

**A self-healing app builder with a human in the loop.**

Mormo is a personal agent that runs on your own server. It looks after your mail, calendar, money
and machines, remembers what matters, and keeps your keys. When you need something it can't do, ask:
it writes the code, shows you the exact change, and ships it once you say yes.

The AI model does the thinking. Mormo's own code decides what's allowed, and it asks you before
anything that reaches other people, spends money or changes Mormo itself.

> **Prototype.** One person relies on Mormo every day, and the edges are still rough. There is no
> hosted version yet. It runs only on Claude today; other models are
> [planned](docs/roadmap.md#any-model). Some optional extras, such as public sites and the restore
> test, still have the original owner's domains in them and need editing first
> ([the plan](docs/plans/generalization-plan.md)).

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

You need a Debian server (x86-64), [Tailscale](https://tailscale.com), Caddy for HTTPS, and a phone
number for Mormo's Signal account, or a Mac and an Apple ID for iMessage. [Setup](docs/setup.md)
goes through it step by step.

You then talk to Mormo in **the app** (a private web app with chat, notifications and passkey
approvals), on **Signal** or **iMessage**, or from the server's **[command line](cli/README.md)**.
The app and Mormo's private pages answer only on your tailnet, your private Tailscale network.

## What it does

- **Mail and calendar:** sorts new mail and tells you only what matters, tracks replies you owe,
  drafts, and picks up invites and bookings.
- **Tasks and reminders:** "every Monday, check flight prices and tell me if any are under $500".
- **Documents and pages:** a markdown folder synced to your computer, and briefs and reports as
  private web pages, or public ones when you ask.
- **Research and travel:** web, news, weather, flights and hotels.
- **Money, mostly read-only:** wallets, prices and positions. It prepares transfers, and you sign
  them in your own wallet.
- **Alerts:** from "mention it in the brief" to "page me until I answer".
- **Secrets:** cards and door codes, through one-time links. The model sees only their labels.
- **Self-edits:** changes to its own code, shipped with your approval.

[The guide](docs/GUIDE.md) has example messages for all of it.

## How it stays safe

- **Code checks approvals, not the model.** You see exactly what will run, and it runs only when you
  reply `yes CODE` or use your passkey. The model never sees the code.
- **Outside text is data.** Mail, web pages and calendar text are marked untrusted, and the call that
  sorts new mail has no tools.
- **Small keys.** Each integration gets the least access that works. Mormo never holds the keys to
  your own wallets.
- **Self-edits are built and shipped by separate users.** The builder can't deploy, and the shipper
  checks again the diff you approved.

Your messages, and whatever Mormo looks up to answer them, mail included, go to Anthropic. Voice notes
are transcribed on your server and sent as text. See [security](docs/security.md) and
[models](docs/models.md).

## More

- [All the docs](docs/README.md), and [how to work on Mormo](docs/development.md)
- [What changed](CHANGELOG.md), [what's planned](docs/roadmap.md) and [open issues](ISSUES.md)
