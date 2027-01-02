# Configuration

Mormo reads one TOML file: `$MORMO_CONFIG`, or else `config.toml` in `$MORMO_HOME` (`~/.mormo` by
default, `/var/lib/mormo` on a server). Start from [`config.example.toml`](../config.example.toml),
which explains most settings in place. The schema, with every default, is `src/config.ts`.

Mormo checks the file when it starts and refuses to run if a value is wrong. Changes need a restart.
Unknown keys are ignored without a warning, so check the spelling if a setting seems to do nothing.

## Secrets

- `ANTHROPIC_API_KEY` is an environment variable, in `/etc/mormo/env` on a server.
- `MORMO_SIGNAL_ACCOUNT`, read by signal-cli, goes in `/etc/mormo/signal.env` (deprecated, with Signal).
- Every other key is a file. Paths are relative to `$MORMO_HOME`, and Mormo refuses to read a file
  that other users can read, so `chmod 600` each one.

## You and the model

| Setting | Default | What it does |
|---|---|---|
| `timezone`, `[owner] timezone` | `America/New_York` | Your zone, for schedules and displayed times. `[owner]` wins. |
| `[owner] local_label` | the zone's city | The city shown beside local times. |
| `owner_context` | empty | Free text about you, sent to the model. |
| `model`, `effort` | `claude-opus-5-6`, `high` | Standard mode. The example file uses Sonnet at `medium`, which costs less. |
| `advisor_model` | `claude-opus-5-6` | A stronger model the main one can consult. `""` turns it off. |
| `smart_model` | `claude-opus-5-6` | Smart mode. |
| `fast_model` | `claude-opus-5-5` | Fast mode. The Claude API has no fast output on Opus 5.6. |
| `speed` | `standard` | `fast` gives faster output at a higher price in standard mode, if `model` offers it. |
| `mode_default_hours` | 24 | How long smart or fast mode lasts. |
| `triage_model`, `triage_effort` | `claude-opus-5-6`, `low` | Sorting new mail. |
| `[session]` | 12 hours, 240 messages, 150,000 tokens | When to start a fresh conversation: `idle_hours`, `max_messages`, `rollover_tokens`. |
| `[data] dir` | `/srv/mormo-data` | Where the data for [its own search](own-search.md) is. Without it, searches go to Google. |
| `[updates] auto_ship` | `true` | Ship [routine package updates](host.md#updates) without asking. |
| `[web] anthropic` | `true` | Keep Anthropic's web search and page reading as the backup for Mormo's own. |
| `[legal_check]`, `[fact_check]` | on, `claude-haiku-5-5` | Separate checks on actions and replies: `enabled`, `model`, `timeout_ms`. |
| `[spend] daily_alert_usd` | 60 | Alert when a day's API spend passes this. |
| `[reminders] snooze` | `10m`, `1h`, `3h`, `tomorrow 08:00`, `next week 08:00` | A reminder card's snooze choices, in the owner's zone ([app](app.md#alerts-and-reminders)). |

## Channels and the app

| Section | What it does |
|---|---|
| `[channel] kind` | `app` (default), or `console` for a terminal. The app always gets everything. A messaging app whose section is present is used too. `imessage` or `signal` here puts that one first and requires its section. |
| `[signal]` | Deprecated. `account`, `rpc_url`, and who the owner is: `allowed_uuids` or `allowed_numbers`. Set `rpc_url` to `http://127.0.0.1:7583`, the port the server install uses. See [signal.md](signal.md). |
| `[imessage]` | `relay_url` and `owner_handles`. See [imessage.md](imessage.md). |
| `[pages]` | `listen_host`, `listen_port` and `base_url` for the app and private pages. Loopback by default; on a server, use its address on your private network. |
| `[pages] networks` | Who may connect, as private ranges. Tailscale's by default ([another network](deployments.md#another-network)). |
| `[app] password_login` | Allows a password as a fallback to passkeys. On by default. |
| `[cli]` | The local socket for the `mormo` command. See [cli/README.md](../cli/README.md). |
| `[voice]` | Paths and languages for Whisper, and `vocabulary` for names it should know. See [voice.md](voice.md). |
| `[portal] guest_ips` | Tailnet addresses of [second users'](setup.md#second-users) devices, limited to their own pages. |

## Accounts and integrations

Each is off until its section or key file exists, and its tools are then left out.

| Integration | Set up with |
|---|---|
| Gmail, Google Calendar | `[[google]]`, one per account. `mail = false` for a calendar only. |
| Proton Mail, through Proton Bridge | `[[imap]]` |
| Read-only calendar feeds | `[[ics]]` |
| Calendars Mormo may edit without asking | `own_calendars`, default `["personal"]` |
| Documents | `[vault]`: `path`, and `mac_path` for links that open on your Mac |
| Public pages | `[share]` |
| Static sites | `[sites]` |
| Web search, flights and Google Hotels | `secrets/serpapi-key` |
| Hotel booking | `secrets/liteapi-key`; `[hotels] max_booking_usd` caps a booking at 1500 |
| Live flight status | `secrets/aeroapi-key` |
| Guardian articles | `secrets/guardian-key` |
| Market data | `secrets/massive-key` |
| Coinbase balances | `secrets/coinbase-key.json`, a view-only key |
| Ethereum node | `[chain] rpc_url`. Needed for wallets, prices, Safe proposals and the bot. |
| Watched wallets | `[[wallets]]`: `address`, `label`, `kind` (`safe` or `eoa`) |
| Trades on other chains | `[[trades.chains]]` |
| Jovitrack, a portfolio service | `[jovitrack]` |
| Trading bot | `[bot] enabled`. The limits can be tightened, not loosened. |
| Torrent worker | `[magnet]`. See [magnet-fetch.md](magnet-fetch.md). |
| Research jobs and software trials | `[research]`, with each job's limits. See [research-runner.md](research-runner.md). |
| The separate chat app | `[chat]`. See [chat-app-run.md](chat-app-run.md). |
| Astronomy picture page | `[apod]`. See [apod.md](apod.md). |

The other key-file settings (`[duffel]`, `[flights]`, `[flightaware]`, `[news]`, `[massive]`,
`[coinbase]`, `safe_api_key_file`) only change where a key is read from.

## Schedules, alerts and upkeep

| Section | What it does |
|---|---|
| `[triage]` | Mail checks every `interval_minutes` (10), and quiet hours from `quiet_start` to `quiet_end` (23:00 to 07:30). |
| `[brief]` | A built-in morning brief at `time`. Off by default; a standing task can do the same. |
| `[weekly]` | The weekly review, Sunday at 18:00 by default. |
| `[alerts]` | Wallet thresholds, including Aave health tiers: `[alerts.aave]` for all wallets, `[alerts.aave_wallets."NAME"]` for one. |
| `[pushover]` | Paging for critical alerts. |
| `[fleet]` | What the health checks watch, and how often. Setting `targets` replaces the whole list. |
| `[status_page]` | A public status page, if `[sites]` is set up. |
| `[backup]` | Nightly encrypted backups: `bucket`, `key_file`, `recipient` (your age public key), `time`. Always set `bucket`, because the default is the original owner's. |
| `[host]` | The server's display name, and where its updater reports. |
| `[style] file` | Your additions to the [style guide](style-guide.md). |
