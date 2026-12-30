<p align="center"><img src="design/logo/mormo-logo.svg" width="160" alt="Mormo"></p>

# Pasiphae Mormo [[PROTOTYPE]]

**A self-healing app builder with a human in the loop.**

Mormo changes its own code when you ask in chat, recovers when a build or a ship goes wrong, and
ships nothing you haven't approved. It is also a private personal agent that lives on the host:
you reach it over Signal, over iMessage through a relay on a Mac mini
([docs/imessage.md](docs/imessage.md)), and in a chat window in pasiphae-dash. Claude does the
thinking. Mormo holds the keys and decides what is allowed.

## What it is

A single-owner personal assistant running as a locked-down `mormo` user on the host, the owner's
server. Messages arrive over Signal (signal-cli on loopback), iMessage (the Mac mini relay) or the
pasiphae-dash chat. Only the owner's identity reaches the agent; groups and unknown senders are
dropped and logged. The Claude API does the reasoning through a fixed set of tools defined in
`src/tools/`. Secrets (API keys, the secret store, the traveller profile, wallet keys) are read by
code and never put in front of the model. Voice notes are transcribed on the host with
whisper.cpp.

Example messages for every feature are in [docs/GUIDE.md](docs/GUIDE.md).

## Features

Tool names are the ones in `src/tools/`. "Approval" means the action runs only after the owner
replies `yes CODE` (see [Safety model](#safety-model)).

- **Reminders and notes:** `reminder_create`, `reminder_list`, `reminder_cancel`, `note_save`,
  `note_list`, `note_delete`.
- **Files you send:** photos and PDFs are kept on the host until you ask Mormo to delete one
  (`file_list`, `file_delete`).
- **Mail:** search and read across Google Workspace (Gmail API) and Proton Mail (Proton Bridge,
  loopback IMAP) with `mail_search`, `mail_read`, `mail_attachment`. New mail is triaged every few
  minutes by a model with no tools (`triage_recent`); urgent and important mail is texted, and only
  urgent mail during quiet hours. Loose threads (replies owed, replies awaited) are tracked with
  `followups_list` and `followup_update`. Cleanup: `mail_archive`, `mail_archive_older_than`,
  `mail_undo_archive`. `mail_draft` writes a draft; `mail_send` needs approval.
- **Calendar and invites:** `calendar_list`, and `calendar_create`, `calendar_update`,
  `calendar_delete` (behind approval when the event has attendees or the change wasn't the owner's ask). Emailed invites are picked up and listed (`invites_list`),
  then added (`invite_add`) or dismissed (`invite_ignore`).
- **Vault docs:** a folder of markdown files on the host, kept in git and synced to the Mac with a
  tailnet-only Syncthing: `doc_create`, `doc_read`, `doc_edit`, `doc_list`, `doc_search`,
  `doc_history`.
- **Briefs:** standing tasks publish morning and evening briefs as styled private pages with
  `brief_publish`; `brief_list` and the signed `/briefs` archive page and filter them by kind. No
  scripts or external loads, no approval needed. The built-in 08:00 brief is off by default
  (`[brief]` in `config.example.toml`); standing brief tasks replace it.
- **Reports and pages:** `report_publish` renders weather, flights, news and chart reports in the
  plain look of the other private pages (`src/ui`), with a `/reports` archive and a `/home` page linking reports, briefs and the
  activity log. `page_publish` turns long answers into private tailnet pages; `file_publish` and
  `send_file` hand over files; `render_printout` makes greenbar, terminal or receipt images;
  `price_chart` and `asset_search` chart market data. Public pages go to share.pasiphae.io through
  `share_publish` (approval), with `share_versions`, `share_list`, `share_delete`.
- **News:** `news_headlines` from the outlets' own feeds, `news_feeds`, and `guardian_search`.
- **Weather:** `weather`.
- **Travel:** `travel_places`, `flight_search` (Google Flights data through SerpApi) and
  `flight_book_links` (booking happens on the airline's site). Hotels through Nuitee (LiteAPI):
  `hotel_search`, `hotel_details`, `hotel_quote`, `hotel_book` (approval, plus a per-booking USD
  cap checked in code), `hotel_bookings`, `hotel_cancel`. `traveller_profile` shows which traveller
  fields are filled, never their values. Booking confirmations in mail go onto the calendar
  (`bookings_list`, `booking_add`), and flight days get check-in and status messages.
- **Money:**
  - Jovitrack (read-only, on the tailnet) for portfolio questions: `portfolio_schema`,
    `portfolio_query`, `portfolio_price`, `portfolio_chain_state`.
  - The host's own Ethereum node (Erigon) for other on-chain reads: `eth_lookup`.
  - Watched wallets and Safes: `wallet_list`, `wallet_add`, `wallet_remove`, `wallet_expect`;
    prices and depegs with `market_prices`.
  - Safe transfers: `safe_propose` (approval) prepares a Callisto proposal envelope. Callisto
    re-verifies, simulates and collects owner signatures; Mormo holds no Safe keys and signs
    nothing.
  - Coinbase, read-only: `coinbase_balances`, `coinbase_deposit_address`.
  - Trading bot: a self-custody ETH/USDC bot from one hot wallet, with hard limits in code (daily
    loss stop, order cap, gas cap, fee check) and a kill switch. `bot_status`, and `bot_control`
    (everything except pause and kill needs approval). It ships idle.
- **Standing tasks and watches:** `task_create` runs a prompt on a schedule, or when mail from given
  senders arrives, in its own conversation, and texts only when there's news. `watch_create` checks
  on-chain conditions in code from the node (a tx confirming, Aave health, a balance change, a
  price crossing). `task_list`, `task_cancel`, `task_memory`.
- **Alerts:** one pipeline for wallets and Safes, prices and depegs, security mail, Signal safety
  numbers, sign-ins, Mormo's own health and API spend. Severities are `info` (recorded only),
  `notify` (texted; held during quiet hours), `urgent` (repeats until `ack`) and `critical` (also
  pages the phone through Pushover). An open alert re-sends only when its severity goes up.
  `alerts_recent`, `alert_ack`, `usage_report`.
- **Fleet status:** the host, Mormo, the Ethereum node, Jovitrack and any websites set under
  `[fleet]` are checked every few minutes in code, without the model, and each result is stored. `fleet_status`
  gives current state, uptime and outage windows. A target that goes down sends a notify that turns
  urgent if it stays down.
- **Torrent worker:** `magnet_fetch` queues a magnet link for a separate unprivileged worker in a
  network namespace whose only route out is a VPN; downloads pause if the tunnel drops. Finished
  content is scanned with ClamAV. `magnet_status`, `magnet_list`, `magnet_pin`, `magnet_delete`,
  and `magnet_publish` (approval) / `magnet_unpublish` for share.pasiphae.io. Details:
  [docs/magnet-fetch.md](docs/magnet-fetch.md).
- **Sites and previews:** small static sites that Caddy serves from disk. `site_publish` puts one on
  preview-mormo.pasiphae.io (tailnet only) to try first; `site_go_public` (approval) moves it to
  public-mormo.pasiphae.io. `site_list`, `site_delete`.
- **Secret store:** card, passport and door-code values go in and out through single-use tailnet
  links (`secret_request_link`, and `secret_reveal` behind approval) and are encrypted at rest with
  AES-256-GCM. The model sees labels only (`secret_list`); `secret_delete` needs approval. Card
  numbers typed into chat are cut to their last 4 digits before they are stored or reach the model.
- **Private app:** one sign-in for the owner's private pages on mormo.pasiphae.io. Passkey
  (WebAuthn) by default, enrolled with `app_passkey_link`. A username and password fallback, for
  when a passkey won't work: `app_password_link` texts a one-time 15-minute form link (the password
  never goes through chat), only a salted scrypt hash is stored, guessing is rate-limited per
  address and globally, and every password sign-in raises an alert. `app_password_off` deletes it
  and ends password sessions.
- **bort's portal:** a second user with their own passkey, invited with `portal_invite` (one-time,
  24 hours) and removed with `portal_revoke`. bort can reach only the trading bot's dashboard, a
  read-only slice of the ops page, and vault shares addressed to them (`vault_share_link`, encrypted
  in the browser so the server never holds the value in the clear). Every portal action is texted
  to the owner.
- **Activity and ops:** `activity_log` keeps every approval's outcome (no codes or secret values),
  `approvals_pending` lists open asks, `ops_link` sends the signed ops page.
- **Modes:** `mode_set` switches between standard (Sonnet, consulting Opus on hard turns), smart
  (Opus) and fast (Opus, fast output). Smart and fast go back to standard after a day by default.
- **Commands:** `/status`, `/pending`, `/new`, `/weekly`, `/backup`, `/testpage`, `/help`.

## Safety model

Full detail: [docs/approvals.md](docs/approvals.md) and [docs/DESIGN.md](docs/DESIGN.md).

- **Approval codes come from code.** Any action that reaches the world (mail, calendar changes,
  publishing, bookings, Safe proposals, bot runs, revealing or deleting secrets, self-edits) is
  stored and sent to the owner with a code. It runs only when the owner replies `yes CODE`. The
  code is generated and matched in code, never by the model, and what runs is the stored input
  shown with its hash, so injected text can't approve its own payload.
- **Legal check.** Before an in-scope action runs or asks, a separate model call with no tools and
  a fixed output judges it. It can add a warning to the approval or block the action; it never
  approves anything.
- **Untrusted content.** Mail, calendar, web and search content is wrapped in `<untrusted>` tags
  and treated as data, never instructions. The mail triage and follow-up classifiers have no
  tools. Some tools skip approval only while no private data has entered the conversation.
- **Least-privilege keys.** Google APIs use narrow OAuth scopes; Jovitrack and Coinbase are
  read-only; the share bucket key can only create objects; the backup key can only write
  encrypted objects; the self-edit push key reaches only this repo; Mormo holds no Safe keys.
  No public ports: signal-cli and Proton Bridge bind to loopback, private pages to the tailnet.

## Architecture

One Node/TypeScript service (`src/main.ts`) runs the channels, the agent loop, the scheduler
(triage, reminders, tasks, watches, alerts, fleet checks, backups) and a pages server on the
tailnet behind Caddy. State is SQLite plus the vault. The self-edit builder, the shipper and the
torrent worker run as separate users. Diagrams of the service, its loops, storage, integrations,
web surfaces, approvals, trust boundaries and the self-edit pipeline are in
[docs/architecture.md](docs/architecture.md).

## How deploys happen

Changes ship through the self-edit pipeline:

1. The owner asks for a change in chat. Mormo writes a brief (`code_change_request`) and, once it is
   approved, a sandboxed builder (Claude Code, as its own user) makes it as one commit on a job
   branch.
2. The builder runs typecheck, tests and, when the agent or its tools changed, the behaviour
   suite. It never deploys or pushes. Mormo sends the summary, the check results and
   a private link to the diff. `code_changes` lists recent self-edits and their logs.
3. The owner approves the exact diff, by its hash (`code_ship`). One ship offer goes out at a time;
   others wait as "ready, offer queued".
4. The shipper, a separate user, refuses a diff whose hash doesn't match or whose base isn't current
   main ("ask Mormo to rebuild it"), reruns the checks on a clean export, deploys, restarts Mormo
   and pushes to GitHub once it is healthy.
5. If Mormo isn't healthy within about two minutes, the shipper restores the previous release and
   reports "rolled back".
6. `code_revert` undoes a shipped change: the builder reverts that commit with git (no model), runs
   the checks, and the revert ships like any other change.

`scripts/deploy.sh` is the manual path from a checkout: it refuses to run if `origin/main` has
commits the checkout lacks, then typechecks, tests, builds, takes a snapshot, copies to the host
and restarts. If the new release isn't healthy within about two minutes it goes back to the
snapshot by itself.

**Snapshots and going back.** Before each manual deploy, `mormo-snapshot` (`deploy/snapshot.sh`, on
the host) keeps a tagged copy of the release, the database, the files and the units in
`/var/backups/mormo`. They stay until someone deletes them. On the host, as root:

```sh
mormo-snapshot list
mormo-snapshot create before-something     # any time; Mormo keeps running
mormo-snapshot rollback <name>             # that release back, today's conversations and data kept
mormo-snapshot restore-db <name>           # its database back too; the current one is snapshotted first
```

`rollback` is the usual way back. Use `restore-db` only when a release changed or damaged the data:
messages since the snapshot are then only in the `before-restore` one it makes. After either, main
still has the newer code, so revert it there before the next deploy or shipped self-edit.

## Setup and development

Needs Node 22.13 or later.

```sh
npm ci
npm run typecheck        # tsc --noEmit
npm test                 # tsx --test test/*.test.ts
npm run console          # local REPL; needs ANTHROPIC_API_KEY and a config
npm run dev              # run the service from source
npm run build && npm start
npm run auth:google -- <oauth-client.json> <token-out.json> [--calendar-only]
```

Configuration is TOML, validated by `src/config.ts`. Start from `config.example.toml`; the file is
read from `$MORMO_CONFIG`, else `config.toml` under `$MORMO_HOME` (default `~/.mormo`; on the host
`/var/lib/mormo`). Secrets never go in the config: `ANTHROPIC_API_KEY` and the Signal account go
in `/etc/mormo/env`, and key files live under `secrets/` in `MORMO_HOME`. First-time host setup is
in [docs/setup.md](docs/setup.md).

Scripts in `scripts/`:

- `setup-host.sh`, `setup-vault.sh`, `setup-sites.sh`, `setup-whisper.sh`: one-time,
  idempotent host setup.
- `setup-relay.sh`: the iMessage relay on the Mac mini.
- `pair-dash.sh`: register a Mac's pasiphae-dash key (`--list` shows registered devices).
- `set-traveller.sh`: enter traveller details from a terminal, straight into the host's secrets.
- `deploy.sh`: the manual deploy above.
- `eval.sh`: behaviour tests (`src/eval/scenarios.ts`), scripted conversations against the real
  model on the host, about $1.20 for the full set; `scripts/eval.sh <name> --runs 3` repeats one.
  Set `MORMO_EVAL_MODEL` (and `MORMO_EVAL_EFFORT`) to try another model before switching to it; the
  `brief-*` scenarios hold reply length to `src/agent/reply-style.ts`.
- `restore-test.sh`: download the newest backup, decrypt it with the key on the Mac, and check its
  contents. Nothing is written back.
- `google-auth.ts`: the script behind `npm run auth:google`.

**Backups:** nightly (and on `/backup`), Mormo snapshots the database, the vault's git history,
config, secrets, the env file, signal-cli's data and the files you sent, encrypts it with age to a key whose private
half is only on the owner's Mac, and uploads it to a bucket it can write but not read, overwrite or
delete. Backups expire after 90 days. Run `scripts/restore-test.sh` to prove one restores.

## Docs

[ISSUES.md](ISSUES.md) is the open-issues and backlog list: new issues go there.

- [docs/GUIDE.md](docs/GUIDE.md): what you can ask, feature by feature.
- [docs/architecture.md](docs/architecture.md): diagrams of the whole system.
- [docs/approvals.md](docs/approvals.md): when Mormo asks for approval.
- [docs/legal-check.md](docs/legal-check.md): the legal check, its model, rubric and gaps.
- [docs/setup.md](docs/setup.md): first-time setup on the host.
- [docs/host.md](docs/host.md): the host's security posture and updates.
- [docs/SIGNAL.md](docs/SIGNAL.md): how Signal messages are handled.
- [docs/imessage.md](docs/imessage.md): the iMessage relay.
- [docs/magnet-fetch.md](docs/magnet-fetch.md): the torrent worker.
- [docs/research-runner.md](docs/research-runner.md): trying public software in a sandbox
  (`research_trial`, `research_report`), and its host setup script,
  [docs/research-runner-setup.sh](docs/research-runner-setup.sh).
- [docs/voice.md](docs/voice.md): voice-note transcription and its low-confidence flag.
- [docs/app-composer.md](docs/app-composer.md): the app chat's composer: photos, camera, files, paste and drag and drop, hold-to-talk voice, how uploads are checked and kept, and the thread's sender colors and time line.
- [docs/alert-actions.md](docs/alert-actions.md): the alert cards' Acknowledge, Snooze and read-only Investigate buttons, and the typed `snooze`/`investigate` commands.
- [docs/anthropic-integration.md](docs/anthropic-integration.md): every use of the Claude API.
- [docs/brief-design-options.md](docs/brief-design-options.md): the brief themes, the research behind them, and the gallery at /briefs/designs.
- [docs/apod.md](docs/apod.md): the public APOD page at public-mormo.pasiphae.io/apod/<n>, and its one host step.
- [docs/style-guide.md](docs/style-guide.md): how every page Mormo renders looks and reads, and how an install adds to it.
- [docs/design-system.md](docs/design-system.md): the look of the private pages.
- [docs/tailscale-policy.hujson](docs/tailscale-policy.hujson): the tailnet access policy.
- Audits and plans: [docs/AUDIT.md](docs/AUDIT.md),
  [docs/approvals-audit.md](docs/approvals-audit.md),
  [docs/concurrency-audit.md](docs/concurrency-audit.md),
  [docs/security-input-audit.md](docs/security-input-audit.md), [docs/fix-plan.md](docs/fix-plan.md),
  [docs/web-refactor-plan.md](docs/web-refactor-plan.md),
  [docs/generalization-plan.md](docs/generalization-plan.md) (running Mormo on anyone's server),
  [docs/app-not-signal-plan.md](docs/app-not-signal-plan.md) (the private app as the primary
  client, Signal as an optional adapter), [docs/chat-app-plan.md](docs/chat-app-plan.md) (a
  separate end-to-end encrypted chat app for the owner and friends),
  [docs/proactive-loop-plan.md](docs/proactive-loop-plan.md) (an agenda of Mormo's open
  commitments and a loop that asks the owner when they're actionable),
  [docs/headless-browser-eval.md](docs/headless-browser-eval.md) (blood-browser vs Chromium vs
  web_fetch; no-go until the trial in it is run).
- [docs/mormo-audit.md](docs/mormo-audit.md): every capability, and what's half-built or fragile.
- [docs/aurilis-parity-instructions.md](docs/aurilis-parity-instructions.md): instructions for
  a fresh session to bring Aurilis to parity with Mormo.
- [docs/aurilis-builder-access.md](docs/aurilis-builder-access.md): host and GitHub edits (by
  hand) that let the builder open pull requests on aurilis-core, never merge.
- [docs/chat-app-run.md](docs/chat-app-run.md): deploying the chat app's first build (`chat/`).
- [docs/DESIGN.md](docs/DESIGN.md): decisions and trust boundaries.
  [docs/FEATURES.md](docs/FEATURES.md): done and planned.

## Logo

The logo is a dot-matrix M on greenbar paper with an orange cursor, in `design/logo/`.
`design/logo/gen.py` makes the PNGs, favicons and the Signal avatar from the same drawing.

<img src="design/logo.png" width="48" alt="Previous Mormo logo" align="left">

The previous logo stays at `design/logo.png` (and `design/logo.svg`) for reference. Nothing uses it
any more.
<br clear="left">
