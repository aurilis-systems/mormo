# Mormo: what you can ask

Write to Mormo in the app, on Signal or on iMessage: typed, a voice note, or a photo or PDF. These are example messages. Phrase
things however you like, since Mormo works out what you mean. Anything that reaches other people or
moves money waits for your **yes**.

## The basics

| Send | What happens |
|---|---|
| `yes K7RA` / `no K7RA` | Approves or declines the action with that code. A bare `yes` works when the approval is in Mormo's latest message. |
| `ack` / `ack 12` | Silences a repeating urgent or critical alert, either all of them or #12. |
| `/status` | Uptime, connected accounts, last email check, last error. |
| `/pending` | Actions waiting for your approval. |
| `/weekly` | Writes this week's review now. |
| `/backup` | Runs an encrypted backup now. |
| `/testpage` | Sends a test Pushover page. |
| `/new` | Starts a fresh conversation. Notes and context carry over. |

**Times.** Every time Mormo shows you is in one format: UTC first, your local time beside it, e.g. `2026-11-30 17:53 UTC (09:53 San Diego, local)`, with the local date too when it's a different day: `2026-12-01 05:10 UTC (2026-11-30 21:10 San Diego, local)`. Always 24-hour, never am/pm. Your zone and city are set in one place, `[owner]` in config.toml (`timezone`, `local_label`; without a label, the zone's own city). "Daily at 07:00", active hours and briefs still follow your local clock. Pages portal users can see (their ops page, briefs, library, the bot dashboard, vault shares) and the public status page show UTC only, so your city stays private.

## Reminders and notes

- "remind me at 4 to call the bank"
- "every weekday at 8:30 remind me to take my meds"
- "remind me on the 1st of every month to pay rent"
- "what reminders do I have?" / "cancel the rent reminder"
- "remember I prefer aisle seats" / "what do you remember about me?" / "forget the note about X"

## Email (personal Proton; work Gmail when connected)

- "anything important today?" / "what did I miss?". These use the background email check, which runs every 10 minutes.
- "find the comcast bill from october" / "read the latest email from Alice"
- "what's in the PDF Ryan sent?" Mormo reads attachments: PDFs, images, and voicemails, which it transcribes.
- "forward me the invoice PDF from that email". It arrives as a file in Signal.
- "draft a reply to Alice saying Tuesday works". This saves a draft; nothing is sent.
- "send it". This sends from Proton or Gmail **after your yes**.
- "clean up my inbox" / "archive the promos from this week". Junk and routine mail is archived immediately, and anything important from the last 14 days asks first (older importance is ignored: old urgent mail is rarely still actionable). "undo that" puts the batch back.
- "archive everything older than a year" clears a backlog in one go: a dry run shows the count, date range and top senders, then one approval moves them all (starred mail and any senders you name stay put). One "undo that" restores the lot.
- "every Monday morning, clean up my inbox". The same, as a standing task.

**On its own:** it texts you about important new mail (only urgent mail during quiet hours, 23:00–07:30), and security notices like new sign-ins or 2FA changes come as urgent alerts.

## Follow-ups (what you're forgetting)

- "who am I waiting on?" / "what do I owe replies to?"
- "mark the landlord one done" / "snooze the Ryan thread 3 days" / "dismiss that, it doesn't need a reply"
- "draft a reply to the oldest one"

**On its own:** every 2 hours it rebuilds this list from your inbox and Sent mail. An item closes by itself when the thread moves on. Important replies you've owed for 2+ days get one nudge.

## Calendar (Google: your account)

- "what's on tomorrow?" / "am I free Thursday afternoon?"
- "put dinner with Sam on Friday at 7". Mormo asks first, since invites can go out.
- "the dentist is on Thursday, not Wednesday" / "rename it to Dr. Okafor". Mormo changes the event itself (`calendar_update`) rather than adding a second one; "cancel Friday's dinner" deletes it (`calendar_delete`). If nobody else is on the event, it's done straight away and Mormo says what changed (day, time and zone). If the event has guests, it asks first, showing the event as it is now and the change, and the approval says Google will email them. Proton calendars are read-only to Mormo.

**Invites by email:** an invite (an .ics attachment) gets its own message: what, when, where, who, and any conflicts with your calendar.
- "add it" / "add the a16z one". It's copied to your calendar without attendees, so nothing goes to the organizer.
- "any invites I haven't dealt with?" / "ignore that invite"
- If an invite you added is cancelled or moved, Mormo tells you.

**Bookings by email:** flight, hotel, car and train confirmations from known airlines, hotels and agencies go onto your calendar as they arrive, and changes and cancellations replace them. One from a sender Mormo doesn't recognise waits for you: "add the held booking" (needs your yes). "what bookings did you find?" lists them.

## Research and the web

- "what's going on in the news today?" / "news pdf today". The digest covers science, tech, space and markets.
- "compare the 3 best e-bikes under $2k, with sources"
- "summarize this: <link>"
- "weather in Lisbon this weekend" / "will it rain in Burlington this afternoon?". US places use the National Weather Service, with active warnings first; elsewhere Open-Meteo. A state you name is binding ("St. Augustine Beach, FL" is matched in Florida only, "St." also tried as "Saint"; with no match there, it says so and uses the state). If the NWS lookup fails it is tried once more by the coordinates before falling back to Open-Meteo, which for a US place still reports °F and mph.

## Docs: your vault (`~/Mormo`, synced to the Mac)

- "draft a doc with a packing list for a 3-day ski trip". Mormo replies with a `zed://` link that opens it on the Mac, plus a web link for the phone.
- "check my changes to the packing list". Mormo sees your edits as a diff.
- "add a section on avalanche gear" (targeted edits, so your changes elsewhere survive) / "find my notes on the lease" / "history of the trip doc"
- Folders: `drafts/`, `notes/`, `research/`, `briefs/`, `safe/`. Every version is kept in git on the host.

## Links and pages

- "write that up as a page". You get a private link on `https://mormo.pasiphae.io/…`, which only works on your tailnet.
- "make a shareable page of this for Alice". You get a public link on `https://share.pasiphae.io/…`, behind a **yes** if anything private is in the conversation. Add "delete it in a week" for throwaway pages.
- "update the trip page" keeps the same link: the approval shows what changed. "put the trip page back how it was" restores an earlier version.
- "what have you shared publicly?" / "delete the dinner page"

In the app, replies are lightly formatted: lists, bold for the number that matters, short tables when comparing options, code in a mono box. Links show a short label rather than a long URL; a link to one of Mormo's own pages (a report, brief, vault doc or diff) shows as a small card you tap to open. Reminders, task results, alerts and approval cards look quieter than replies. Signal gets the same reply as plain text, exactly as before: bullets as "- ", each link on its own line under its label.

## Images, files and voice

- Send a **voice note**. It's transcribed on the host and never leaves the server.
- Send a **photo or PDF**: "what's this?" / "add this receipt to my notes". It's kept on the server: "what files have I sent you?" / "delete that receipt photo".
- "send that as a teletype" / "as a green terminal" / "as a receipt". These are printout images in Berkeley Mono.
- "make a chart of ETH this week and send it" / "chart NVDA over a year" / "send me that as a CSV". Anything Mormo makes comes through as a file.
- "give me a link to that chart". A private tailnet link (a gallery for several files); a public link on share.pasiphae.io asks first.

## Sites (games, toys, demos)

- "make a little browser game where a bat dodges lanterns". It goes on `https://preview-mormo.pasiphae.io/<name>/`, which only works on your tailnet. Asking again with changes replaces it at the same link.
- "make the bat game public". After your **yes**, exactly the preview you tried is copied to `https://public-mormo.pasiphae.io/<name>/`.
- "what sites do you have?" / "take the bat game down"

Sites are static files: everything runs in the browser and loads only from the site's own host.

## Money (read from your own node)

- "what's my net worth?" / "how's my Aave position?" / "what did mysafe.eth do last month?". These come from Jovitrack.
- "how's ETH doing?" / "gas right now?"
- "what's in vitalik.eth?" / "did 0xabc… confirm?" / "who owns mywallet.eth?"
- "tell me when 0xabc… confirms" / "tell me if ETH drops below $1,900" / "alert me if cbBTC goes over $80k"
- "watch 0x123… as cold.eth". Mormo works out whether it's a Safe. Use "stop watching cold.eth" (needs your yes) or "what wallets do you watch?"
- "I'm about to execute a Safe tx". For the next hour your own transactions alert quietly.
- "what's on Coinbase?" / "Coinbase deposit address for USDC". Read-only: Mormo's key can't trade or move funds.

**On its own:**
- **mysafe.eth:** owner or threshold changes, module changes, unknown delegatecalls (critical); new proposals, executions and approvals (urgent).
- **mywallet.eth:** outgoing transactions and approvals (urgent).
- **Aave health:** below 1.6 notify, below 1.3 urgent, below 1.15 critical by default, with liquidation distance. mysafe.eth runs lower on purpose: 1.3 / 1.15 / 1.10. Set them in config under `[alerts.aave]` (defaults) and `[alerts.aave_wallets."<label or address>"]` (per wallet); each must be above 1.0 with critical < urgent < notify. Changing them doesn't re-send an alert for the tier a wallet is already in.
- **Prices:** ETH, BTC and main tokens moving 7% in an hour or 12% in a day.
- **Stablecoins:** USDC depegs.

## Trading bot (self-custody, one-day test)

- "set up the trading bot, withdrawals to 0x…": a fresh wallet just for the bot; you get a one-time passkey link by text
- "how's the bot doing?", "kill the bot", "pause the bot"
- "start the bot" / "withdraw the bot's funds" (both ask for your **yes**)

The dashboard (Mormo gives you the link) shows the deposit address with a QR code, balances, the position, trades with links, P&L vs just holding ETH, fees and gas, and Start / Pause / Kill / Withdraw. Every button asks for your passkey. Fund it from an exchange or a fresh address, never from mysafe.eth, mywallet.eth or another watched wallet: that would link them on chain. Leave at least 0.01 ETH for gas.

It trades ETH against USDC on CoW Protocol: EMA 9/21 cross with an RSI(14) filter on 15-minute candles, stop -2%, take +4%, one position of up to 90% of the balance. It skips trades where fees and gas would be over 0.5%, stops at 20 trades a day, waits when gas is over 30 gwei, and goes to USDC and pauses until the next day if it's down 10% on the day. Kill, or any unexpected error, sells everything to USDC. After 24 hours it goes to USDC, stops and texts you a report. Withdrawals only go to the address fixed at setup; changing it needs your passkey on the dashboard and then your **yes**. The private key can be exported once, from the dashboard, with your passkey.

## bort's portal

bort can run the trading bot: Start, Pause, Kill and Withdraw on its dashboard, each with his own passkey. Withdrawals still go only to your fixed address, and his page doesn't show it. Changing that address, exporting the key and managing users stay yours: the server refuses them for his session, whatever his browser sends. On the ops page he sees only the bot, host health and build status (number, state and time, no titles or logs). Mail, calendar, notes, your other wallets, approvals, reminders, the conversation and the log never reach his pages, and every other page on the server answers his session with 403.

- "invite bort" (asks for your **yes**): Mormo texts you a one-time enrollment link to forward to him. It works once, within 24 hours.
- "revoke bort": ends his sessions and deletes his passkey and any unused link at once. Invite him again to undo.
- Everything he does (registering, signing in, each control, anything refused) is stored and texted to you as a 🔔 notify alert (held during quiet hours, like other notify alerts).
- "vault share link": your private page for sending him a key or other secret (text, or a file up to 64 KB). Your browser encrypts it before upload; you get a link to send him, whose part after # is the key (the server never sees it), or choose a passphrase and tell him that separately. He opens it signed in to his portal (his list is at https://mormo.pasiphae.io/portal/vault/). By default it's view-once: deleted from the server as he opens it. Expiry 1 hour to 7 days (default 24h). The page lets you revoke and shows the log; you get a notify alert when he opens one or one expires unopened.

**Sharing the host with him in Tailscale.** The server stays on the tailnet; bort gets the host alone, not your tailnet:
1. In the Tailscale admin console, Machines → (the Mormo host) → ⋯ → **Share…**, and invite his email address (or copy the share link and send it). He signs in to Tailscale (his own free account) and accepts; the host then shows up on his devices. He sees no other machine of yours.
2. Add the grant for `autogroup:shared` from `docs/tailscale-policy.hujson` to the policy, so shared users reach the host on 443 (Caddy) only: no SSH, Syncthing or Mormo's own port. Without a rule for them, shared users can't connect at all.
3. Once he's connected, `tailscale status` on the host lists his device's 100.x address. Put it in `[portal] guest_ips` in `/var/lib/mormo/config.toml` and restart Mormo: requests from that device then reach only his pages, even without his session (for example `/status`, which lists your mail and calendar account names to any tailnet device).
4. Ask Mormo to invite bort and forward him the link. He opens it on the device, registers a passkey, then signs in at **https://mormo.pasiphae.io/bot/login**. The dashboard links to his ops page (https://mormo.pasiphae.io/ops).

Caddy's other names on 443 (preview-mormo, the RPC endpoint, Grafana) are reachable by Host to anyone with 443 on the host; Tailscale can't split one port by name. Keep Grafana behind its login, and remember the node's RPC answers whoever can reach it.

## Safe transfers (via Callisto)

- "send 500 USDC from mysafe.eth to alice.eth for the deposit"
- "propose 0.25 ETH from mysafe to mywallet.eth"
- "test tx: send 0.0001 ETH from mysafe.eth to itself"

"send 1 ETH from mysafe to coinbase" uses your Coinbase deposit address.

Mormo shows exactly what it will prepare and asks for your **yes**. Then it sends a Callisto proposal file and a paste line, and saves a copy to `~/Mormo/safe/`. Import it in Callisto, which re-checks, simulates and collects owner signatures. Mormo holds no keys and only prepares plain transfers. It never prepares anything that calls the Safe's own functions or changes its settings; a plain ETH self-send is fine.

## Travel

- "flights JFK to ATL dec 10, delta" → a flights report link (Google Flights data: every airline): each option with departure and arrival local times, connection times and its fares as booking links that open in the Delta or United app, the pick marked. Say "as a printout" for the greenbar MORMO WIRE // FLIGHTS image instead. Mormo doesn't sign in to airline sites or buy flights itself.
- "boutique hotel lower east side this weekend" or "the ludlow, sat-mon" → live rates from Google Hotels, including independents, and two or three picks with links to the hotel's own site and the major agencies. Booking through Mormo (below) needs a Nuitee business account. "book the second one" → Mormo locks the rate and sends an approval showing the hotel, dates, room, total, taxes at the hotel and cancellation terms. "yes CODE" books it on the card on your Nuitee account. Bookings over the limit (1500 USD by default) are refused.
- "my hotel bookings" / "cancel the boston hotel" (the cancellation also needs a code, and says whether it's still free).
- Flight-day help, for flights from your bookings: a check-in reminder 24 hours before with the airline's link, and on the day live status (delays, gate, cancellations) when a FlightAware key is set.
- "is my traveller profile complete?". Passport and Known Traveler details are set with `scripts/set-traveller.sh` in your own terminal, never in chat.
- Cars: research and links only.

## News

- "what's the news" / "news pdf today" → headlines from the outlets' own feeds (NYT, BBC, NPR, Guardian, WSJ, Bloomberg, Economist and others). Mormo reads the actual article before summarizing.
- "add the Financial Times feed" / "which news feeds do you read?"
- "send the morning wire as a teletype". Wires cover today only and take their weather from the weather tool.

## Standing tasks

- "every Monday at 9 check flight prices BTV→LIS for March and tell me if anything is under $500"
- "each morning check if <site> posted anything new about X"
- "when my family forwards a booking, add it and tell me". This wakes on mail from those senders instead of polling, and costs nothing until such mail arrives.
- "only between 8am and midnight" keeps a task's runs inside those hours.
- "what tasks do I have?" (with each task's runs and cost so far) / "cancel task 3"

Each run happens in its own conversation and stays quiet unless there's news.

## Secret store (cards, passport, door codes)

- "store my Amex number" / "save the door code for the cabin". Mormo sends a one-time form link (tailnet only, 15 minutes). The value never goes through the chat, and Mormo's model never sees it.
- "what do you have stored?" lists labels, and the last 4 for longer values.
- "show me the door code" (needs your **yes**). You get a one-time link that shows it once and expires in 5 minutes.
- "delete the old card" (needs your **yes**).

## Modes

- "smart mode" uses Opus for every reply (about twice the cost). "fast mode" uses Opus with fast output (quicker, about 4x the cost). "back to normal" returns to standard: Sonnet, consulting Opus on hard questions.
- Smart and fast go back to standard after a day. "smart mode for 3 hours" sets a time; keeping it on longer than a day, or for good, asks for your **yes**.
- "what mode are you in?" Standing tasks always run standard.

## Changing Mormo itself

- "add a /weather command" / "make the brief skip empty sections". Mormo shows the exact brief it will hand over and asks for your **yes**. In the app, the brief is folded behind "Full brief" on the approval card.
- A sandboxed builder (Claude Code, running as a separate user) makes the change on a branch and runs the typecheck, tests and behaviour suite. It takes 5 to 30 minutes and costs about $1 to $8.
- Mormo then sends a short card ("Self-edit #57 ready: …", the commit and diff_hash, a link to the review page) and the ship approval, which spells out the files, checks, diff link and diff_hash and flags safety-critical files. The builder's summary, file list, test counts and logs are on the review page. "ship it" asks for your **yes** on that exact diff. Mormo restarts while it deploys, and the change is rolled back if it doesn't verify.
- "what self-edits are there?" / "show the test log for #4" / "revert #3". A revert goes through the same checks and ship approval.

The builder can't change the self-edit pipeline, deploy units or host scripts.

## What we've done

- "what did we do last week?" / "did the email to Ann go out?" / "what have I shipped this month?" / "any hotel bookings since October?". Every approval is logged on the server with what it was, whether it completed, failed, was declined or expired, and links to what it made (the self-edit's review page, the vault doc, the published URL).
- "any failed or denied approvals this month?" / "the next page". Mormo can filter by outcome, combine filters with any instead of all, and page through long results.
- Mormo also gives you the private activity page on mormo.pasiphae.io (tailnet only, signed link), which lists everything, newest first, 50 to a page. A plain form (no scripts) narrows it:
  - **Search** over the summary, detail and type. Every word must match; tick "any word" or type `OR` (`Lisboa OR Porto`) to match any. `"quoted phrases"` stay together.
  - **Type** and **outcome** (completed, failed, denied, expired): tick several to see any of them.
  - **When:** last 24 hours, 7 days, 30 days or all time, or from/to dates (your timezone, both days included; dates win over the preset). The date range always applies.
  - **Combine filters:** match all (search AND type AND outcome) or match any (OR).
  - Active filters show as chips above the results with the count; tap one to drop it. The whole view is in the link, so you can bookmark it.
- Approval codes and secret values are never stored. Self-edits and approvals from before the log existed were filled in from the self-edit records and the last 30 days of approvals.

## Watching Mormo work

- "ops page?". A private link to mormo.pasiphae.io/ops (tailnet only, signed link; refused on any public host). Read-only, refreshing every 5 seconds (tap "pause refresh" to read). It shows whether a turn is running and which tool call it's in, the last 50 tool calls, the mode, every background loop (triage, follow-ups, fleet checks, tasks and watches, reminders, brief, voice transcription, the self-edit watcher, Jovitrack) with its state, last and next run and last error, self-edit builds with a live log tail, standing tasks and their cost, reminders, pending approvals (type and one line, never the code), spend by kind, host health, and the last 200 log lines filtered by level.
- No content reaches it: task results show only whether a run texted you, and the log tail keeps event names and plain fields, with message text, mail, codes and anything secret-shaped removed. A part that can't be read shows "unknown" and the rest still loads.

## Briefs, reviews and costs

- **Built-in morning brief:** off by default (`[brief] enabled` in config.toml), since standing brief tasks do this now. When on, it comes at `[brief] time` (08:00) with today's calendar, mail that needs action, follow-ups, alerts, reminders, and yesterday's API cost.
- **Brief pages:** a brief can come as a private web page instead of a long text: Mormo writes its content as HTML with `brief_publish`, shown in the one shared look of `docs/style-guide.md` (its own styles are dropped), and texts you the link. It works from standing tasks too, with no approval: the page is tailnet-only behind a signed link, and runs no scripts and loads nothing from outside. Each page has a small "← all briefs" link at the top.
- **Reports:** weather, flights, news wires and price charts come as one link to a private report page plus a line or two in the chat. Every report has the same plain look as the rest of the private app (black on white like rendered markdown, dark when your phone is, numbered sections, plain tables, lists and links): weather shows alerts first, then the four periods as a table; flight options are listed with the pick marked "(pick)"; charts are a plain one-line plot. Each page links home (latest reports and briefs, the activity log) and to the **reports archive**, filterable by kind. Built by `report_publish` from plain-text fields into a fixed template: no scripts, nothing external, tailnet-only, signed links. Greenbar/telex images and PDFs only when you ask for them.
- The **briefs archive** (also a signed tailnet link) lists every brief, newest first, grouped by date with the time, kind and title; 50 to a page with Newer/Older links, and All / Morning / Evening / Other filters. Briefs are kept for good.
- "send me Tuesday's brief" / "last week's evening briefs". Mormo looks them up with `brief_list` and sends the link.
- **Weekly review on Sunday at 18:00:** Done, Slipping and Next week, written to `briefs/week-…md` in the vault, with a short summary texted.
- "what did you cost this week?" / "what's costing the most?". An alert fires when a day passes `[spend] daily_alert_usd` in config.toml ($60 by default).

## Notifications from the app

The app at mormo.pasiphae.io can notify you itself, so Signal's notifications can go off.

- **Turn them on:** open the app (on iPhone, from the Home Screen icon: iOS 16.4 or later, and only
  an installed app can notify), scroll under the chat to **Settings**, tap **Turn on
  notifications** and allow. Do it once on each device: the iPhone, and any desktop browser.
- **Send test notification** right under it checks that this device gets them.
- What is pushed: everything Mormo sends you on its own or in reply: replies, reminders, alerts
  (urgent ones repeat until you `ack`), approval requests, briefs and task results. Nothing is
  pushed while the app is open on screen, since you see the message there, except urgent and
  critical alerts.
- A notification shows a short preview at most: no links, approval codes or long numbers. For
  a card it is the card's title and its status ("Self-edit #57 · ready").
  Tapping it opens the chat; an approval opens on its card, where you approve with your passkey.
- **Signal also gets:** *Everything* (the default), *Urgent and critical alerts only*, or
  *Nothing*. Whatever you pick, Signal still gets any message a notification couldn't reach (no
  device subscribed, or every push failed), messages with files, and replies while you're
  writing to Mormo on Signal (for half an hour after your last Signal message).
- **Turn off here** stops this device. **Turn off on all devices** stops every one; use it if
  Mormo tells you notifications were turned on somewhere you don't recognize.
- A device that's gone (app deleted, notifications switched off in iOS Settings) is forgotten
  the next time a push to it fails.

## Alerts

| Level | Behaviour |
|---|---|
| info | Kept for the brief only |
| notify | One message; held during quiet hours |
| urgent | Sent right away and repeated every 10 minutes until you `ack` |
| critical | Urgent, plus a Pushover emergency page that rings through silent mode and repeats every minute |

Sources: wallets, Aave, prices and depegs, security email, your Signal safety number changing,
Mormo's own health (Signal, Bridge, calendar, Jovitrack, Erigon, Syncthing, Whisper, backups),
pasiphae-watch's node, site and disk checks, and API spend. Ask "what alerts are open?" or "explain
alert 12" anytime.

With notifications on in the app, each alert is also a push (its title and "Alert #12 · urgent"),
and each urgent repeat is pushed again until you `ack`.

## Cards for what Mormo sends on its own

Build results, ship outcomes, approval requests, alerts (bookings, invites and flight changes
included), standing task results, reminders and expired approvals come as a short card: a title,
its number and status ("Self-edit #57 · ready", "Alert #12 · urgent"), a sentence or two, the time,
and one link to its private page. Hashes (commit, diff_hash, tx) show short in the app, like
`de8ab11…`; tap one to see it whole and copy it. The full detail is on the linked page: the review
page for a self-edit, and on mormo.pasiphae.io `/alerts/12`, `/approvals/12` and `/tasks/3` for
the rest. Approval requests still spell out exactly what you're approving (recipient, amount,
address, diff and diff_hash) in the message itself; the link only adds the batch's page. Signal
gets the same card as a few plain lines.

Silencing works anywhere and stops everything: `ack` in Signal, the app or the dash chat, **Silence** in the
dash's Mormo tab, or **Acknowledge** on the Pushover page. Any of them stops the Signal repeats and the
phone page. `/testpage` sends a test page.

## Fleet

- "is the server ok?" / "fleet status" / "was anything down overnight?" / "uptime of Jovitrack this week?"

These are checked every 5 minutes by default, in code and without the model:

- **The host:** uptime, load, disk and memory, a pending reboot, unattended-upgrades errors.
- **Mormo:** uptime, version and its last shipped self-edit.
- **Ethereum node:** latest block and its age, peers, syncing.
- **Jovitrack:** whether its API answers.
- **Anthropic API:** whether Mormo's own calls are getting through.
- **Research runner:** its worker's heartbeat and queue.

Each target is up, degraded or down. It's degraded when a disk or memory is under 10% free, the
load is over 2 per CPU, a reboot is over 36 h overdue, there's an upgrade error, a block is over
2 minutes old, the node has no peers or is syncing, the certificate has under 14 days left, or an
answer took over 10 s. A target is down when it doesn't answer, the site returns 5xx or an expired
certificate, or the node's latest block is over 5 minutes old. The answer shows the current status
and, for any period, uptime % and outage windows. Time when Mormo itself was off counts as Mormo
down. It counts as the host down only if it rebooted, and as unknown for the rest.

A target down for two checks in a row sends a notify alert, which turns urgent after 10 minutes,
and you get one "back up" message when it recovers. There are no fleet alerts for the host or
Mormo, which pasiphae-watch and Mormo's health checks already cover. The Ethereum node and
Jovitrack stay quiet while their own health alert is open. Targets are set under `[fleet]` in
config.toml; a website is an `https` target (HTTPS status, latency, certificate expiry). Taking a
target out stops its checks and closes its open alert; its past checks stay in the database.

## On the host: the `mormo` command

Logged in to the host, `mormo chat` talks to Mormo in the terminal: the same conversation and tools
as Signal, and alerts or build notices that arrive meanwhile print inline. `mormo chat "message"`
sends one message and prints the reply. `mormo status` shows uptime, version, mode, fleet, builds,
pending approvals and today's spend; `mormo approvals`, `mormo tasks`, `mormo reminders` and
`mormo logs -f` list the rest (each takes `--json`).

Approval codes never show in the terminal: the code still comes to your phone, and
`mormo approve K7RA` (or `except 2`, `only 1`) / `mormo deny K7RA` answers with it. A bare "yes"
in the terminal approves nothing. While you chat there, replies stay there; anything carrying a
code or a file also goes to your phone. Your login needs to be in the `mormo-cli` group; setup is
in `cli/README.md`.

## Elsewhere

- **pasiphae-dash → Mormo tab:** open alerts (with **Silence**), approvals, failing checks, reminders, tasks, recent docs (click to open in Zed), watched wallets.
- **pasiphae-dash → Chat with Mormo:** a chat window on the Mac. Everything works there as on Signal, approvals included (`yes CODE`). While the window is open, replies come there; close it and they go back to Signal. Messages are signed by a key in the Mac's Secure Enclave, timestamped, single-use, and travel over TLS inside the tailnet. A new Mac pairs with `scripts/pair-dash.sh`.
- **Backups:** encrypted nightly to a private bucket. `scripts/restore-test.sh` proves the newest one restores, using the key that lives only on your Mac.
