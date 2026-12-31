# Mormo on Signal

How the owner talks to Mormo over Signal, what happens to each kind of message, and where it can go wrong. The first section is for anyone; the rest is the technical detail behind it, with file references. Written 2026-11-27 against the code as of #38.

## In plain words

**How it works.** Mormo has its own Signal number. A small Signal program runs on Mormo's server and holds that number's keys, the way the Signal app on a phone does. Mormo talks only to that program, and only on the server itself; nothing on the network can reach it. When you text Mormo, the program receives the message and hands it to Mormo; Mormo's reply goes back out the same way, to you and only you.

**Who can talk to it.** Only you. Your Signal account is on a short allowlist. Messages from anyone else, and messages in groups, are thrown away before Mormo reads them; you get a one-line heads-up (at most once an hour) if a stranger tries. Signal itself proves who sent a message. If your safety number changes (a new phone, a reinstall, or a SIM swap), Mormo stops accepting your messages until it is re-verified on the server, and you are paged.

**What you can send.** Text, photos, PDFs, small text files and voice notes. Voice notes are turned into text on Mormo's own server; the recording never leaves it. Other files get a short "can't read this" note. Mormo can send you files back (charts, printouts, documents), or a link to a private page when something is too long for a chat.

**Approvals.** Before Mormo does anything that matters (sends an email, publishes, moves money), it texts you a short description and a four-character code, and waits. You reply "yes" plus the code to go ahead, or "no" plus the code to cancel. A plain "yes" works when the last message had exactly one code and is under 15 minutes old. Codes expire after 30 minutes. The check is done by Mormo's code, not by the AI, so text in an email can't approve anything.

**Messages Mormo starts.** Morning briefs, reminders, alerts, standing-task results and build notices arrive in the same chat. Minor alerts and routine mail wait until your quiet hours end (23:00 to 07:30 by default); reminders, briefs and urgent alerts do not. Urgent alerts repeat every 10 minutes until you reply "ack".

**What can go wrong today.**

- A long answer is split into several messages with no upper limit, and the AI sometimes pastes raw content (code, page source, data) into the chat instead of making a page.
- If the Signal program is down or stuck, Mormo's replies in that window are lost, not held and resent. The alert that says "Signal is down" is itself sent over Signal, so it can't reach you; only the most serious alerts also page your phone another way.
- If Mormo restarts while you are texting, a message might not reach it, depending on how the Signal program behaves. This is not confirmed either way.
- When the AI service (Anthropic) is down, your messages are kept and answered in order when it is back. That part works.

The ranked fix list is at the end.

## How messages arrive and replies go out

**The daemon.** signal-cli runs as its own systemd unit (`deploy/signal-cli.service`), as user `mormo`:

```
signal-cli --config /var/lib/mormo/signal -a $MORMO_SIGNAL_ACCOUNT --trust-new-identities never \
  daemon --http 127.0.0.1:7583 --receive-mode on-start
```

The version is pinned in `scripts/setup-host.sh`; `deploy/host/mormo-host-update` updates it only after checking the release signature and waiting a day, with a health check and rollback.

**Receiving** (`src/channels/signal.ts`). Mormo keeps one long-lived Server-Sent Events stream open on `GET /api/v1/events`. A small hand-written parser collects `data:` lines and dispatches each event on a blank line. It remembers the last `id:` and sends it back as `Last-Event-ID` on reconnect; whether signal-cli honours that is not known. When the stream drops, it reconnects with backoff from 1 s doubling to 60 s. Because `consume()` always ends by throwing, the backoff never resets to 1 s after the first drop: after a few drops every reconnect waits up to a minute.

Each event is parsed as JSON (bad JSON is skipped silently). Events for another account and events without a `dataMessage` (receipts, typing, sync) are dropped. The fields used are `sourceUuid`, `sourceNumber`, `timestamp`, `dataMessage.message`, `dataMessage.attachments` and the group markers (only to reject). Not handled: edits (`editMessage`), reactions (rejected as "empty message"), quotes (the quoted text is lost), stickers, mentions, remote deletes.

**Into the agent** (`src/main.ts` `handle`). Before the model sees anything, code matches `ack` replies and approval replies (see Approvals). Everything else becomes an owner turn; card numbers are redacted first. Turns run one at a time per lane.

**Sending.** `send()` in `src/main.ts` records which approval codes the message carries (for a bare "yes"), then calls the channel. `SignalChannel.send` splits the text (see Message length) and posts each part as a JSON-RPC `send` on `POST /api/v1/rpc`, with attachments on the last part. The recipient is always `allowed_uuids[0]`, or `allowed_numbers[0]` if there's no UUID: only the owner, and only the first entry. A typing indicator runs while a turn is in progress (errors ignored). No read receipts and no text styles are sent; the system prompt asks the model for plain text with each link on its own line (`src/agent/prompt.ts`), but nothing strips markdown.

With iMessage also configured, `src/channels/multi.ts` replies on the channel the owner last used (kept in kv `channel.last` across restarts) and falls back to the other if a send throws.

## Messages and attachments

All attachment handling is in `src/agent/attachments.ts`. Files are read from `/var/lib/mormo/signal/attachments/<id>` (the id must match `^[A-Za-z0-9._-]+$`). The type is taken from the file's first bytes, not from what the sender declared. Anything over 50 MB gets a "too large" note before it's read. A message with any attachment is marked as private data, which limits what the agent may publish afterwards.

| Kind | Limit | What the model gets |
|---|---|---|
| Image (JPEG, PNG, GIF, WebP) | 5 MB | uploaded to the Anthropic Files API, passed as an image block |
| PDF | 25 MB | uploaded, passed as a document block |
| Text, JSON, CSV | 200,000 chars | inlined, cut with `[truncated]` |
| Voice note (any `audio/*`; Signal's m4a sniffs as `audio/mp4`) | 20 minutes | local transcript (below) |
| Anything else (HEIC included) | | a one-line "a format I can't read" note |

**Voice notes** (`src/agent/voice.ts`). Transcription is local: ffmpeg converts to 16 kHz mono WAV (stdin only, 60 s limit), then whisper.cpp (`/opt/whisper/bin/whisper-cli`, model `ggml-large-v3-turbo-q8_0.bin`, language auto) turns it into text. One runs at a time; the timeout is the larger of 90 s and four times the audio length. The transcript reaches the model prefixed with "[voice note, m:ss, transcribed on Mormo's server; transcription can mishear names and numbers]". A voice-only message is sent as "(sent a voice note; the transcript above is the message)". If whisper isn't installed, the file is too large, the run fails or no speech is found, the model gets a one-line note saying so instead, and tells the owner. Whisper's presence is also a health check.

**Clean-up.** Mormo doesn't delete an attachment after reading it; daily housekeeping deletes files in the attachments folder older than 14 days (`src/proactive/scheduler.ts`). Photos and PDFs are also kept in `files/` until the owner deletes them (`src/kept.ts`); the copy at Anthropic goes only after that, once no conversation can replay it.

**Outgoing files** (`sendToOwner` in `src/main.ts`). signal-cli can't see Mormo's private `/tmp`, so each file is written to `<home>/outbox/` (0600 in a 0700 folder), passed by path in the `attachments` parameter, and deleted afterwards; housekeeping also clears the outbox after a day. Used by `send_file` (code-execution output, up to 10 files and 90 MB), `mail_attachment` with `send_to_me`, printouts, charts, Safe proposals and secrets. These messages bypass `send()`, so a code in their text wouldn't count for a bare "yes" (none carries one today).

**Link texts instead of files.** For anything long, or that the owner may want to open later, the model sends a link: `file_publish` and `page_publish` give unguessable private URLs on the tailnet pages server (`/f/<slug>/<name>`, `/p/<slug>`), vault docs and archives get HMAC-signed links (`src/pages.ts`), and public pages (share.pasiphae.io, public sites) always need an approval. Mormo sends no link-preview data; whether the app shows a preview is up to the app.

## Approvals

**What the owner sees** (`src/agent/agent.ts` `runTool`):

```
🔐 Needs your OK (code K7MX)
<summary>
Action 3f9a0c1b22de

Reply "yes K7MX" to go ahead or "no K7MX" to cancel. Expires in 30 minutes.
```

It follows the reply after a `— — —` divider. The summary is the tool's own description of the action, shortened by `src/agent/approval.ts` (#36): any input field over 300 characters is cut where the summary quotes it, sites, pages, documents and mail get a short form (title, size, recipients, the start of the body), and the full text sits behind a private tailnet link. The "Action" line is the first 12 hex characters of a SHA-256 over the tool and its exact stored input. If the legal check (#37) has a warning, or couldn't answer for a money or public action, a "⚖️ Legal note" line is added. Two approvals are built elsewhere in code: the trading bot's withdrawal-address change and the self-edit ship (`src/main.ts`); they have no "Action" line.

**The code.** Four characters from `ACDEFHJKMNPRTVWXY3479` (no look-alikes), drawn with `crypto.randomInt`, unique among stored actions (`src/agent/actions.ts`). It lives 30 minutes; expiry is applied whenever actions are listed or created, and rows are deleted after 30 days.

**Matching a reply** (`parseReply` in `src/agent/actions.ts`, used by `handle` in `src/main.ts`). Only for a message without attachments, and before the model sees it:

```
/^\s*(yes|y|approve|confirm|ok|no|n|decline|cancel|deny)\b[\s,.:!-]*([ACDEFHJKMNPRTVWXY3479]{4})?\s*[.!]?\s*$/i
```

Case doesn't matter. With a code, the code must be pending. Without one, it counts only if Mormo's last `send()` contained exactly one `(code XXXX)`, less than 15 minutes ago, and that code is still pending; otherwise "ok" is ordinary conversation. A wrong or expired code also falls through to the conversation, with no error message of its own. `/pending` lists open codes.

**Running it.** `claim()` is one atomic `UPDATE … WHERE status = 'pending'`, so a code works once ("already handled" the second time). Then the stored input is checked against its hash (`Actions.intact`), re-validated against the tool's schema, and run. What runs is always the stored input, never the summary text. A follow-up model turn reports the result. "no" gives "Cancelled (CODE)." Approvals still work during an Anthropic outage: the action runs without the model.

`ack` for alerts is matched the same way (`parseAck` in `src/alerts/alerts.ts`), and so are `snooze 1h|4h|9am #N` and `investigate #N` (`parseAlertCommand` in `src/alerts/actions.ts`; see [alert-actions.md](alert-actions.md)). Reminder replies `snooze 1h`, `done` and `snooze 1h r12` are too (`parseReminderCommand` in `src/reminders.ts`; see [reminder-snooze.md](reminder-snooze.md)).

## Events, alerts, reminders and briefs

Everything Mormo starts goes through the same `send()` and so to the same owner chat.

| What | Where | Notes |
|---|---|---|
| Reminders `⏰ …` | `src/proactive/scheduler.ts` | claimed atomically, fire once; "(late: Mormo was offline)" if over 10 min late |
| Standing tasks `🔁 title` | scheduler | `NOTHING` sends nothing; own active hours; a notice after 3 failures |
| Morning brief, weekly review | scheduler | a model turn, so it's in the conversation |
| Triage of important mail | scheduler | recorded wrapped as `<untrusted source="triage">` |
| Alerts (`formatAlert`) | `src/alerts/alerts.ts` | see below |
| Self-edit build and ship notices | `src/main.ts` | builder output is wrapped as untrusted |
| Anthropic outage texts | `src/apihealth.ts` | at most every 2 h |
| Trading bot messages | `src/main.ts` | |

Most are also recorded into the conversation as events (links made inert, marked private), so the owner can reply about them.

**Alerts.** Deduplicated by key for 24 hours; resent only if the severity rises. Urgent and critical repeat every 10 minutes, up to 6 times, until `ack`; a snooze pauses the repeats and they resume when it ends if the alert is still open. Critical alerts also go to Pushover, the only path that doesn't depend on Signal. Quiet hours (`triage.quiet_start`/`quiet_end`) hold only `notify` alerts and important triage mail. There is no overall limit on how many messages Mormo can send in a row.

## Message length and raw content

`chunk()` in `src/channels/types.ts` splits a message into parts of at most 1,800 characters, preferring a blank line, then a line break, then a space, as long as that leaves the part at least half full; otherwise it cuts at exactly 1,800, which can split a link or a word. There is no limit on the number of parts. The parts go out one by one; if one fails, the earlier ones have arrived and the rest are lost.

**Known issue: long or raw content reaching Signal.** Nothing between the model and Signal checks what is sent. The only guards are the prompt (plain text; over about 15 lines, make a page with `page_publish`), the 300-character clipping in approvals (#36), and error snippets cut to 200 characters. So when the model ignores the prompt, a page's HTML, a JSON result or a long markdown document goes to the chat as dozens of messages, with markdown symbols left in. Tool results are capped at 60,000 characters for the model, which bounds the worst case at roughly 35 messages from one pasted result, but not a long answer the model writes itself.

## Restarts, outages and duplicates

**Messages sent while Mormo restarts.** signal-cli keeps receiving (`--receive-mode on-start`); Mormo only re-subscribes to the event stream. Whether signal-cli holds events for a client that isn't connected, or replays them from `Last-Event-ID`, is not established; a message that arrives in the gap may be lost. Deploys restart signal-cli only when its unit changed, because that drops the stream for a moment (`scripts/deploy.sh`). On shutdown Mormo waits up to 80 s for the current turn. A message whose turn crashes midway is saved in the conversation but never answered.

**Duplicates.** There is no de-duplication: the Signal timestamp (`ref`) is only logged. If signal-cli delivered an event twice, Mormo would answer twice. Approvals are safe from this, because a code can be claimed once.

**signal-cli down or stuck.** There is no timeout on the RPC call and no retry or queue for outgoing messages: a failed send is logged and dropped, and a hung daemon stalls the reply that's waiting on it. A health check (`GET /api/v1/check`, every 5 minutes) raises an urgent alert after two failures, but that alert goes out over Signal, and urgent alerts don't page.

**Anthropic down** (`src/apihealth.ts`). Owner messages, with transcripts and file ids, go into the `api_queue` table, in order. Mormo says once that it's offline, probes with backoff (30 s to 10 min), and on recovery answers each queued message oldest first, marked "[sent <time>, while Mormo couldn't reach the API]". Briefs and tasks under 12 hours late catch up. A queued row is deleted before its reply is sent, so a send that fails at that moment loses the reply.

## Security

**Who may talk to Mormo.** `isOwner` in `src/channels/signal.ts` accepts a message only if it is a direct (not group) data message, from a `sourceUuid` in `signal.allowed_uuids` or a `sourceNumber` in `signal.allowed_numbers`, with text or an attachment. Mormo refuses to start with both lists empty. Everything else is dropped before the agent, written to the audit table as `inbound.rejected` (sender and reason), and, for unknown senders, the owner gets a heads-up at most hourly. Because non-owner content never reaches the model, it never needs wrapping; the owner's own words are trusted, and third-party content inside a turn (mail, web, builder output) is wrapped as untrusted as everywhere else.

**How the sender is verified.** Signal's own identity keys authenticate the sender end to end; signal-cli runs with `--trust-new-identities never`, and the owner's safety number is verified by hand at setup (`docs/setup.md`). Every 10 minutes the scheduler asks signal-cli (`listIdentities`) whether the owner's identity is still `TRUSTED_VERIFIED`; if not, it raises a critical alert, which pages through Pushover because Signal delivery to the owner fails at that point.

**Where keys and Signal data live.** The account keys, sessions and received attachments are in `/var/lib/mormo/signal` (0700, owned by `mormo`). The account number is in `/etc/mormo/signal.env` (`root:mormo`, 0640). signal-cli runs as `mormo` with `UMask=0077`, `ProtectSystem=strict`, `PrivateTmp`, no capabilities, and write access only to its data folder.

The nightly backup (`src/backup.ts`) takes a consistent copy of signal-cli's `account.db` and the rest of its folder except attachments, so it holds Mormo's Signal identity keys. It is encrypted with age to a key whose private half is only on the owner's Mac, and the bucket can't be read from the host. Whoever has a backup and that key can restore Mormo's Signal number elsewhere; treat the key accordingly.

**The daemon's API has no authentication.** It is protected three ways: it binds to 127.0.0.1 only; a firewall rule (`deploy/firewall.sh`) rejects loopback connections to port 7583 from any user but `mormo`; and Mormo refuses an `rpc_url` that isn't loopback. Anything running as `mormo` can still send as Mormo.

**What is logged.** signal-cli's stdout, which prints message text, is discarded; its stderr goes to the journal. Mormo never logs message bodies (`src/log.ts`): an inbound message is logged as channel, timestamp, length and attachment count. Message content is kept in the `messages` table in `mormo.db`, which the nightly backup takes, encrypted.

## Known weaknesses

1. **Raw or very long content can flood the chat.** No cap on parts and no check on what the model sends (Message length).
2. **Outgoing messages are lost when signal-cli is down or stuck**, and a hung daemon can stall a reply indefinitely: no timeout, no `res.ok` check, no retry (Restarts).
3. **"Signal is down" is reported over Signal.** The urgent health alert can't reach the owner when it matters most; only critical alerts page.
4. **Possible loss of messages sent during a Mormo restart**, depending on unconfirmed signal-cli behaviour, and no de-duplication if events are replayed.
5. **Reconnect backoff never resets**, so after a few drops the stream comes back up to a minute late each time.
6. **Edits, reactions and quotes are ignored.** Editing a message to fix a typo does nothing; replying to an earlier message loses which one.
7. **The default `rpc_url` port (8080) and the header comment disagree with the deployment (7583).** Harmless with the shipped config, confusing on a fresh one.
8. **Only the first allowlist entry gets replies**, though every entry may send.
9. **Attachments stay 14 days on disk, and Files API uploads stay until the owner deletes the file.**
10. **Stale comments:** `src/agent/actions.ts` says a bare "yes" needs exactly one action pending (the code uses the last message sent); `Actions.resolve()` is unused; `config.example.toml` says the owner UUID is in Mormo's first log line (it is in the audit row or signal-cli's journal).

## Ranked fix list

Ordered by how much each protects the owner per unit of work. Each is one small self-edit with tests; none touches approval code generation.

1. **Cap and screen outgoing text.** In `send()`: past a limit (say 4 parts), publish the full text as a private page and send the first part plus the link; send content that looks like raw HTML or JSON as a page too. Fixes weakness 1.
2. **Timeout and status check on the RPC call** (`AbortSignal.timeout`, `res.ok`), plus a small retry with backoff for sends that fail before signal-cli accepted them. Fixes weakness 2, and A10 in `docs/archive/AUDIT.md`.
3. **Page when Signal itself is down.** Make the signal-cli health alert critical (Pushover), or route Signal-health alerts straight to the pager. Fixes weakness 3.
4. **Hold failed outgoing messages** in a small table and resend when signal-cli is back, oldest first, marked as delayed; send the queued API replies the same way instead of deleting them first.
5. **De-duplicate inbound by Signal timestamp** (a short-lived seen-set in kv), then test what signal-cli does with `Last-Event-ID` and a disconnected client, and write the answer here. Weakness 4.
6. **Reset the reconnect backoff** once a stream has stayed up for a while. Weakness 5.
7. **Handle edits and quotes:** treat an edit of the last message as a correction; include the quoted text, wrapped, when the owner replies to a message. Weakness 6.
8. **Tidy-ups:** default `rpc_url` to 7583 and fix the comment; fix the stale comments and drop `Actions.resolve`. Weaknesses 7, 9 and 10.
9. **Decide on multiple recipients** (send to the owner's UUID only and drop number entries, or document that extra entries are send-only). Weakness 8.
