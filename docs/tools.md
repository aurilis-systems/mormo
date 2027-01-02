# Tools

Every tool the model can call, by area. "Gated" means it asks for your approval, always or under a
condition. "Owner-direct" means it runs only on a turn you started yourself, never from an email, an
event or a standing task. [approvals.md](approvals.md) has the exact rules, and
[legal-check.md](legal-check.md) the tools that are checked before they run.

The model is only given the tools whose integration is set up ([configuration.md](configuration.md)).
Anthropic runs a few more on its side: `web_search` and `web_fetch`, the backup for Mormo's own, and, in standard mode, the advisor
([models.md](models.md)). The registry is `TOOLS` in `src/tools/index.ts`.

| Area | Tools | Notes |
|---|---|---|
| Reminders | `reminder_create`, `reminder_list`, `reminder_cancel`, `reminder_snooze` | Repeats; delivered by the scheduler; snooze in the owner's turn ([app.md](app.md#alerts-and-reminders)). |
| Notes | `note_save`, `note_list`, `note_delete` | Saving and deleting are gated outside your own turns. |
| Mail | `mail_search`, `mail_read`, `mail_attachment`, `mail_draft`, `mail_send`, `mail_archive`, `mail_archive_older_than`, `mail_undo_archive`, `triage_recent` | Proton via Bridge, Gmail via API. `mail_send` always gated. |
| Follow-ups | `followups_list`, `followup_update` | Replies you owe and are owed, rebuilt every 2 hours. |
| Calendar | `calendar_list`, `calendar_create`, `calendar_update`, `calendar_delete` | Gated when there are attendees, or when you didn't ask. |
| Invites | `invites_list`, `invite_add`, `invite_ignore` | Invites from mail, conflict-checked. |
| Bookings | `bookings_list`, `booking_add` | Travel confirmations from mail; unknown senders wait. |
| Flight credits | `credits_list`, `credits_upsert`, `credits_update` | Airline credits ledger; airline mail updates it as unverified. Changes owner-direct. |
| Travel | `travel_places`, `flight_search`, `flight_book_links`, `traveller_profile` | Search and links only; no flight purchase. |
| Hotels | `hotel_search`, `hotel_details`, `hotel_quote`, `hotel_book`, `hotel_bookings`, `hotel_cancel` | LiteAPI; booking and cancel gated. |
| Weather and water | `weather`, `water_conditions` | The National Weather Service (Open-Meteo abroad); NOAA's buoys and tides and US Geological Survey gauges. |
| News | `news_headlines`, `guardian_search`, `news_feeds` | Adding a feed is gated. |
| Docs (vault) | `doc_create`, `doc_read`, `doc_edit`, `doc_list`, `doc_search`, `doc_history` | Markdown in git, Syncthing to the Mac. |
| Files you sent | `file_list`, `file_delete` | Photos, PDFs and videos you sent, plus video edits and browser captures, kept until you delete them. Deleting is gated outside your own turns. |
| Video | `video_info`, `video_edit`, `video_jobs` | ffmpeg on the server: speed, trim, mute, scale, compress, convert to iPhone MP4, a frame as JPEG. See [Video](#video). |
| Files and pages | `send_file`, `file_publish`, `render_printout`, `page_publish` | Private tailnet links by default; public `file_publish` gated. Kept files (`kept_ids`) send up to 90 MB, or link privately at any size. |
| Public sharing | `share_publish`, `share_versions`, `share_list`, `share_delete` | Public pages; publishing is gated when private data is in the conversation. |
| Reports and briefs | `report_publish`, `price_chart`, `asset_search`, `brief_publish`, `brief_list`, `brief_theme` | One shared report look; briefs in the owner's chosen theme. |
| Sites | `site_publish`, `site_go_public`, `site_list`, `site_delete` | Static sites; preview on tailnet, public on approval. |
| Portfolio and chain | `portfolio_schema`, `portfolio_query`, `portfolio_price`, `portfolio_chain_state`, `eth_lookup` | Read-only: a Jovitrack portfolio service and your own Ethereum node. |
| Wallets and markets | `wallet_list`, `wallet_add`, `wallet_remove`, `wallet_expect`, `market_prices` | Removing a wallet or quieting its alerts is gated. |
| Alerts and cost | `alerts_recent`, `alert_ack`, `usage_report` | `alert_ack` owner-only. |
| Coinbase | `coinbase_balances`, `coinbase_deposit_address` | Read-only API key. |
| Trades and positions | `trade_add`, `trade_list`, `trade_update`, `trade_delete`, `trade_verify`, `positions_list` | Ledger; chain cross-check read-only (node, then listed RPCs). Changes owner-direct. |
| Safe | `safe_propose` | Unsigned Callisto envelope; always gated; never targets the Safe itself. |
| Trading bot | `bot_status`, `bot_control` | Off by default. Own hot wallet; signs only a closed list of actions. Pause and kill aren't gated. |
| Tasks and watches | `task_create`, `watch_create`, `task_list`, `task_cancel`, `task_memory` | Scheduled prompts, and checks in code. Creating a task is gated outside your own turns. |
| Agenda | `agenda_add`, `agenda_list`, `agenda_close`, `agenda_snooze` | Promises to do something later, with typed conditions; written and closed only in owner turns and approval follow-ups. |
| Secrets | `secret_request_link`, `secret_list`, `secret_reveal`, `secret_delete` | Values via one-time pages; model sees labels and last 4. |
| Research jobs | `research_start`, `research_job`, `research_cancel` | [A separate run](research-runner.md#research-jobs) with only the owner's message, its own short tool list, and limits on time, cost and trials; ends in one private report. Owner-direct; asks only for words Mormo adds. |
| Research trials | `research_trial`, `research_report` | Pinned GitHub/npm/PyPI source run in a separate worker's sandbox behind an egress filter; trial gated when private data is around; output untrusted. |
| Companies | `company_filings` | Filings and reported figures from the SEC, and a search of filings' text. Keyless. |
| Web | `search_web`, `browse_page`, `wikipedia` | [Mormo's own search](own-search.md), with Google's results through SerpApi after its own sources, and a public page as text, screenshot or PDF, with its JavaScript run, in the trial sandbox ([the browser](research-runner.md#the-browser)). `wikipedia` reads [its own copy](own-search.md#wikipedia). Mormo uses these before Anthropic's. An address from neither you nor the web is gated when private data is around. |
| Torrents | `magnet_fetch`, `magnet_status`, `magnet_list`, `magnet_pin`, `magnet_delete`, `magnet_publish`, `magnet_unpublish` | Separate worker over a VPN; publishing gated. |
| Portal, app and chat app | `portal_user_add`, `portal_invite`, `portal_revoke`, `portal_users`, `vault_share_link`, `app_passkey_link`, `app_password_link`, `app_password_off`, `chat_invite`, `chat_revoke`, `chat_list`, `chat_ban` | Second users, app sign-in, and the separate chat app. Inviting anyone is gated. |
| Ops and audit | `updates_status`, `model_switch`, `ops_link`, `fleet_status`, `activity_log`, `approvals_pending`, `mode_set`, `voice_retranscribe` | `mode_set` owner-only; long smart/fast gated. `model_switch` always gated. |
| Self-edits | `code_change_request`, `code_changes`, `code_ship`, `code_revert`, `pipeline_status`, `pipeline_log`, `pipeline_repair` | `code_changes`, `pipeline_status` and `pipeline_log` only read; the rest are gated. `pipeline_repair` runs one of five fixed repairs. |

## Video

Send a video (MP4, MOV/HEVC from an iPhone, M4V, WebM) in the app or on Signal and it's kept with your
other files. `video_edit` makes a new file from it with ffmpeg on the server: `speed` (0.25 to 16; the
sound follows through chained `atempo` steps up to 4x, and is dropped past that or with `drop_audio`),
`start`/`end`, `mute`, `max_size` (short side), `target_mb`, all in one pass, always as H.264/AAC MP4 with
the index first so an iPhone plays it; or `frame_at` for one still as JPEG. The result comes back with
`send_file` (up to 90 MB) or a private `file_publish` link, with its length and size. A job that takes
more than 20 seconds carries on in the background, one at a time; Mormo sends the result and a link
itself, and a progress line every 10 minutes. HDR iPhone footage comes out in standard range, so its
colours can look flatter.

ffmpeg only ever sees arguments `src/video.ts` builds from numbers, and only after ffprobe has said the
file is one of those containers with real video in it. How it's confined is in
[security](security.md#the-server).
