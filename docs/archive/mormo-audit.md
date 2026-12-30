# Mormo audit: every capability, and what's shaky

Read from the code on branch `job-128` (2026-12-15): `src/main.ts`, `src/proactive/scheduler.ts`,
`src/agent/`, `src/tools/`, `src/channels/`, the pages and app modules, `chat/`, `cli/` and
`src/relay/`. Older audits are [AUDIT.md](AUDIT.md) (code quality, 2026-11-28),
[approvals-audit.md](approvals-audit.md) and [concurrency-audit.md](concurrency-audit.md); this
one is an inventory first, and only repeats their findings where they still hold. Its companion,
[aurilis-parity-instructions.md](aurilis-parity-instructions.md), uses this list as the target
for Aurilis.

## Summary for the owner (one screen)

- **What Mormo is:** one Node service on the host, talking to you over Signal, iMessage and the
  private app. It has about 120 tools in 28 areas: mail, calendar, docs, reminders, tasks,
  travel, hotels, money, alerts, sites, sharing, secrets, the trading bot, torrents and its own
  code.
- **What runs on its own:** a 15-second scheduler (reminders, triage, tasks, watches, brief,
  weekly review, wallets, markets, flights, health, backups, spend), plus five side loops
  (self-edits every 30 s, approval expiry, status page, torrents, the bot).
- **What keeps it safe:** code-checked approval codes the model never sees; owner-only tools;
  a separate legal check that can warn or block but never approve; a fact check before replies;
  `<untrusted>` wrapping of mail and web text; secrets the model never reads; a self-edit
  pipeline where the builder and shipper don't trust each other.
- **What's shaky (section 9):**
  1. Signed page links never expire, and many private pages skip the tailnet-peer check.
  2. The Signal RPC call has no timeout, so a hung signal-cli can stall a reply.
  3. Self-edit builds and ships still collide; the ship queue only spaces out the asks.
  4. The legal check still assumes US law and New York.
  5. `bot_control` `kill` and `task_memory` run without owner-only or approval checks.
  6. Several "next" features are half-built: VIP mail list, re-nudges, dead man's switch.
- **No "no creative work" rule exists in Mormo.** Mormo builds games, toys and sites on request
  (`site_publish`). If Aurilis has that rule, it's Aurilis's own (see the parity doc).

## 1. How to read this

Each section lists what exists, with the file it lives in. "Gated" means the tool asks for your
approval code (always, or under a condition); [approvals.md](../approvals.md) is the full,
test-checked list. "Owner-only" means it runs only on a turn you started yourself, never from an
email, event or standing task.

## 2. Tools by area

All tools are registered in `TOOLS` (`src/tools/index.ts`). `test/mormo-audit-doc.test.ts`
checks that every registered tool is named in this section, so a new tool fails the tests until
it's listed here. Besides these, the model has Anthropic's server tools: `web_search`,
`web_fetch`, code execution, and the Opus advisor in standard mode (`src/agent/agent.ts`).

| Area | Tools | Notes |
|---|---|---|
| Reminders | `reminder_create`, `reminder_list`, `reminder_cancel` | Repeats; delivered by the scheduler. |
| Notes | `note_save`, `note_list`, `note_delete` | `note_save` gated when private data is in the conversation. |
| Mail | `mail_search`, `mail_read`, `mail_attachment`, `mail_draft`, `mail_send`, `mail_archive`, `mail_archive_older_than`, `mail_undo_archive`, `triage_recent` | Proton via Bridge, Gmail via API. `mail_send` always gated. |
| Follow-ups | `followups_list`, `followup_update` | Loose threads rebuilt every 2 h from headers. |
| Calendar | `calendar_list`, `calendar_create`, `calendar_update`, `calendar_delete` | Changes gated, except an owner-asked event with no attendees. |
| Invites | `invites_list`, `invite_add`, `invite_ignore` | Invites from mail, conflict-checked. |
| Bookings | `bookings_list`, `booking_add` | Travel confirmations from mail; unknown senders wait. |
| Flight credits | `credits_list`, `credits_upsert`, `credits_update` | Airline credits ledger; airline mail updates it as unverified. Changes owner-direct. |
| Travel | `travel_places`, `flight_search`, `flight_book_links`, `traveller_profile` | Search and links only; no flight purchase. |
| Hotels | `hotel_search`, `hotel_details`, `hotel_quote`, `hotel_book`, `hotel_bookings`, `hotel_cancel` | LiteAPI; booking and cancel gated. |
| Weather | `weather` | |
| News | `news_headlines`, `guardian_search`, `news_feeds` | Adding a feed is gated. |
| Docs (vault) | `doc_create`, `doc_read`, `doc_edit`, `doc_list`, `doc_search`, `doc_history` | Markdown in git, Syncthing to the Mac. |
| Files and pages | `send_file`, `file_publish`, `render_printout`, `page_publish` | Private tailnet links by default; public `file_publish` gated. |
| Public sharing | `share_publish`, `share_versions`, `share_list`, `share_delete` | share.pasiphae.io; gated when private data is around. |
| Reports and briefs | `report_publish`, `price_chart`, `asset_search`, `brief_publish`, `brief_list`, `brief_theme` | One shared report look; briefs in the owner's chosen theme. |
| Sites | `site_publish`, `site_go_public`, `site_list`, `site_delete` | Static sites; preview on tailnet, public on approval. |
| Portfolio and chain | `portfolio_schema`, `portfolio_query`, `portfolio_price`, `portfolio_chain_state`, `eth_lookup` | Read-only, Jovitrack and the owner's Erigon. |
| Wallets and markets | `wallet_list`, `wallet_add`, `wallet_remove`, `wallet_expect`, `market_prices` | Weakening a watch is gated. |
| Alerts and cost | `alerts_recent`, `alert_ack`, `usage_report` | `alert_ack` owner-only. |
| Coinbase | `coinbase_balances`, `coinbase_deposit_address` | Read-only API key. |
| Trades and positions | `trade_add`, `trade_list`, `trade_update`, `trade_delete`, `trade_verify`, `positions_list` | Ledger; chain cross-check read-only (node, then listed RPCs). Changes owner-direct. |
| Safe | `safe_propose` | Unsigned Callisto envelope; always gated; never targets the Safe itself. |
| Trading bot | `bot_status`, `bot_control` | Own hot wallet; closed list of signable actions. |
| Tasks and watches | `task_create`, `watch_create`, `task_list`, `task_cancel`, `task_memory` | Section 7. |
| Agenda | `agenda_add`, `agenda_list`, `agenda_close`, `agenda_snooze` | Promises to do something later, with typed conditions; written and closed only in owner turns and approval follow-ups. |
| Secrets | `secret_request_link`, `secret_list`, `secret_reveal`, `secret_delete` | Values via one-time pages; model sees labels and last 4. |
| Research trials | `research_trial`, `research_report` | Pinned GitHub/npm/PyPI source run in a separate worker's sandbox behind an egress filter; trial gated when private data is around; output untrusted. |
| Torrents | `magnet_fetch`, `magnet_status`, `magnet_list`, `magnet_pin`, `magnet_delete`, `magnet_publish`, `magnet_unpublish` | Separate worker over a VPN; publishing gated. |
| Portal, app and chat app | `portal_user_add`, `portal_invite`, `portal_revoke`, `portal_users`, `vault_share_link`, `app_passkey_link`, `app_password_link`, `app_password_off`, `chat_invite`, `chat_revoke`, `chat_list`, `chat_ban` | Section 6. |
| Ops and audit | `ops_link`, `fleet_status`, `activity_log`, `approvals_pending`, `mode_set`, `voice_retranscribe` | `mode_set` owner-only; long smart/fast gated. |
| Self-edits | `code_change_request`, `code_changes`, `code_ship`, `code_revert` | Section 8. |

## 3. Background loops

Nothing here waits for you to write. The scheduler (`src/proactive/scheduler.ts`) ticks every
15 seconds, and the next tick starts only after the last one ends, so ticks never overlap.

| Loop | How often | Uses the model? | What it does |
|---|---|---|---|
| Reminders | every tick | no | Sends due reminders; claims each one in SQL first so it goes out once. |
| API health probe | every tick | no | While the API is down, model work waits and catches up later. |
| Morning brief | daily, configured time | yes | Calendar, triage, alerts, follow-ups, weather, fleet, cost. |
| Weekly review | weekly, configured day | yes | Writes `briefs/week-….md` in the vault and texts a summary. |
| Backup | nightly | no | Encrypted DB and secrets to GCS; 90-day expiry. |
| Spend check | 5 min | no | Alerts past the daily API spend threshold, urgent at twice it. |
| Share sweep, housekeeping | 5 min, daily | no | Expires shares; bounds the state directory's growth. |
| Vault snapshot | 5 min | no | Commits edits synced from the Mac. |
| Wallets | 30 s | no | Wallet activity from the owner's node. |
| Markets, health, fleet, flight day | every tick, own guards | no | Price moves, service health, the 5-minute fleet checks, flight-day status. |
| Signal identity | 10 min | no | A changed safety number is a critical alert. |
| Alerts | every tick | no | Repeats unacked urgent alerts; pages critical ones. |
| Standing tasks and watches | due ones | tasks yes, watches no | Section 7. |
| Mail triage | when idle and API up | yes, no tools | Classifies new mail with a fixed JSON output. |
| Follow-ups | 2 h | yes, no tools | Rebuilds the loose-threads list from headers. |

Side loops started in `src/main.ts`:

- self-edit watcher, every 30 s: build and ship notices, the ship queue, build timeouts;
- approval expiry, every 60 s: one line to you and an event to the model;
- the public status page, rewritten every 60 s from allowlisted fields;
- torrents: poll every 30 s, sweep hourly;
- the trading bot, every 60 s;
- share sweep, every 5 min;
- dash chat pruning, hourly.

## 4. Approvals and safety layers

From outside in, each layer assumes the one before it can fail:

1. **Sender allowlist** per channel: Signal UUID, paired iMessage handle, signed dash key.
   Everyone else is dropped.
2. **Untrusted wrapping** (`src/sanitize.ts`): mail, calendar text, web results, feeds and the
   self-edit builder's output reach the model inside `<untrusted>` tags, with invisible and bidi
   characters shown as `<U+XXXX>`.
3. **Quarantined calls**: triage, follow-ups, the booking reader, the legal check and the fact
   check are separate model calls with no tools and a fixed JSON output.
4. **Owner-only tools** (`ownerOnly`): refused unless your own message started the turn.
5. **Legal check** (`src/agent/legal.ts`): runs before an in-scope tool acts or asks. It can add
   a warning to the approval or block the call. It never approves.
6. **Approvals** (`src/agent/actions.ts`, `src/agent/approval.ts`): code parks the exact call,
   texts you the action with a 4-character code, and runs the stored input (hash-checked) only
   when your authenticated reply has that code. The model never sees a code. Batches,
   `except`/`only`, a 30-minute expiry, and details that could change are pinned at ask time.
7. **Private-data rule**: some tools ask only once mail, calendar or portfolio data has entered
   the conversation, so injected text can't ride out on a note, task or public page.
8. **Fact check** (`src/agent/factcheck.ts`): a reply that states changing facts without a
   lookup is sent back to be verified before you see it.
9. **Secrets** (`src/secrets.ts`): AES-256-GCM, key outside the database. In and out only via
   one-time tailnet pages.
10. **Money boundary**: no keys to your wallets or Safe. `safe_propose` makes an unsigned
    envelope. The bot's signer signs only a closed list of actions checked against the decoded
    bytes.
11. **Activity log**: every gated outcome, with no codes or secret values.
12. **Mode lapse**: smart and fast mode fall back to standard, so a forgotten switch can't
    multiply the bill.

## 5. Channels

| Channel | Where | Notes |
|---|---|---|
| Signal | `src/channels/signal.ts` | signal-cli on loopback; UUID-pinned owner; identity watched. |
| iMessage | `src/channels/imessage.ts`, `src/relay/` | Relay on the Mac mini reads `chat.db`, talks to Mormo over the tailnet with a shared key. |
| Multi | `src/channels/multi.ts` | Replies on whichever channel you last used, falling back to the others; the choice survives restarts. |
| Dash chat | `src/dash.ts` | Signed chat window in pasiphae-dash. |
| Console | `src/channels/console.ts` | Local development. |
| CLI | `cli/` (Go), `src/cli.ts` | `mormo` command on the host over a unix socket. Group-permissioned, no TCP. |
| Voice notes | `src/agent/voice.ts` | Transcribed on the host with Whisper. Low-confidence transcripts are never acted on. |

## 6. Portal, app and web pages

- **Pages server** (`src/pages.ts`): tailnet IP and loopback only, behind Caddy at
  mormo.pasiphae.io, with HMAC-signed links per page. It serves ops (`/ops`), changes
  (`/changes`), activity and secret forms (`/activity`, `/s/`), briefs, reports and home, the
  vault web view (`/v/`), files (`/f/`) and pages (`/p/`).
- **App shell** (`src/app.ts`, `src/ui/`): one design system, with passkey or password login
  (`app_passkey_link`, `app_password_link`).
- **Portal** (`src/portal.ts`, `src/bot/web.ts`): second users get their own passkey and only
  the areas you granted (bot, limited ops, briefs, library, status).
- **Vault shares** (`src/vaultshare.ts`): ciphertext-only store, separate from `mormo.db`.
- **Chat app** (`chat/`): a separate service with its own user, database and WebAuthn. Mormo
  reaches it only through an admin unix socket (`src/chat-admin.ts`), and every command is gated.
- **Static sites** (`src/sites.ts`): served by Caddy from disk on separate origins: preview on
  the tailnet, public behind Cloudflare. The status page (`src/status-page.ts`) is public.
- **Public shares** (`src/share.ts`): GCS at share.pasiphae.io, random paths, noindex.

## 7. Standing tasks and watches

- **Agent tasks** (`task_create`, `src/proactive/tasks.ts`): a schedule, optional active hours
  and end date, a prompt, and task memory. They can be triggered by matching mail. Each run is
  an isolated conversation in standard mode that replies `NOTHING` when there's nothing to say.
  The next run is claimed before this one starts, so a crash can't double-fire. Missed runs
  catch up once if under 12 h late. After 3 failures in a row you get one message. Cost is
  logged per run.
- **Watches** (`watch_create`, `kind = 'watch'`): checked in code, no model. Tx confirmed, Aave
  health, price crossings and balance changes, read from Erigon. They text you and stop when
  done.
- **Built-in watchers** (not tasks): wallets, markets, flight day, invites, bookings, health,
  fleet.

## 8. Self-edit pipeline

`code_change_request` (owner-only, approved brief) → queue → `mormo-builder`, a separate
sandboxed user with no Mormo state, running Claude Code on a fresh branch (protected paths
refused) → typecheck, tests and the behaviour suite (`src/eval/`) → review page `/changes/id`,
where builder text is escaped as untrusted → `code_ship` (you approve the diff's sha256) → the
shipper (root) re-derives the diff, re-runs the checks, deploys with rollback, then pushes to
GitHub. `code_revert` is a `git revert` that goes through the same path. The ship queue
(`src/shipqueue.ts`) holds finished builds and offers one ship at a time.

## 9. Half-built, fragile or inconsistent

Spot-checked on this branch. Numbers in brackets are [AUDIT.md](AUDIT.md) IDs. The plan of
record for fixes is [fix-plan.md](fix-plan.md).

**Fragile**

1. **Signed links never expire, and the peer check is patchy** [R2, R5, V1]. `privateRequest`
   guards only some routes, and `src/pages.ts` signs with no expiry. The app now links to these
   pages, so they are the main way in.
2. **Signal RPC has no timeout or `res.ok` check** [A10] (`src/channels/signal.ts`, `rpc`). A
   hung signal-cli stalls the reply, and an HTML error page throws as a JSON parse error.
3. **Builds and ships collide** [C1 to C6, ISSUES.md "Colliding builds"]. The ship queue fixed
   when offers go out. A ship still stops a running build, ships need main unchanged (no
   rebase), and a killed build can stay "building".
4. **Silent `catch` blocks** in markets, flight day and invites [A11]. Failures there leave no
   trace.
5. **Tailscale drops out on the host**, probably from the torrent VPN's routes (ISSUES.md). The
   fleet checks don't watch Tailscale.

**Inconsistent**

6. **`bot_control` `kill`** is in `SAFE_ACTIONS` with no `ownerOnly` [A1]. Anything that can make
   the model call it (a standing task, an event) can stop the bot.
7. **`task_memory`** has no `ownerOnly` and takes any agent task's id [A8], so one task's run can
   rewrite another's memory.
8. **The legal check assumes US law and New York** (`src/agent/legal.ts`, the `SYSTEM` prompt).
   The fix is parked (ISSUES.md "Legal check").
9. **The legal reason goes back to the model unwrapped** [L1].
10. **Two approval texts are hand-built** in `src/main.ts` instead of `approvalMessage()` [P2].
    They will drift from the rest.
11. **Duplicated helpers**: HTML escaping, JSON body parsing, the tailnet check and the
    job-listing query each have several copies [D3 to D12]. Six pages still build their own
    HTML outside `ui.page()` [D1].
12. **Oversized files**: `src/tools/index.ts`, `src/main.ts` and `src/proactive/scheduler.ts`
    each run past 700 lines.

**Half-built** (from [FEATURES.md](FEATURES.md) and ISSUES.md)

13. VIP mail list and re-nudges for unanswered urgent mail: marked "next", not started.
14. Dead man's switch: Mormo's `/healthz` isn't in the off-site check yet.
15. Briefs saved as daily vault files, live `_mormo/` state files, Google Docs export: not built.
16. Tailnet, host-login and cloud security alerts: not built. ENS changes and non-USDC depegs:
    partly built.
17. Automatic time zone: still set by hand.
18. Chat history: no off-box record past the 90-day backup expiry.
19. Legal-check visibility (verdicts shown to you, a lookup tool): parked.
