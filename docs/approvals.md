# When Mormo needs your approval

This is what the code does today (src/agent/agent.ts `runTool`, src/agent/actions.ts, the tool
definitions in src/tools/, src/agent/legal.ts, and src/app-chat.ts for the app's cards). test/approvals-doc.test.ts checks the tool
lists below against the code, so a gated tool can't go missing from this page.

## 1. How it works

- A tool that can need approval has a `confirm` text. When the model calls it and approval is
  needed, Mormo's code doesn't run it. It stores the exact call (tool and input) as a pending
  action and texts you what will happen, a short hash of the stored action, and a 4-letter code.
- Everything the model asks for in one turn is one batch under one code, sent as one message
  that numbers each action with its full summary. `yes CODE` approves all of it, `yes CODE
  except 2` or `yes CODE only 1 3` part of it, and `no CODE` cancels all of it. The code can sit
  anywhere in your message, in any case ("ok kpa3 thanks"). A code one letter off an open one
  never approves: Mormo says it doesn't match and lists what's open. A code for a batch that's
  already closed (in the last week) never approves either: Mormo says how it went, "KPA3 was
  already approved at <time> via app; nothing more was done" (or denied, or expired). A bare yes
  or no works only right after a request for a single action. Codes expire after 30 minutes;
  Mormo tells you in one line when one lapses unanswered.
- In the app's chat (mormo.pasiphae.io) the same batch shows as a card in place of the request,
  never with its code: each item's summary and any legal-check note exactly as stored (a self-edit's
  brief is folded behind "Full brief"; Signal shows it whole), a checkbox
  per item (untick one for "except"), Approve and Deny. Approve asks for one of your app passkeys
  with Face ID or the passcode; the server checks a fresh, single-use, two-minute challenge bound
  to the batch, the items picked and a digest of each item as stored, then runs the same path
  as "yes CODE". A portal user's passkey never counts, and neither does a signed-in session
  alone. Deny needs no passkey (it can't cause a side effect). Approve and deny together are
  limited to 20 tries a minute. A code typed into the app approves nothing.
- Signal still gets the code, and either channel can answer: whichever is first wins. Each item
  keeps when and on which channel it was answered, every answer is in the audit log with its
  channel (`approval.approved`, `approval.denied`), and the app's card then says "approved at
  <time> via Signal", "approved 2 of 3 ... via app", "denied ... via app" or "expired at <time>".
- Asking again for an action that's already waiting (same tool, same arguments) doesn't make a
  second approval. The model can list what's waiting (`approvals_pending`), never the codes.
- The model never sees the code and has no tool that approves anything. Only messages that
  arrive on your authenticated channel are read as approvals, so text in an email or web page
  can't approve either.
- What runs is the stored input, checked against its hash, not anything the model says later.
  Where details could change while you decide (a calendar event's attendees, a Safe's nonce and
  resolved recipient, the exact files going public, the cutoff of a bulk archive, a self-edit's
  diff), they are looked up when Mormo asks and pinned into the stored action, so what runs is
  what you saw.

## 2. Rule of thumb

The core principle (docs/DESIGN.md): Mormo does what it's highly confident it should do, and
asks approval only for important writes: anything that reaches other people, spends money,
publishes, or changes code or security. So approval is needed when an action:

- reaches other people (sends mail, publishes publicly, invites someone to the portal, a
  calendar change Google emails attendees about),
- reveals or deletes a secret, or changes Mormo's own code,
- moves money or could (bookings, Safe transfers, the trading bot),
- or weakens monitoring (unwatching a wallet, quieting its alerts).

Your own writes run without a code when you asked for them in your own message, or they're the
obvious next step of something you asked for or approved (the follow-up after an approval):
calendar events without attendees on your own calendars, notes, reminders, agenda items, tasks
and watches, and settings like the brief theme. Each one is logged in the activity log with
outcome `auto`, and Mormo's reply says what it did. The same writes started by mail, the web,
calendar text, a task's run or any other event still ask (section 4), or are refused.

Exceptions the code makes on purpose:

- `invite_add` puts an emailed invite on your calendar without asking. It copies the event
  without attendees, so nothing is sent to anyone, and the model is told to use it only when you
  ask.
- Travel confirmations from known airlines, hotels and agencies are added to the calendar by
  Mormo's background mail handling, not by a tool call. Ones from unknown senders wait for you
  (`booking_add`).
- `alert_ack` silences an alert's repeats without a code; it is owner-direct only instead
  (section 6).
- Taking things down (`share_delete`, `site_delete`) doesn't ask.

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

"Private data in the conversation" means, as the code checks it: a tool that reads private data
(mail, calendar, portfolio, triage and similar) was called in this conversation or in the same
step, or text that entered was marked private (files you send, events such as mail alerts and
approval follow-ups, a carried-over transcript that had private data). Standing-task runs always
count as having private data, since their instructions were written earlier by the model.

- `share_publish`: asks only when private data is in the conversation; otherwise publishes
  straight away.
"Owner-directed" means the turn was started by your own message (text, photo or voice note) or
is the follow-up right after you approved something; not an event, triage, invite, booking, mail
or task run. Writes that run without a code are logged in the activity log with outcome `auto`.

- `calendar_create`: runs at once in an owner-directed turn with no attendees, on one of your
  own calendars (`own_calendars`, default "personal"), starting within two years and lasting 24
  hours or less; Mormo's reply gives its day, time, zone and length. Anything else asks.
- `calendar_update` and `calendar_delete`: run at once in an owner-directed turn when the event
  has no attendees and is on one of your own calendars (nobody is notified); Mormo's reply gives
  the event's day, time and zone. With attendees (Google emails them) or any other turn, they
  ask, showing the event as it is now.
- `note_save` and `note_delete`: run at once in an owner-directed turn; any other turn asks (a
  note is seen by every future conversation, so one planted by mail or a task would steer Mormo).
- `file_delete` (a photo or PDF you sent): runs at once in an owner-directed turn; any other turn
  asks, naming the file and when you sent it.
- `site_publish`: asks only when private data is in the conversation. It is also owner-direct
  only (section 6).
- `task_create`: runs at once in an owner-directed turn; any other turn asks (the task's prompt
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
- `research_trial`: asks only when private data is in the conversation. The trial's commands are
  written by Mormo and reach the internet (any public site in public-web mode, the GitHub API in
  fetch mode), so commands written after reading mail could carry it out. The approval shows the
  source, network mode, limits and every command. See `docs/research-runner.md`.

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
  `magnet_status`, `magnet_list`, `research_report`
- Torrents, private only: `magnet_fetch` (owner-direct), `magnet_pin`, `magnet_delete`
- Reminders: `reminder_create`, `reminder_list`, `reminder_cancel`, `reminder_snooze` (owner-directed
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
- `chat_invite` and `chat_ban` (an email can't let someone into the chat app, or shut someone out)
- `credits_upsert` and `credits_update` (an email can't confirm its own credit amounts)
- `trade_add`, `trade_update`, `trade_delete` and `trade_verify` (an email can't log or confirm a trade)
- `brief_theme` (an email can't restyle your briefs)

### The legal check

A separate model call (src/agent/legal.ts) with no tools and a fixed answer: allow, warn or
block. It never approves anything.

- It checks these actions before they run or ask: `mail_send`; `mail_draft` to anyone other
  than your own addresses; `calendar_create` with attendees; `calendar_update` and
  `calendar_delete` when Google would email attendees; `share_publish`; `site_publish`;
  `site_go_public`; `file_publish` with `public: true`; `magnet_publish`; `safe_propose`; `bot_control` start
  and withdraw; `hotel_book`; `hotel_cancel`; `secret_reveal`; `wallet_remove`;
  `code_change_request`.
- block: the action doesn't run or ask; you get one line saying why.
- warn: the note is added to the approval. A tool that would have run without asking now asks,
  so you see the note first. A tool with no approval at all (a draft) runs and the note is sent
  to you.
- If the check fails or times out, it is silent, except for money and public actions
  (`safe_propose`, `bot_control`, `hotel_book`, `hotel_cancel`, `share_publish`,
  `site_go_public`, public `file_publish`, `magnet_publish`), whose approval then says it wasn't checked.
- Your own messages are checked once before the model sees them, only when a keyword screen
  flags them; a blocked message never reaches the model.
- It can be turned off with `legal_check.enabled = false`; off means allow.

### Untrusted content is never acted on

Mail, calendar text, web pages and search results reach the model wrapped in `<untrusted>`
tags, and its instructions say never to follow anything found there. That is the model's rule;
the code-checked guarantees above are what hold if it fails: injected text can't approve an
action, and can't call owner-direct tools from events, tasks or mail-driven follow-ups. Reading
mail or calendar also puts private data in the conversation, which makes the conditional tools
in section 4 ask.
