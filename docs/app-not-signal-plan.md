# App, not Signal: plan

Scoping only: this build changes no code. Signal is in Mormo's core because it started as a way
to text the server. This plan makes the core channel-agnostic, makes the private app at
mormo.pasiphae.io the primary client, and turns Signal and iMessage into optional adapters, off
by default. It builds on [generalization-plan.md](generalization-plan.md): the app channel is
what a new install gets without registering a phone number, and Signal becomes one more optional
module in that plan's registry (its Build 4).

Line numbers are as of this writing. Each build below re-greps its own area before changing it.

## 1. Inventory

### Summary

| # | Area | Where it sits today |
|---|---|---|
| A | Channel interface and routing | `src/channels/`, the channel block of `src/main.ts` |
| B | Inbound messages | Signal's event stream, the iMessage relay, the dash window |
| C | Outbound texts | one `send(text)` for replies, notices and everything proactive |
| D | Attachments and voice notes | paths handed over by each channel, read by `fileToBlocks` |
| E | Approvals by code | the code is found in outbound text by a regex and typed back |
| F | Alerts | notify and urgent go over the channel; critical also pages Pushover |
| G | Reminders, nudges, briefs, tasks | the scheduler and followups call `send` |
| H | Files to the owner (send_file) | staged in an outbox for signal-cli, sent as attachments |
| I | Links "texted to the owner" | passkey, password and portal enrollment links |
| J | The Mac chat window (pasiphae-dash) | its own `/dash/` API, device-key auth, a fallback channel |
| K | Owner identity and auth assumptions | comments, the prompt, config checks, the identity watch |
| L | Signal housekeeping | avatar, backup, health checks, deploy units, docs |

### A. Channel interface and routing

- `src/channels/types.ts:1`: "A channel is how Mormo reaches its owner. Signal first"; the
  contract that a channel only delivers messages it has authenticated as the owner.
- `src/channels/types.ts:21`: `Channel` is `start`, `send(text, files)`, `available`, `typing`,
  `stop`. Everything outbound is a plain string; there is no notion of an approval or an alert.
- `src/channels/types.ts:35`: `chunk()` splits at 1800 characters, a Signal-sized limit.
- `src/channels/multi.ts:10`: `MultiChannel` sends to whichever channel the owner last wrote on,
  remembered in `kv` as `channel.last`, and falls back to the others.
- `src/config.ts:124`: `channel.kind` is `signal`, `imessage` or `console`, default `signal`.
- `src/config.ts:127`, `src/config.ts:134`: the `[imessage]` and `[signal]` blocks.
- `src/config.ts:360`: refuses to start with `kind = "signal"` and no owner allowlist.
- `src/main.ts:498`, `src/main.ts:516`: the Signal and iMessage channels are built here.
- `src/main.ts:533`: the configured kind goes first in the list.
- `src/main.ts:537`: the dash channel is added when a device key is registered.
- `src/main.ts:554`: the one `channel` everything uses.

### B. Inbound messages

- `src/channels/signal.ts:36`: `isOwner` accepts a direct data message from an allowed number
  or UUID, with text or an attachment.
- `src/channels/signal.ts:57`: the signal-cli daemon URL must be loopback.
- `src/channels/imessage.ts:31`: `acceptRelayEvent` accepts iMessage (not SMS) from an owner
  handle; `src/relay/chatdb.ts:7` reads only 1:1 incoming iMessages on the Mac.
- `src/dash.ts:133`: a message typed or dropped in the dash window.
- `src/main.ts:512`: a heads-up when a stranger messages "Mormo's Signal number".
- `src/main.ts:764`: every channel's messages go through one handler, which cuts card numbers
  before anything is stored.
- `src/main.ts:594`: `handle()`: ack, approvals, slash commands, then the model.

### C. Outbound texts

- `src/main.ts:568`: `send()`, the one path out for everything that is not a file.
- `src/agent/agent.ts:28`: `asMessage` turns a turn's result into the text the owner reads,
  approvals included.
- `src/apihealth.ts:152`, `src/apihealth.ts:173`, `src/apihealth.ts:217`, `src/apihealth.ts:242`:
  outage and recovery texts, sent in code because the model is what is down.
- `src/agent/prompt.ts:53`: links go alone on their own line because long links stop being
  tappable in Signal; `src/integrations/serpapi.ts:238` shortens links for the same reason.
- `src/main.ts:594`, `src/main.ts:660`: typing indicators.

### D. Attachments and voice notes

- `src/channels/signal.ts:127`: Signal attachments are paths in signal-cli's data folder.
- `src/channels/imessage.ts:142`: iMessage attachments are downloaded from the relay.
- `src/dash.ts:126`: dash files are stored under Mormo's home with a random id.
- `src/main.ts:669`: `fileToBlocks` reads each one (`src/agent/attachments.ts:88`): images and
  PDFs go to the Files API, audio to the transcriber.
- `src/agent/attachments.ts:27`, `src/agent/voice.ts:10`: the audio formats are named by
  channel (Signal's m4a, iMessage's CAF).
- `src/main.ts:192`: whisper transcription runs on the server; the transcript stands in for the
  owner's message.
- Photos the owner sends are not kept as files Mormo can publish: `file_publish`
  (`src/tools/index.ts:235`) only takes files code execution produced.

### E. Approvals by code

- `src/agent/actions.ts:16`, `src/agent/actions.ts:43`: the code alphabet and `newCode()`.
- `src/agent/actions.ts:19`: a batch expires 30 minutes after its first item.
- `src/agent/actions.ts:91`: `parseReply` reads "yes CODE", "no CODE", and item picks.
- `src/agent/actions.ts:134`: `select()` applies "all but 2" or "only 1 and 3".
- `src/agent/actions.ts:7`: the comment that only messages on the owner's authenticated channel
  reach `parseReply`.
- `src/agent/agent.ts:46`, `src/agent/agent.ts:51`: the approval text with "Reply yes CODE".
- `src/main.ts:382`: the bot's withdrawal-address change, a code made in code as the second
  factor after the dashboard passkey.
- `src/main.ts:808`: the `code_ship` approval for a finished build.
- `src/main.ts:564`, `src/main.ts:569`: `lastOutbound` finds codes in outbound text by regex, so
  a bare "yes" can only mean the one approval just sent.
- `src/main.ts:577`: approvals are matched in code before the model sees the message.
- `src/agent/approval.ts:4`: approval text is clipped because it goes to a Signal chat.
- `src/ops.ts:76`, `src/ops.ts:290`: the ops page strips codes; "approving stays in the chat".

### F. Alerts

- `src/alerts/alerts.ts:8`: notify is one Signal message, held through quiet hours; urgent is
  sent now and repeated every 10 minutes until "ack".
- `src/alerts/alerts.ts:119`: `deliver` calls the channel's `send`.
- `src/alerts/alerts.ts:217`: `parseAck` reads "ack" in chat; `src/dash.ts:247` acks from the
  dash.
- `src/alerts/alerts.ts:228`: `PushoverPager` pages critical alerts with generic text ("Check
  Signal", `src/alerts/alerts.ts:230`).

### G. Reminders, nudges, briefs and tasks

- `src/tools/index.ts:53`: reminders are something "Mormo will text the owner".
- `src/proactive/scheduler.ts:200`: reminders fire as a text.
- `src/proactive/followups.ts:237`: nudges for replies owed, raised as notify alerts.
- `src/proactive/scheduler.ts:262`, `src/proactive/scheduler.ts:279`: watches and standing tasks.
- `src/proactive/scheduler.ts:439`: the weekly review.
- `src/proactive/scheduler.ts:663`, `src/proactive/scheduler.ts:698`: the morning brief.
- `src/magnet.ts:93`: torrent completion texts.

### H. Files to the owner (send_file)

- `src/tools/index.ts:204`: `send_file` sends code-execution files "directly in this chat".
- `src/tools/types.ts:68`: `sendToOwner(text, files)` in the tool context.
- `src/main.ts:165`, `src/main.ts:168`: files are staged in `outbox/` because signal-cli can't
  see Mormo's private `/tmp`, then deleted after sending.
- `src/tools/index.ts:294`: `render_printout` also sends an image in the chat.

### I. Links texted to the owner

- `src/tools/app.ts:11`, `src/tools/app.ts:29`: app passkey and password links.
- `src/app-password.ts:17`: the password never goes through the chat; the link does.
- `src/tools/bot.ts:47`, `src/bot/runtime.ts:30`: the bot's passkey enrollment link.
- `src/tools/portal.ts:30`, `src/tools/portal.ts:60`, `src/portal.ts:134`: portal enrollment
  links to forward, and portal actions texted as notify alerts (`src/portal.ts:33`).
- All of these assume the chat channel is the trusted way to put a one-time link in the owner's
  hand. Without Signal, something else must be.

### J. The Mac chat window (pasiphae-dash)

- `src/dash.ts:9`: the dash signs every request with a Secure Enclave key (`DashAuth`,
  `src/dash.ts:43`), inside TLS inside the tailnet.
- `src/dash.ts:102`: `DashChannel` counts as reachable only while the window polls; otherwise
  `MultiChannel` falls back to Signal.
- `src/dash.ts:201`: `handleDash`, its own API under `/dash/`.
- `src/main.ts:541`: the route, with ack and event recording.

### K. Owner identity and auth assumptions

- `src/agent/prompt.ts:18`: Mormo "talks to exactly one person, the owner, over an end-to-end
  encrypted messaging channel".
- `src/channels/types.ts:3`, `src/agent/actions.ts:7`: authentication is the channel's job.
- `src/channels/signal.ts:7`: Signal's sealed sender and identity keys are what authenticate.
- `src/proactive/scheduler.ts:312`, `src/channels/signal.ts:165`, `src/main.ts:761`: every 10
  minutes, is the owner's Signal identity still `TRUSTED_VERIFIED`? A change is critical.
- `src/portal.ts:32`, `src/tools/portal.ts:6`: managing portal users is reachable only from the
  owner's channel.
- `src/app.ts:18`: the app already signs the owner in with a passkey and a session cookie;
  `src/app.ts:93` sets that cookie `SameSite=Lax`.
- `src/bot/passkey.ts:4`: passkey ceremonies bound to one exact action, used by the bot
  dashboard. `src/bot/passkey.ts:68` uses the origin's host as the relying party.
- `src/pages.ts:79`, `src/pages.ts:176`: the pages server answers tailnet peers only;
  `src/ops.ts:40`: `privateRequest` also needs the private host.
- `src/secrets.ts:12`: secrets never go into "a Signal message".

### L. Signal housekeeping

- `src/main.ts:772`: Mormo's Signal avatar, set on every start (`src/icons.ts:11`).
- `src/main.ts:698`: the signal-cli health check; `src/alerts/health.ts:60` labels its updates.
- `src/backup.ts:68`: a consistent copy of signal-cli's databases in the nightly backup.
- Outside `src/` (the builder can't change `deploy/` or `scripts/`): `deploy/signal-cli.service`;
  `deploy/mormo.service` (`Wants=` and `After=` on signal-cli); `deploy/firewall.sh` (the
  loopback rule for signal-cli's port); `docs/SIGNAL.md`, `docs/imessage.md`, `docs/setup.md`,
  `config.example.toml`, the README.

## 2. Target design

### The core

One outbound type instead of a string. Every producer says what it is sending:

| Kind | Producers today | App | Push | Adapters (Signal, iMessage) |
|---|---|---|---|---|
| `reply` | owner turns, slash commands | chat | only if the app isn't open | text, as today |
| `approval` | `asMessage`, the withdrawal change, `code_ship` | approval card with Approve | yes | text with the code, as today |
| `alert` | `Alerts.deliver` (notify, urgent) | chat, marked | yes; urgent repeats until acked | text, as today |
| `reminder`, `nudge`, `brief`, `task` | scheduler, followups, magnet | chat | yes, respecting quiet hours | text, as today |
| `notice` | outage texts, ship and build notices | chat | yes | text, as today |
| `link` | enrollment links (area I) | shown in the app, never to the model | yes ("a link is waiting") | text, as today |

- **Messages.** Every outbound and inbound message is written to one durable table (the
  dash's `dash_messages`, generalized into `chat_messages` with kind, text, file ids, approval
  batch and timestamps). The app reads it; adapters are told about new rows. Delivery no longer
  depends on a transport being up, which also closes two of Signal's known weaknesses
  (`docs/SIGNAL.md`: lost sends while signal-cli is down, possible loss during restarts).
- **Attachments.** Inbound files from any client land in one owner file store (Mormo's home,
  0700, random ids, a type sniffed from the bytes, size caps), and reach `fileToBlocks` as today.
  Outbound files (`send_file`, printouts) go to the same store and are served to the app with the
  dash's `fileTypeHeaders`, so nothing renders as a page on Mormo's origin.
- **Approvals.** Batches, codes, items, the 30-minute expiry and `select()` stay exactly as they
  are in `src/agent/actions.ts`. What changes is the client: an approval message carries its
  batch, not just text with a code in it, and `lastOutbound` reads that field instead of a regex.
- **Notifications.** A notifier takes an outbound row and decides push or not (quiet hours,
  severity, whether the app is open), with Pushover kept for critical pages.
- **Routing.** A router replaces `MultiChannel`: the app always gets every row; push gets the
  kinds above; each enabled adapter mirrors rows and feeds inbound messages into the same
  `handle()`. There is no "last channel": the app is always there.

### The app as primary client

- **Chat page.** `/app/chat` in the existing app, behind `requireSession` and `privateRequest`.
  A web app manifest and a service worker make it installable on the iPhone home screen. The
  service worker caches the page shell and icons only, never messages or files. New messages
  arrive by polling or a long-poll on the same API the Mac window uses.
- **Web push.** The PWA subscribes after the owner taps "Turn on notifications" (iOS asks only
  for an installed home screen app and only on a tap). Mormo keeps VAPID keys in `secrets/`
  (0600), encrypts each payload per RFC 8291 with `node:crypto` (no new dependency), and sends
  only generic text: "New message", "Approval waiting", "Reminder", "Morning brief", "Alert #12".
  Tapping opens the right page, which loads the content over the tailnet. Dead subscriptions
  (404 or 410) are deleted and raise an alert on the other paths.
- **Approvals.** The card in the chat and the push both open `/app/approve/<batch>`. The page
  shows the batch from the database, rendered with `approvalText` as today and escaped, with a
  checkbox per item (unticking an item is "all but N"). Approve starts a passkey ceremony bound
  to the batch code, the input hash of every ticked item, and the selection; Face ID or the
  passcode is required every time. On a valid assertion the server runs the same path a typed
  "yes CODE" runs today (`agent.approveAndContinue(code, pick)`), with the same claim,
  hash check, audit row and activity log. Decline needs only the session: it can't cause a side
  effect. Expiry is the batch's own; an expired batch shows "expired" and has no button.
- **Voice notes and photos.** A record button (`MediaRecorder`, which on iPhone gives AAC in mp4,
  a format whisper's ffmpeg step already reads) and a photo picker that accepts the camera. Both
  upload to the owner file store; photos are then publishable: `file_publish` accepts owner
  file ids as well as code-execution ids, private by default, public only with an approval as
  today.
- **The Mac window.** pasiphae-dash calls the same chat, file and ack endpoints. It keeps its
  Secure Enclave device key as its way to authenticate (it is stronger than a cookie and needs no
  browser), accepted by the app API alongside the session. For an approval the window opens the
  approval page in the browser, where the Mac's passkey (Touch ID) signs it. `/dash/` stays as
  an alias until the owner has updated pasiphae-dash.

### Signal and iMessage as adapters

- An adapter implements the existing `Channel` contract (start, send, typing, stop) plus a
  render step from the outbound kinds above to text. Its inbound messages go through the same
  owner checks they have today (`isOwner`, `acceptRelayEvent`).
- Config: `[app] chat = true` and `[adapters] enabled = []` by default; `enabled = ["signal"]`
  turns Signal on with its existing `[signal]` block. `channel.kind` is read as an alias for one
  release, with a warning on the ops page. The owner's config enables Signal until the migration
  (section 4) turns it off.
- With no Signal adapter: no identity watch, no avatar, no signal-cli health check, no
  signal-db in the backup. With no adapter at all, Mormo still runs, which is what a new install
  in the generalization plan gets.
- Typed codes are accepted only from an adapter that authenticates the sender itself (Signal,
  iMessage) and from `--console`. They are not accepted from the app chat: there, approvals are
  passkey taps (see section 3).

## 3. Security

### What is lost with Signal

Signal gives Mormo two things. First, content encrypted from the owner's phone to signal-cli
on ganymede, relayed by servers that can't read it. Second, a verified identity for the owner's
phone: a safety number checked by hand, signal-cli set to never trust a new identity, and a
critical alert when it changes. The phone number is the account; a SIM swap alone can't take
it over, but the identity watch is what notices an attempt.

### What replaces it

- **Confidentiality in transit.** The app's traffic is WireGuard (the tailnet) around TLS
  (Caddy, mormo.pasiphae.io). Both end on ganymede, where signal-cli's encryption ended too, so
  against third parties on the network it is equivalent. No relay holds message content: Tailscale's
  relays see only WireGuard ciphertext.
- **Who the owner is.** A passkey (bound to mormo.pasiphae.io, user verification required),
  then an HttpOnly, Secure session cookie checked against the database on every request
  (`src/app.ts`). The tailnet ACL (`docs/tailscale-policy.hujson`) decides which devices can
  reach the pages server at all. Recommend turning on Tailnet Lock, so a compromised coordination
  server can't add a node on its own.
- **Replacing the identity watch.** A notify alert, on every path, for each new passkey, each
  new session (device and time), each new push subscription and each new password. A new
  session from an unknown device is what a stolen credential looks like here.
- **Sessions.** The current 30-day session stays for reading. State-changing requests (send a
  message, upload, decline, ack) also need an `Origin` of exactly the app's origin and a JSON
  body or custom header, so a page on another origin can't make them. This matters because the
  cookie is `SameSite=Lax` and Mormo itself publishes pages on the same site
  (preview-mormo, public-mormo and share hosts under pasiphae.io), so same-site requests would
  carry the cookie. The PWA has its own cookie jar on iOS; signing in there is a separate
  session the owner can see and revoke. A lost phone: revoke all sessions from the app or the
  console, remove the device from the tailnet, delete the passkey from the keychain.
- **At rest on the phone.** Signal keeps history in its own encrypted store. The app keeps none:
  no messages or files in the service worker cache, localStorage or IndexedDB.
- **Push.** Apple's push service carries the notifications. Payloads are encrypted to the
  subscription (RFC 8291) and carry only generic text, so Apple sees timing and count, not
  content.

### Remote access off the tailnet

| Option | What it means | Risk |
|---|---|---|
| Stay tailnet-only (recommended) | Tailscale on the iPhone, set to connect on demand; push still arrives without it | Chat and approvals are unreachable when Tailscale can't connect (some captive or filtered networks). Pushover pages for critical alerts still arrive. Nothing new is exposed to the internet. |
| A public login | A separate host name reachable from the internet, passkey-only | Every pre-auth endpoint (WebAuthn, login, enrollment) faces the internet: scanning, brute force, denial of service, and any bug in `requireSession` becomes remotely exploitable. `privateRequest` and the `?k=` signed links assume tailnet-only and must never be served there. |

If a public login is ever wanted, it should be its own later plan: a separate host serving
only chat, approvals and push endpoints, passkeys only (no password login), no portal, no
signed links, rate limits in front, and an alert on every sign-in.

### How approvals stay unforgeable by the agent

- Approvals stay code-checked. The code, the batch, the hashes and the expiry are made and
  checked in `src/agent/actions.ts`, as today. No tool gives the model a way to start a
  ceremony, read a challenge, or reach `/app/approve/`. A test pins that no tool's code imports
  the approval route or the passkey verifier.
- A session alone can't approve. Every approval needs a fresh assertion from a passkey whose
  private key is on the owner's device, with Face ID or the passcode. The server keeps the
  challenge (single use, 2 minutes, never longer than the batch's expiry) together with what it
  approves; the browser sends only the assertion, and the server runs the stored action, as the
  bot dashboard does today.
- The challenge binds the input hashes. If an item changes after the page was shown, the hash
  check fails and nothing runs.
- The relying party is the app's own host and the origin is checked exactly
  (`src/bot/passkey.ts:152`), so a page Mormo publishes on a preview, public or share host can't
  run a ceremony for the app even though it is on the same site.
- Only the owner's passkeys count. A portal user's passkey is refused (`verify` checks the user).
- No approval by link: a push or a chat card opens a page; a GET never approves (link
  previews and prefetch can't approve anything).
- Typed codes stay off the app chat, so a stolen cookie or a cross-site request can't type
  "yes CODE".
- The bot's withdrawal-address change today uses two independent factors: the dashboard passkey
  and a code in Signal. With approvals as passkey taps both factors are the same passkey. Until
  the owner decides (section 6), the change keeps needing a Signal code while Signal is on, and
  a second, different passkey (another device) once it is off.
- Untrusted content stays wrapped. App messages are the owner's own words, as Signal messages
  are; files the owner sends reach the model as today; mail, web and tool text are still wrapped.
  The approval page shows clipped fields and warnings exactly as the chat text does, escaped.
- Nothing private leaves the server. Push text is generic; content is fetched over the tailnet.
  Uploaded files stay in Mormo's home. Enrollment links are shown in the app, never to the model.

## 4. Migration with no lockout

The rule at every stage: the owner always has at least two working ways in, and Pushover still
pages critical alerts on its own.

| Stage | What changes | Proven when | Rollback |
|---|---|---|---|
| 0. Today | Signal primary, dash window as a fallback | | |
| 1. App beside Signal | Builds 1 to 7 ship. The app gets every message and push; Signal keeps getting everything too, and typed codes keep working there. | On the owner's phone: chat both ways, a voice note, a photo, a published photo, a push for each kind (a `/testpush` command), an approval approved by passkey, one declined, one left to expire, an urgent alert acked in the app, the Mac window on the new API. Then a week of daily use with no missed push. | Set `[app] chat = false` and `push = false`; Signal was never off. |
| 2. Signal as an adapter | `[adapters] enabled = ["signal"]` with Signal mirroring only alerts, approvals and links (owner's choice). Push is the primary notifier. | Another week without needing Signal for anything. | Set Signal back to mirror everything; nothing else changes. |
| 3. Signal off | `enabled = []`. The owner stops signal-cli but keeps its data folder and number for 30 days. | 30 days. | Start signal-cli, set `enabled = ["signal"]`. Its keys are untouched, so the safety number is the same. |
| 4. Clean up | The owner unregisters the number, deletes signal-cli's data, removes the unit. Old backups with Signal keys age out. | | Re-register from scratch (a new safety number). |

Recovery when every passkey is lost, after stage 3: the password sign-in (set while Signal was
still on), and a console command over SSH on the tailnet that prints a one-time enrollment link
to the terminal (Build 8). Both must be tested on the phone before stage 3.

## 5. Build plan

Each build fits one builder run, ships on its own, and changes nothing the owner sees until
the config turns it on. None touches `src/selfedit.ts`, `src/tools/selfedit.ts` or the shipper:
a passkey approval of `code_ship` records the same approved diff hash Mormo records today, so
the shipper's checks are unchanged.

### Build 1. Outbound kinds and the message store

Add the outbound type (section 2) and `chat_messages`; `send()` takes it; `asMessage`, the
withdrawal change and `code_ship` produce `approval` with the batch; `lastOutbound` reads it
instead of the regex. Signal, iMessage and the dash render text exactly as today.
Tests: every kind renders byte-identical to today's text; bare "yes" still targets only the
last single approval; the regex is gone; rows are written for both directions.
Touches: `src/main.ts`, `src/channels/`, `src/agent/agent.ts`, `src/alerts/alerts.ts`,
`src/proactive/scheduler.ts`. Owner by hand: nothing.
Done when: typecheck and tests pass and a live Signal approval works unchanged.

### Build 2. Chat page and app channel

`/app/chat`, manifest and service worker (shell only), `GET /app/api/messages?after=`,
`POST /app/api/messages`; an app channel that is always available and feeds `handle()`. Typed
codes from the app get "approve with the button" and are never parsed. Off unless
`[app] chat = true`.
Tests: no session is 401, a portal user is 403, a wrong or missing `Origin` is 403, a typed code
approves nothing, the CSP has no inline script, the service worker caches no API path.
Touches: `src/app.ts`, a new `src/channels/app.ts`, `src/main.ts`. Owner by hand: turn it on,
add to home screen, sign in inside the PWA.
Done when: a message typed on the phone gets a reply in the app and in Signal.

### Build 3. Uploads, voice notes and files in the chat

Upload endpoint with caps; the owner file store; record and photo buttons; outbound files
(`send_file`, printouts) shown in the chat, served with `fileTypeHeaders`. The outbox staging in
`src/main.ts:165` stays for adapters only.
Tests: oversize and wrong-type uploads refused; an m4a from the recorder transcribes through the
existing path; an HTML upload is served as a download; file names are escaped.
Touches: `src/app.ts`, `src/channels/app.ts`, `src/agent/attachments.ts`. Owner by hand: nothing.
Done when: a voice note and a photo from the phone are answered.

### Build 4. Publishing the owner's photos

`file_publish` accepts owner file ids. Private by default; public still always needs an
approval and the same safe-type list.
Tests: an owner photo publishes privately; public needs approval; a guessed id or another
conversation's id is refused; the approval-flag snapshot is unchanged.
Touches: `src/tools/index.ts`, `src/share.ts`. Owner by hand: nothing.
Done when: "publish the photo I just sent" gives a private link that opens on the phone.

### Build 5. Web push

VAPID keys generated once into `secrets/` (0600); subscribe and unsubscribe endpoints;
RFC 8291 encryption; the notifier for the kinds in section 2 with quiet hours; urgent repeats
until acked; `/testpush`; dead subscriptions removed with an alert; a health check.
Tests: the RFC 8291 example vector; payloads contain only the fixed generic strings; quiet
hours hold notify but not urgent; a 410 deletes the subscription.
Touches: a new `src/push.ts`, `src/alerts/alerts.ts`, `src/proactive/scheduler.ts`, `src/app.ts`.
Owner by hand: tap "Turn on notifications" in the PWA. Outbound HTTPS to Apple's push service
is allowed by the current firewall; if an egress allowlist is ever added in `deploy/`, it needs it.
Done when: each kind arrives on the locked phone and opens the right page.

### Build 6. Passkey approvals

`/app/approve/<batch>`, item checkboxes, the bound ceremony (section 3), decline, expiry; the
approval card in the chat; push opens it. Typed codes keep working on Signal.
Tests: a valid assertion approves through the same claim path; a replayed, expired or
wrong-origin assertion fails; a portal user's passkey fails; an item changed after the challenge
fails the hash check; a tampered selection fails; a GET never approves; no tool reaches the route.
Touches: `src/app.ts`, `src/bot/passkey.ts` (a new purpose, same checks), `src/main.ts`.
Owner by hand: approve, decline and let one expire on the phone.
Done when: a `code_ship` approved by passkey ships, and the shipper's log shows the same hash
check as a typed approval.

### Build 7. The Mac window on the app API

`DashAuth` accepted on the app's chat, file and ack endpoints; approvals open the browser;
`/dash/` kept as an alias.
Tests: a signed request works on the new endpoints; replayed nonces and old timestamps fail; a
dash key can't approve.
Touches: `src/dash.ts`, `src/app.ts`. Owner by hand: update pasiphae-dash (its own repository)
to call the new endpoints.
Done when: the Mac window chats and acks through the new API.

### Build 8. Adapters, enrollment without Signal, recovery

The router replaces `MultiChannel`; `[adapters]` config with `channel.kind` as an alias;
identity watch, avatar, signal-cli check and the Signal backup only when the adapter is on;
enrollment links (area I) shown in the app behind a fresh passkey assertion, still never to the
model; alerts for new passkeys, sessions and subscriptions; a console command that prints a
one-time enrollment link; prompt line `src/agent/prompt.ts:18` no longer names an encrypted
messaging channel (one session reset, said in the ship notice).
Tests: with Signal on, the owner's fixture behaves as before; with no adapter Mormo starts and
reaches the owner in the app; links never appear in a tool result; the console command refuses
to run as anyone but the mormo user.
Touches: `src/main.ts`, `src/channels/`, `src/config.ts`, `src/backup.ts`,
`src/proactive/scheduler.ts`, `src/tools/app.ts`, `src/tools/portal.ts`, `src/tools/bot.ts`,
`package.json`. Owner by hand: nothing until stage 2.
Done when: stage 2 config runs live for a week.

### Build 9. Signal off by default, docs

Defaults flip to no adapter; `docs/SIGNAL.md`, `docs/imessage.md`, `docs/setup.md`, the README
and `config.example.toml` describe the app first and Signal as optional.
Tests: the docs test; a fresh config starts with only the app.
Touches: docs and `src/config.ts` defaults. Owner by hand: in `deploy/`, which the builder can't
change, stop and disable `signal-cli.service`, drop its `Wants=` and `After=` from
`mormo.service`, the signal-cli port rule in `firewall.sh` can go; after 30 days, unregister the
number and delete its data.
Done when: Mormo runs with signal-cli stopped and the owner has used only the app for 30 days.

## 6. Open questions for the owner

1. Tailnet-only, or a public login later? This plan assumes tailnet-only with Tailscale on
   demand on the phone.
2. Should typed codes survive anywhere once Signal is off (console only), or should every
   approval be a passkey tap?
3. The bot's withdrawal-address change: keep two independent factors (a second device's passkey,
   or keep Signal just for this), or accept one passkey?
4. In stage 2, what should Signal still mirror: everything, or only alerts, approvals and links?
5. Is Pushover staying as the critical pager, or should urgent web push replace it? This plan
   keeps it: it works when Mormo's own web stack or the tailnet doesn't.
6. Should push ever carry content (a reminder's text, for example)? This plan says no.
7. iMessage: keep the relay as an adapter, or retire it with Signal?
8. Message history in the app: how far back, and should old chat rows expire like dash files do?
9. Is a week of daily use enough proof for stage 1, and 30 days enough before unregistering?
