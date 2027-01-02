# Docs

New here? The [README](../README.md) says what Mormo is, and the [roadmap](roadmap.md#where-this-is-going) where it's going.

## Using Mormo

- [Guide](GUIDE.md): what you can ask, with example messages.
- [The app](app.md): chat, inbox, ops, files, notifications, clearing history, and how to work on it.
- [Approvals](approvals.md): what needs your OK, and how approving works.
- [Tools](tools.md): every tool the model can call, by area.
- [The `mormo` command](../cli/README.md): talking to Mormo from the server.

## Running it

- [Setup](setup.md): from an empty server to a working Mormo, with Debian, Tailscale and Caddy.
- [Ways to run it](deployments.md): what it really needs, other networks and proxies, and what isn't flexible yet.
- [Configuration](configuration.md): every section of `config.toml`.
- [The host](host.md): the server's hardening and automatic updates.
- [iMessage](imessage.md), [voice notes](voice.md), and [Signal](signal.md) (deprecated, and how to turn it off).
- [Its own search](own-search.md): where answers come from, and the data it keeps.
- Optional parts: [research jobs and trials](research-runner.md), [torrents](magnet-fetch.md),
  [the astronomy picture page](apod.md), [the separate chat app](chat-app-run.md).

## How it works

- [Design](DESIGN.md): the main decisions and the reasons for them.
- [Architecture](architecture.md): diagrams of the whole system.
- [Security](security.md): who and what is trusted, and what protects your data and money.
- [Models](models.md): every use of Claude, what it sends, what it costs, and what happens in an outage.
- [Legal check](legal-check.md): the check that runs before actions in the world.
- [Self-edits](self-edits.md): how Mormo changes its own code.
- [Apps](apps.md): other repositories it can build and ship the same way, with
  [an example from start to finish](apps-guide.md).

## Working on it

- [Development](development.md): commands, tests, deploying and releases.
- [Style guide](style-guide.md) and [design system](design-system.md): how pages read and look.
- [Roadmap](roadmap.md), with the longer plans in `plans/`, and [open issues](../ISSUES.md).
- [License](../LICENSE), [copyright notice](../NOTICE) and [third-party notices](../NOTICES.md).
- [Archive](archive/README.md): finished audits and older versions, kept for their reasoning.
