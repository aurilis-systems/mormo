<p align="center"><img src="design/logo/mormo-logo.svg" width="160" alt="Mormo"></p>

# Pasiphae Mormo

**A self-healing app builder with a human in the loop.**

Mormo changes its own code when you ask in chat, recovers when a build or a ship goes wrong, and
ships nothing you haven't approved. It is also a private personal agent that lives on ganymede:
you reach it over Signal, over iMessage through a relay on a Mac mini
([docs/imessage.md](docs/imessage.md)), and in a chat window in pasiphae-dash. Claude does the
thinking. Mormo holds the keys and decides what is allowed.

## Self-building

- You ask for a change in chat. Mormo writes a brief (`code_change_request`), and once you approve
  it, a sandboxed builder (Claude Code, as its own user) makes the change as one commit on a branch.
- The builder runs typecheck, tests and the behaviour suite. Mormo then sends you the summary, the
  check results and a private link to the diff.
- `code_changes` lists recent self-edits with their status, build results and logs, and each one
  has a review page linked to its history.

## Self-healing

- A build that failed, or went stale because main moved, is rebuilt on current main when you ask.
  The shipper refuses a build whose base isn't current main.
- Before deploying, the shipper runs typecheck, tests and the build again on a clean export, as a
  separate sandboxed user. After deploying it checks that Mormo is healthy. If it isn't healthy
  within about two minutes, the shipper restores the previous release and reports "rolled back".
- `code_revert` undoes any shipped change: the builder reverts that exact commit with git (no
  model, no cost), runs the checks, and the revert ships like any other change.
- Fleet checks every 5 minutes and health alerts (the service, API spend, host updates, the
  watcher) catch breakage and tell you.

## Human in the loop

- Nothing ships without you. You approve the brief before the build, then the exact diff (by its
  hash) before shipping. The shipper hashes the diff again and refuses one that doesn't match.
- Every action that reaches the world (mail, calendar changes, publishing, Safe transfers,
  bookings, revealing or deleting secrets) is sent to you with a code and runs only after you reply
  `yes CODE`. Codes are matched in code, never by the model. A separate legal check runs on top
  and can block a request or make an action ask. Details: [docs/approvals.md](docs/approvals.md).
- The activity log keeps every approval's outcome for audit, and the ops page (a signed private
  link) shows what Mormo is doing right now.

## Architecture

```text
you ⇄ Signal (E2E) ⇄ signal-cli (loopback) ⇄ mormo ⇄ Claude API
      iMessage ⇄ Mac mini relay (tailnet) ⇗       ├─ Google Workspace (work mail + calendar)
      pasiphae-dash chat (signed, tailnet) ⇗      ├─ Proton Bridge IMAP/SMTP (personal mail, loopback)
                                                  ├─ Erigon (ganymede's own Ethereum node)
                                                  ├─ vault: markdown docs, git + Syncthing to the Mac
                                                  ├─ self-edit builder and shipper (separate users)
                                                  └─ pages on the tailnet (mormo.pasiphae.io)
```

The full picture, with trust boundaries and the self-edit pipeline, is in
[docs/architecture.md](docs/architecture.md).

## What it does as a personal assistant

It handles reminders, email, calendar, documents, travel, research and money questions, and it
alerts you when something matters.

- **Asks:** "remind me Friday 9am to call the bank", "what did I miss today?",
  "draft a reply saying Tuesday works", "find the Comcast bill from October".
- **Tells you unprompted:** reminders, urgent or important new mail (only urgent during quiet hours),
  emailed invites and travel bookings, flight-day check-in and status, the briefs your standing tasks
  publish, and a weekly review on Sunday.
- **Asks before acting:** anything that reaches other people, spends money, goes public or changes
  Mormo itself is sent to you with a code, and runs only after you reply `yes CODE`.
- **Standing tasks:** "every Monday, check flight prices to Lisbon" runs on a schedule, or when mail
  from given senders arrives, in its own conversation, and texts you only when there's news.
  On-chain watches (a tx confirming, Aave health, a price crossing) are checked in code.
- **Alerts:** one pipeline for wallets and Safes, prices and depegs, security mail, Signal safety
  numbers, Mormo's own health and API spend. Urgent alerts repeat until you `ack`; critical ones
  also page your phone through Pushover.
- **Fleet:** ganymede, Mormo, the Ethereum node, butterbooties.online and Jovitrack are checked
  every 5 minutes in code, without the model. Each result (up, degraded, down or unknown, with
  latency and details) is kept on the server. Ask "is ganymede ok?" or "was anything down
  overnight?" for current status plus uptime % and outage windows. The morning brief has a Fleet
  line. A target that goes down sends a notify, which turns urgent after 10 minutes, and its
  recovery is sent once. ganymede and Mormo, and the node and Jovitrack while their own health
  alert is open, are left to the alerts that already cover them.
- **Money:** portfolio questions go to Jovitrack's read-only tools. Other on-chain lookups read from
  ganymede's own Erigon node. Coinbase is read-only. Safe transfers are prepared as Callisto
  proposals; Mormo holds no keys and signs nothing.
- **Travel:** flight search (Google Flights data) with airline booking links, hotel search, and
  hotel booking through Nuitee behind approval with a spend cap in code. Booking confirmations
  in email go onto the calendar.
- **Docs:** a vault of markdown files, synced to the Mac and kept in git, that both of you can edit.
- **Reports:** weather, flights, news and price charts as private pages in one shared look
  (`report_publish`), with a home page and a reports archive. Greenbar, terminal or receipt
  printout images on request; news wires come from the outlets' own feeds.
- **Links and sites:** long answers become private tailnet pages. Public pages go to
  share.pasiphae.io, and small interactive sites go to a tailnet preview first, then public.
- **Brief pages:** morning and evening briefs can be published as styled private pages
  (`brief_publish`, a signed tailnet link on mormo.pasiphae.io), all kept in a private archive
  that pages and filters by kind. No scripts or external loads; no approval needed.
- **Secret store:** card, passport and door-code values go in and out through one-time tailnet
  links. The model sees labels, never values.
- **Voice notes:** they're transcribed on ganymede with whisper.cpp, so audio never leaves the
  host.
- **Modes:** standard (Sonnet, consulting Opus on hard turns), smart (Opus) or fast (Opus, fast
  output), switched from the chat. Smart and fast lapse back after a day.
- **Activity log:** every approval's outcome (done, failed, denied, expired) is kept on the server
  with a one-line summary and links to what it made. Ask "what did we do last week?", or open the
  private activity page on mormo.pasiphae.io, which pages, searches and filters by type, outcome
  and date (match all or any), all in a bookmarkable link. No codes or secret values are stored.
- **Commands:** `/status`, `/pending`, `/new`, `/weekly`, `/backup`, `/testpage`, `/help`.

**What you can ask:** see [docs/GUIDE.md](docs/GUIDE.md), with example messages for every feature.

## Security model

Details are in [DESIGN.md](DESIGN.md). In short:

- Only messages from your Signal identity (or the paired iMessage handle and dash key) reach the
  agent. Groups and unknown senders are dropped and recorded in the audit log, and signal-cli never
  auto-trusts a changed safety number.
- Email, calendar and web content are treated as hostile. They are fenced off as untrusted data, and
  the triage model that reads new mail has no tools.
- Approvals are matched in code, not by the model, so an injected email can't approve its own
  payload. Some tools skip approval only while no private data has entered the conversation.
- Sensitive values (secret store, traveller profile) are read by code, never shown to the model.
- No public ports for Mormo. signal-cli and Proton Bridge bind to loopback, and pages bind to the
  tailnet address. Everything runs as a locked-down `mormo` user under systemd.
- Self-edits are built and shipped by separate users. Mormo can only queue a request and record your
  approval of a diff's hash.

## Run it

```sh
npm ci
npm run typecheck
npm test
npm run console          # local REPL; needs ANTHROPIC_API_KEY and ~/.mormo/config.toml
scripts/deploy.sh        # build, ship to ganymede, restart
scripts/eval.sh          # behaviour tests: scripted conversations against the real model (~$1.20)
```

The behaviour tests (`src/eval/scenarios.ts`) each come from a real past failure: losing track
of an alert it just sent, obeying instructions in an email, calling an unapproved send "sent",
misreading time zones, and so on. Each check looks at what Mormo actually did (tool calls, codes
requested, side effects), with fake mail and calendar. Run them after prompt or model changes;
`scripts/eval.sh <name> --runs 3` repeats one to catch flakiness.

## Docs

- [docs/GUIDE.md](docs/GUIDE.md): what you can ask, feature by feature.
- [docs/architecture.md](docs/architecture.md): diagrams of the service, its loops, storage,
  integrations, web surfaces, approvals, trust boundaries and the self-edit pipeline.
- [DESIGN.md](DESIGN.md): decisions, trust boundaries, approvals, self-edits.
- [docs/setup.md](docs/setup.md): first-time setup on ganymede (Signal, accounts, keys, vault, backups).
- [docs/imessage.md](docs/imessage.md): the iMessage relay on the Mac mini.
- [docs/ganymede.md](docs/ganymede.md): the host's security posture and updates.
- [FEATURES.md](FEATURES.md): what's done and what's planned.

## Logo

The logo is a dot-matrix M on greenbar paper with an orange cursor, in `design/logo/`.
`design/logo/gen.py` makes the PNGs, favicons and the Signal avatar from the same drawing.

<img src="design/logo.png" width="48" alt="Previous Mormo logo" align="left">

The previous logo stays at `design/logo.png` (and `design/logo.svg`) for reference. Nothing uses it
any more.
<br clear="left">
