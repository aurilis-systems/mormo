# When Mormo needs your approval

Mormo does what it's confident you want, and asks before important writes: anything that reaches
other people, spends money, publishes, or changes code or security. (A [routine package update](host.md#updates) is the
one code change that doesn't ask.) Code decides which side of that
line a call is on, never the model. `test/approvals-doc.test.ts` checks the lists below against the
code.

## 1. How it works

- When the model calls a tool that needs approval, Mormo stores the exact call and sends you what
  will happen, with a 4-character code. Everything it asks for in one turn is one batch under one code.
- **On Signal or iMessage,** reply `yes CODE` or `no CODE`. For part of a batch, `yes CODE except 2` or
  `yes CODE only 1 3`. A bare "yes" works only within 15 minutes, right after a request for a single
  action.
- **In the app,** the batch is a card in the chat and the inbox. Untick what you don't want, then Approve with your passkey, or
  Deny. The app never shows the code, and a code typed there approves nothing. The card says in a few lines what
  would happen, and **Full details** opens a page with everything that runs, uncut. Only Mormo's own addresses can be
  tapped on either.
- **On the server,** `mormo approve CODE`, with the code from your phone.
- The first answer wins, wherever it comes from. Codes work once and expire after 30 minutes,
  or 12 hours for work on Mormo itself (`code_change_request`, `code_ship`, `code_revert`, `research_trial`, `model_switch`).
  A wrong or closed code never approves anything, and Mormo says so.
- When one runs out, **Ask again** in the app has Mormo prepare it afresh, as a new request to approve.
- What runs is the stored call, checked against its hash. Details that could change while you decide (a
  calendar event's guests, a Safe's nonce, the files going public, a self-edit's diff) are pinned when
  Mormo asks, so what runs is what you saw.
- The model never sees a code and has no tool that approves anything. Only messages from you are read
  as approvals, so text in an email or a web page can't approve either.

## 2. Your own turns

"Your own turn" below means a turn your message started, or the follow-up right after you approved
something. Your own writes, such as notes, tasks and events without guests, run at once there, and go
in the activity log as `auto`. The same writes ask, or are refused, when mail, a web page, a standing
task or any other event started the turn.

A few things never ask, on purpose:

- `invite_add` copies an emailed invite without its guests, so nobody is told.
- Bookings from known airlines, hotels and agencies are added as the mail arrives. Unknown senders wait
  for `booking_add`.
- Taking something down (`share_delete`, `site_delete`) doesn't ask.

## 3. Always gated

These ask every time they would act:

- `mail_send`
- `hotel_book`, `hotel_cancel` and `booking_add`
- `safe_propose`
- `bot_control`, except `pause` and `kill` (setup, start, withdraw, passkey_link and
  confirm_withdraw_address all ask)
- `wallet_remove` and `wallet_expect` (both weaken monitoring of a wallet)
- `secret_reveal` and `secret_delete`
- `code_change_request`, `code_ship` and `code_revert`
- `model_switch`, to another version of the Claude models Mormo runs on
- `pipeline_repair` (the approval says which repair, and for a build, which one)
- `site_go_public`
- `file_publish` with `public: true` (a private tailnet link doesn't ask)
- `magnet_publish` (the approval asks you to confirm you have the right to share it)
- `portal_user_add` (the approval names the user and their exact areas) and `portal_invite`
- `chat_invite`, `chat_revoke`, `chat_list` and `chat_ban`: every command Mormo can send the chat
  app's admin socket (docs/chat-app-run.md); the invite link goes to you, never to the model
- `app_passkey_link` (a passkey signs in to every private page)
- `app_password_link` (so does a password)
- `mail_archive_older_than`, the real run (`dry_run: false`); the dry run doesn't ask

## 4. Conditional

"Private data" means a tool that reads private data (mail, calendar, portfolio and similar) was called
in this conversation, or something marked private entered it: a file you sent, an alert, or an earlier
conversation that had some. Standing tasks always count as having it.

- `share_publish`: asks only when private data is in the conversation.
- `calendar_create`: runs at once in your own turn with no attendees, on one of your
  own calendars (`own_calendars`, default "personal"), starting within two years and lasting 24
  hours or less. Anything else asks.
- `calendar_update` and `calendar_delete`: run at once in your own turn when the event
  has no attendees and is on one of your own calendars (nobody is notified). With attendees (Google
  emails them) or any other turn, they ask, showing the event as it is now.
- `note_save` and `note_delete`: run at once in your own turn; any other turn asks (a
  note is seen by every future conversation, so one planted by mail or a task would steer Mormo).
- `file_delete` (a photo or PDF you sent): runs at once in your own turn; any other turn
  asks, naming the file and when you sent it.
- `site_publish`: asks only when private data is in the conversation. It is also owner-direct
  only (section 6).
- `task_create`: runs at once in your own turn; any other turn asks (the task's prompt
  is replayed later as instructions; its runs are untrusted turns, so whatever they'd do that
  reaches the world still asks).
- `mail_archive`: asks only if the batch holds a message that is a security notice (at any age),
  important or urgent and received in the last 14 days, or that couldn't be classified. Junk,
  routine mail and older important mail are archived straight away. Messages triage hasn't seen
  are classified first by the quarantined classifier; anything it doesn't return counts as
  important.
- `mode_set`: asks only when switching to smart or fast for more than 24 hours, or until you
  switch back (`hours: 0`). A day or less, or going back to standard, runs straight away. It is
  also owner-direct only (section 6).
- `news_feeds`: asks only for `add` (a feed URL is fetched over and over, so a URL carrying
  private data would leak it each time). list and remove don't ask.
- `browse_page`: asks only when private data is in the conversation and the address isn't one you typed, one
  in a standing task's instructions, or one a search or web page returned. An address can carry data out.
  The approval shows the whole address.
- `research_trial`: asks only when private data is in the conversation. The trial's commands are
  written by Mormo and reach the internet (any public site in public-web mode, the GitHub API in
  fetch mode), so commands written after reading mail could carry it out. The approval says
  what it tries, where it can reach, for how long and which sites the commands name, with Mormo's reason marked as
  its own words. Its page has every command in full. See `docs/research-runner.md`.
- `research_start` (owner-direct): asks only when Mormo adds words to your message, and shows exactly those. Inside the
  job, reads and trials never ask, because nothing private goes in
  ([research jobs](research-runner.md#research-jobs)). The two rules above are unchanged in the chat.

The legal check (section 6) can also make any of these ask when it otherwise wouldn't: a
warning, or an unanswered check on a money or public action, has to reach you, so it comes as an
approval.

## 5. Never gated

These run without asking:

- Reads: `mail_search`, `mail_read`, `mail_attachment`, `calendar_list`, `triage_recent`,
  `portfolio_schema`, `portfolio_query`, `portfolio_price`, `portfolio_chain_state`,
  `eth_lookup`, `market_prices`, `price_chart`, `asset_search`, `usage_report`,
  `alerts_recent`, `wallet_list`, `coinbase_balances`, `coinbase_deposit_address`, `weather`,
  `news_headlines`, `guardian_search`, `travel_places`, `flight_search`, `flight_book_links`,
  `traveller_profile`, `hotel_search`, `hotel_details`, `hotel_quote`, `hotel_bookings`,
  `bookings_list`, `share_list`, `share_versions`, `site_list`, `secret_list`, `code_changes`,
  `pipeline_status`, `pipeline_log`,
  `activity_log`, `fleet_status`, `bot_status`, `ops_link`, `note_list`, `file_list`, `brief_list`,
  `magnet_status`, `magnet_list`, `research_report`, `research_job`
- `research_cancel` (owner-direct)
- Torrents, private only: `magnet_fetch` (owner-direct), `magnet_pin`, `magnet_delete`
- Reminders: `reminder_create`, `reminder_list`, `reminder_cancel`, `reminder_snooze` (your own
  turns only; it moves the reminder's own calendar event only when nobody is invited)
- Tasks and watches: `watch_create`, `task_list`, `task_cancel`, `task_memory` (`task_create`
  is conditional, section 4)
- Private pages, files and reports (tailnet only, or sent to you): `page_publish`, `send_file`,
  `render_printout`, `brief_publish`, `report_publish`, and `file_publish` without `public`;
  `brief_theme` (owner-direct; it only changes how brief pages look)
- Vault docs: `doc_create`, `doc_read`, `doc_edit`, `doc_list`, `doc_search`, `doc_history`
- Mail housekeeping: `mail_draft` (a draft, not sent), `mail_undo_archive`
- Monitoring: `wallet_add`, `alert_ack`
- The bot's `pause` and `kill` (through `bot_control`)
- Portal and vault sharing: `portal_revoke`, `portal_users`, `vault_share_link`
- App sign-in: `app_password_off` (owner-direct; it only takes password sign-in away)
- Secrets: `secret_request_link` (it texts you a form to type a value into; it reveals nothing,
  and the value, which replaces one with the same label, comes only from you)
- Followups: `followups_list`, `followup_update`
- The agenda (what Mormo promised to do later): `agenda_list`, and `agenda_add`,
  `agenda_close`, `agenda_snooze` (only in your own turns and the follow-up after an approval;
  an item does nothing by itself, its next step is proposed through approvals later)
- Invites: `invites_list`, `invite_add`, `invite_ignore`
- Flight credits: `credits_list`, and `credits_upsert`, `credits_update` (owner-direct; they
  only change Mormo's own ledger and the vault doc generated from it)
- Trades and positions: `trade_list`, `positions_list`, and `trade_add`, `trade_update`,
  `trade_delete`, `trade_verify` (owner-direct; they only change Mormo's own ledger, and the
  chain cross-check only reads)
- Taking things down: `share_delete`, `site_delete`, `magnet_unpublish` (`note_delete` is
  conditional, section 4)

## 6. Extra guardrails

### Owner-direct only

These tools refuse unless the turn was started by your own message. Events, standing tasks,
mail-driven follow-ups and the follow-up turn after an approval can't call them, approval or not:

- `alert_ack`
- `mode_set`
- `model_switch`
- `secret_request_link`
- `secret_reveal`
- `secret_delete`
- `code_change_request`
- `code_revert`
- `site_publish`
- `site_go_public`
- `app_passkey_link`
- `app_password_link`
- `app_password_off`
- `portal_user_add` (a name in an email can't become a portal user)
- `magnet_fetch` (a magnet link in an email or web page can't start a download)
- `research_start` and `research_cancel` (an email or web page can't start a research job, or stop yours)
- `chat_invite` and `chat_ban` (an email can't let someone into the chat app, or shut someone out)
- `credits_upsert` and `credits_update` (an email can't confirm its own credit amounts)
- `trade_add`, `trade_update`, `trade_delete` and `trade_verify` (an email can't log or confirm a trade)
- `brief_theme` (an email can't restyle your briefs)

### The legal check

A separate model call judges some actions before they run or ask. It can add a warning to the approval
or refuse the action, and never approves one. [legal-check.md](legal-check.md) lists what it covers.

### Untrusted content

Mail, calendar text, web pages and search results are marked as untrusted, and the model is told not to
follow anything in them. If it does anyway, the rules above still hold: injected text can't approve an
action, and can't call owner-direct tools from events or tasks.
