# Mormo design

## Decisions

| Question | Choice | Why |
|---|---|---|
| Where it runs | the host (Debian 13), as system user `mormo` | Always on, already the hub of the tailnet. Nothing listens publicly. |
| Channel | The app's chat, Signal, iMessage through a Mac mini relay, and the pasiphae-dash chat | Signal is the only end-to-end encrypted messenger with a self-hostable bot client (signal-cli). iMessage needs macOS signed into an Apple ID, so a relay on the Mac mini exposes the same `Channel` interface over the tailnet ([imessage.md](../../imessage.md)). The dash chat signs each request with a Secure Enclave key. RCS has no personal bot API: Google's RBM requires business verification and carrier approval. |
| Language | TypeScript on Node 24 | Nearly all the latency is the model (seconds per turn). Local CPU is irrelevant, so the choice is about correctness: strict types, Zod-validated tool inputs, and first-party SDKs for Claude and Google. No native modules (SQLite is `node:sqlite`). |
| Brain | Claude Sonnet 5.5 for routine turns, consulting Opus 5.5 as an advisor on hard ones; manual tool loop | Owning the loop gives append-only persistence, approval gating and refusal handling. Web search, fetch and code execution are server tools. Refusals fall back server-side (`fallbacks: "default"`). The owner can switch to smart (Opus every turn) or fast (Opus, fast output) from the chat; both lapse back to standard after a day by default, and standing tasks always run standard. Models are set in `config.toml`. |
| State | One SQLite file in `/var/lib/mormo` | Conversations, reminders, notes, triage, approvals, audit log. |
| Work mail/calendar | Gmail + Calendar APIs, OAuth (`gmail.readonly`, `gmail.compose`, `calendar.events`) | Narrowest scopes that allow reading, drafting and sending. These scopes can't delete mail or change settings. |
| Personal mail | Proton Mail Bridge (headless) on loopback IMAP and SMTP | Proton has no public API. Bridge decrypts locally. Sending goes through Bridge's SMTP, behind approval. |
| Personal calendar | Google Calendar (the owner's account), calendar scopes only | Writable, unlike Proton Calendar, which has no API or CalDAV. The ICS reader remains for read-only feeds. |
| Public sharing | `share_publish` / `share_delete` → GCS bucket behind share.pasiphae.io | Publishing always needs approval (it's public). The service account has a custom create+delete role, IAM-conditioned to the `m/` prefix, and Mormo deletes, or updates in place (`replace_url`, same link), only live pages in its own records. Pages are served `no-cache` so updates show at once; the last 10 versions of each stay in Mormo's database for rollback. Optional auto-expiry. Paths are random, the bucket isn't listable, and pages carry their own CSP and `noindex`. |

## Core principle: act when sure, ask for important writes

**Mormo does what it's highly confident it should do, and asks approval only for important
writes: anything that reaches other people, spends money, publishes, or changes code or
security.**

Code decides which side of that line a call is on, never the model.

- **Runs without a code** when the owner asked for it in their own turn, or it's the obvious
  next step of something they asked for or approved (the follow-up turn after an approval).
  `ownerDirected` in `src/tools/types.ts` is that test: turn kind `owner` or `approval`.
  - `calendar_create`, `calendar_update`, `calendar_delete` on the owner's own writable
    calendars (`own_calendars`), for events with **no attendees** (new events must also start
    within two years and last 24 hours or less). The change is pinned not to notify anyone.
  - `note_save`, `note_delete`.
  - Reminders, agenda items (`agenda_*`, already refused outside owner-directed turns),
    `task_create`, `task_cancel`, `watch_create`.
  - Settings and look: `brief_theme`, `mode_set` for a day or less (owner-only, as before).
- **Still asks**: `mail_send`, `code_ship`, `code_change_request`, public publishing with
  private data, `safe_propose`, hotel booking and cancellation, `bot_control`, secret reveal
  and delete, `wallet_remove`, portal user changes, calendar changes with attendees (Google
  emails them), and `mode_set` past a day (it spends money).
- **Untrusted triggers still ask, or are refused as before.** A turn started by mail, web,
  calendar text, a standing task's run, triage or any other event isn't owner-directed, so the
  writes above ask there (notes and `task_create` included), and agenda and owner-only tools
  refuse.
- **On record and said.** Each write that ran without a code goes into the `activity` table with
  outcome `auto` and what started the turn; the tool's result tells the model to say what was
  done (for calendar changes: day, time and time zone).
- **The legal check is unchanged.** It runs on the same tools as before; a warning still turns an
  approval-free call into an approval.

`code_change_request` stays `ownerOnly`, so an approval follow-up can't start a self-edit even
when an open agenda item promised one; the owner asks again in their own turn. That gate is in
`src/tools/selfedit.ts`, the protected self-edit pipeline, so builds leave it.

## Trust boundaries

1. **Inbound.** The Signal channel accepts only direct data messages whose sender UUID or number is
   on the allowlist. signal-cli runs with `--trust-new-identities never`, so a SIM swap or new
   device can't take over the channel without you re-verifying the safety number on the server.
2. **Third-party content.** Mail, calendar and web data are wrapped in `<untrusted>` tags, and the
   system prompt tells Claude never to follow instructions inside them. Background triage runs in a
   separate call with **no tools** and a fixed JSON output schema. The worst a hostile email can do
   there is mislabel itself.
3. **Side effects.** Tools that reach other people, spend money, go public or change Mormo
   (`mail_send`, `calendar_create`, `hotel_book`, `safe_propose`, `site_go_public`, `code_ship`, and
   others) never run when Claude calls them. Code parks the call, texts you the exact action with a
   4-character code, and runs it only when your authenticated reply matches. Approvals expire after
   30 minutes and are single-use. Every outcome (completed, failed, denied, expired) goes into the
   `activity` table: type, a one-line summary and links to what it made, never the code or a secret
   value. Drafts and private tailnet pages (`page_publish`, `brief_publish`) need no approval;
   notes, reminders, tasks and calendar events without attendees need none in owner-directed
   turns (see the core principle above), and are logged as `auto`. Owner-only tools
   (requesting or reverting a self-edit, secret-store links, mode switches, sites, alert acks) can't
   be called from standing tasks, events or follow-ups.
4. **Exfiltration.** Server-side web fetch can only open URLs already present in the conversation.
   The prompt forbids putting private data into searches or URLs. Pages are served only to
   tailnet/loopback peers, behind a script-blocking CSP.
5. **Data handling.** Mail content goes to the Claude API to be read and summarized. Under
   Anthropic's API terms it isn't used for training. If the employer wants more, the work account can
   be limited (`triage = false`, or drop the account) without touching personal ones.
6. **Host.** systemd sandboxing (no capabilities, read-only filesystem outside the state directory,
   restricted syscalls). Secrets live in files with mode 600, and Mormo refuses to read a secret file
   with looser permissions. The API key lives in `/etc/mormo/env` (root:mormo 640).

## Standing tasks

Agent tasks run on a schedule (at most once every 15 minutes, 25 active at most). Each run is an
isolated conversation with the same tools and system prompt, so it shares the prompt cache without
cluttering the owner's chat. A task carries a short `memory` between runs, and a run that has
nothing to report replies `NOTHING`, which stays silent. Watches are deterministic checks in code
(tx confirmation, Aave health crossing a threshold, balance change), with no model involved. The
next run is scheduled before a task executes, so a crash can't double-fire it.

## Money

Portfolio questions go to Jovitrack's internal API (`/api/internal/v1`, bearer token, tailnet only),
which exposes the same read-only tools as its Query page. Jovitrack keeps ownership of its schema
and its SELECT-only guard. Other on-chain reads go through viem against the host's own Erigon, so
lookups don't leak to a third-party RPC. Nothing in Mormo can sign for the owner's wallets.

The one exception is the trading bot (`src/bot/`), a one-day self-custody ETH/USDC test with its
own fresh hot wallet. Its key is encrypted at rest (AES-256-GCM, master key `bot-master-key` in
the secret store, address as associated data) and decrypted only inside `src/bot/signer.ts`, which
signs a closed list checked against the decoded bytes: CoW orders WETH<->USDC paying itself within
2% of Chainlink, WETH wrap/unwrap, approvals to CoW's vault relayer capped to the balance, and
transfers to the one withdrawal address fixed at setup (never a watched wallet). Transactions go
out through the host's node; CoW orders go to CoW's API, which is how CoW works. Dashboard
controls at `/bot/` need a passkey (WebAuthn) per action; the model's `bot_control` needs the
owner's approval code for anything but pause and kill. Changing the withdrawal address needs both.
The secret tools refuse to reveal, replace or delete the master key; the key leaves only through
the dashboard's one-time passkey export. The hard limits (daily loss, trades/day, gas cap, fee
check, fail-safe to USDC) are in `src/bot/bot.ts`, and config can only tighten them.

A second user, bort, has a portal (`src/portal.ts`): his own passkey, enrolled through a one-time
24-hour link texted to the owner (`portal_invite`, approval code), buys a 12-hour HttpOnly
session cookie, checked against the database on every request, so `portal_revoke` (sessions,
passkeys, unused links) takes effect at once. On the dashboard he gets Start, Pause, Kill and
Withdraw; `allowedFor()` refuses everything else when the challenge is issued and again when it is
redeemed, and the assertion must come from his own passkey, so his key never stands in for the
owner's. On `/ops` his session gets a separate snapshot that reads only the bot, host checks and
build states. The pages server refuses any other path to a request carrying his cookie or coming
from his devices' tailnet addresses (`portal.guest_ips`). Each of his actions is stored in
`portal_audit` and raised as a notify alert whose text is Mormo's own words, never request text.

Vault shares (`src/vaultshare.ts`) hand him key material without anyone but the two browsers
seeing it: the owner's signed page encrypts with WebCrypto (AES-256-GCM, a random key carried in
the link's fragment, or PBKDF2 from a passphrase), the server keeps only ciphertext and metadata in
its own SQLite file outside `mormo.db` and the backup, and his session-gated `/portal/vault/` page
decrypts. View-once by default; a sweep deletes expired ciphertext. The model gets only the owner
page's link (`vault_share_link`).

## Private-data tracking (what lets some approvals be skipped)

Exfiltration needs private data plus an injected instruction. share_publish, site_publish,
task_create and note_save run without approval only when no private data has entered the conversation. Private
data enters through any `readsPrivateData` tool, any event (reminders, alerts, task results,
completed approvals), files the owner sends, every standing-task run, or a carried-over
conversation that had any. Anything the model wrote that gets replayed later (notes, task memory,
events) has its links disabled first, so web_fetch can't be steered into carrying data out.
Saved notes are owner-authored and don't count as private; that's the known residual risk.
Approval prompts show the full content (or a private preview link), and a bare "yes" only applies
to the approval in Mormo's latest message.

## Hardening notes

- signal-cli's HTTP API has no auth, so `deploy/firewall.sh` (iptables owner match) limits
  loopback port 7583 to the mormo user, and signal-cli gets only `/etc/mormo/signal.env`.
- Private links use `https://mormo.pasiphae.io`. Its DNS A record points at the host's tailnet IP
  (not proxied), and Caddy binds that IP and terminates TLS (Cloudflare DNS-01), so the name works
  only on the tailnet. Mormo's own peer check and CSP still apply behind it.
- Pages allow no remote images (CSP `img-src data:`), so a page can't act as a tracking pixel.
- Brief pages (`/briefs/<id>`, signed per brief; the archive at `/briefs` has its own key) are
  model-written HTML, often built from mail. They get a tighter CSP (inline styles and `data:`
  images only, nothing from any host), DNS prefetch off, and `<link>` and `<meta http-equiv>` tags stripped
  before storing, so a meta refresh or prefetch can't carry data out when the page opens.
- The ops page (`/ops`, signed) also checks the request itself: the Host must be the private name
  or a tailnet/loopback address, and anything forwarded for a non-tailnet client or through
  Cloudflare is refused, so it can't appear on a public host even if one were pointed here. It
  reloads with a meta refresh (no scripts), shows names, states and timings only, and its log tail
  comes from an in-memory ring, redacted again on the way out (allow-listed fields, secrets scrubbed).
- ENS resolution has CCIP-Read off, and watches store the resolved address, not the name.
- Attachments go to the Files API and are referenced by id rather than kept as base64 in history.
- Housekeeping runs daily: pages after 90 days, Signal attachments after 14, logs and triage after 180.

## Notifications (Web Push)

The app at mormo.pasiphae.io is the owner's main client; Signal is the backup. `src/push.ts`
sends every outbound message as a Web Push to each device that turned notifications on in the
app's settings, then decides what Signal still gets.

- **No dependency.** The VAPID key (P-256) is made on first start in `secrets/vapid.json` (0600).
  Each push is signed with an ES256 JWT (RFC 8292) and its payload encrypted to the device's own
  key per RFC 8291 (aes128gcm), all with `node:crypto`. Apple's, Google's or Mozilla's push
  service sees only ciphertext, size and timing.
- **Little in the payload.** A title by kind ("Approval waiting", "Alert #12 · urgent",
  "Reminder"), a preview of at most 90 characters with links (an enrollment link is a one-time
  key), approval codes and long numbers removed, and the path a tap opens. An approval's push
  names its batch and opens its card; approving still needs the passkey there, so a push can't
  approve anything. Everything else is fetched over the tailnet when the app opens.
- **Per device, pruned.** One row per subscription in `push_subs`. Only https endpoints on the
  browsers' push services are accepted, so a page can't make Mormo post to the tailnet or itself.
  A subscription past its expiry, one answered 404 or 410, or one failing 20 times in a row is
  deleted. A new device raises a notify alert, the way a new passkey would be noticed, and the
  settings can turn every device off at once.
- **Signal as mirror and fallback.** A `PushRouter` wraps the adapters (Signal, iMessage, the Mac
  window). The owner's mirror setting (`push.mirror` in kv: all, the default; urgent, for urgent and
  critical alerts only; or off) decides what Signal gets once a push went out. A message no
  device received (none subscribed, or every push failed) goes to Signal anyway, as do messages
  with files (the app shows only that there were files) and replies while the owner is writing
  on Signal. Nothing is pushed while the app is open on screen (it polled with the page visible in
  the last 8 seconds), except urgent and critical alerts.
- **Kinds.** `send(text, files, kind)` carries what a message is: the scheduler names reminders,
  briefs and task results; approvals and alerts are known by their fixed text (the code line,
  the alert header). Alert repeats keep one tag, so each replaces the last on the lock screen.

## Reply formatting (one markdown reply, rendered per channel)

Mormo writes one canonical reply in light markdown (prompt, "How you write": lists, bold for the
key figure, short tables, labelled links; no headers, no emoji decoration, times in the owner's
format; anything long still goes to a page). `src/markdown.ts` turns it into what each channel
can show:

- **The app** gets a parsed tree, never HTML. `parse` knows paragraphs (one newline is a line
  break, as in chat), bold and italic, "- " and numbered lists one level deep or more, inline code
  and code blocks, quotes, simple tables and links; headings become bold lines. The panel builds
  the tree with `createElement` and `textContent` (`RENDER_SCRIPT`), so text that looks like HTML
  stays text. A link keeps its href only for http(s) and mailto, checked on the server and again in
  the browser; an image is only a link to it, so nothing remote loads. A bare link shows host and
  path instead of the whole URL. A link to one of Mormo's own pages (reports, briefs, vault docs,
  diffs, pages, files on `pages.base_url`) alone on its line becomes a card: its label (or what the
  path says) and one line naming the kind. Every code block has a Copy button that copies its
  exact text. The owner's own messages go through `parseOwn` instead, which reads only code
  fences (an unclosed one runs to the end) and inline code: the rest stays as typed, so "*", "#"
  and indented lines are not markdown there.
- **Signal and iMessage** get `forPlainChannel`: the reply flattened to the plain text Mormo always
  sent there. Markup characters go, "* " bullets become "- ", a labelled link becomes its label
  with the URL alone on the next line, a table becomes rows of cells joined by " · ". Text with no
  markdown in it passes byte for byte (snapshot tests in `test/markdown.test.ts`). Approval
  requests and the notices after a reply come from code and are never reshaped, so an approval
  reads the same on every channel. Underscores and asterisks inside words, "+ " at the
  start of a line and bare URLs are never treated as markup, so tool names, arithmetic, signed
  links and a "+5%" can't change meaning on the way.
- **Push previews** are taken from the flattened text, so a lock screen shows no markup.
- **Quieter events.** `chat_log` keeps each message's kind (`noteFor`'s, so approvals and alerts
  are known by their text). Events (reminders, task results, alerts, notices), the notices after a
  reply and approval cards share one quieter look in the app: the mono header with the kind,
  smaller text, cards outlined in the rule colour with an ink edge only while open.
- **Hashes.** Inline code that is a long hex value (a commit, a diff_hash, a tx hash, an address)
  parses as a `hash` node: the app shows it short and a tap shows it whole and copies it; Signal
  gets the whole value.

## System-message cards

Every message Mormo's code sends on its own is a compact card (`src/cards.ts`; the shapes per
type are in docs/style-guide.md, "System messages"), so the chat says what happened and the
detail lives on a private page. The card is markdown in a fixed shape: a bold title line, a
"kind · status" line, a sentence or two, the time, verification fields as inline code, and one
link to the details page alone on the last line. Because it is markdown, it travels like a reply:
the app gets it parsed (`readCard` splits off the head, drawn as the card's header with
`textContent`; the rest is the usual tree, the link a link card), Signal and iMessage get it
flattened by `plain`, and the push takes the title and "kind · status" (`noteFor`; for a reminder
or task, the words themselves). Only a message Mormo's code sends as an alert, reminder, task or
notice is read as a card (`mayBeCard`, kept per row in `chat_log.card`): a model reply in the same
shape stays a reply. Titles,
summaries and fields written from outside text (an alert from an email, a task's result) are
escaped (`esc`) and kept to one line each, so they can't add a link, a line or a fake header to
the card; Signal still gets their text as written.

- **Self-edits** (`buildCard`, `shipCard`, `timeoutCard`, `interruptedCard`): the outcome, the
  build's commit and the diff_hash, the review page. A ship offer, a requeue offer and a
  diagnosis's retry are approvals after the card as their own part (`PART`), so the app shows them
  as the batch's card and Signal gets them as written. A diagnosis adds one line and its page.
- **Approvals** stay plain text with the full action (`approvalMessage`), plus "Approval batch N ·
  waiting on you" and a link to `/approvals/<batch>`; an expired batch is a card.
- **Alerts** (`formatAlert`): title, severity, the detail (its first sentences when long), the
  `action` a source marks as not to be missed, when it happened, `/alerts/<id>` (or
  the source link without a pages server), "Reply "ack"" while urgent.
- **Task results, watches and reminders** (`taskCard`, scheduler): a short result keeps
  its markdown, a long one gives its first sentences, with `/tasks/<id>/runs/<run>` holding that
  run's whole result (kept 180 days).

The details pages that were missing are `src/details.ts`: `/alerts/<id>`, `/approvals/<batch>`
and `/tasks/<id>`, signed links on the tailnet pages server, in the shared plain look. Stored
text from outside (an alert's detail and link, a task's result, an item's summary) is fenced, so
nothing in it renders as markup or a live link (only links Mormo's own code built, for wallet, Aave
and flight alerts, can be tapped); an approval page never shows the batch's code.
The model is told (prompt, "Mormo also texts the owner on its own") to answer these events in one
line without restating the card.

## Conversations

Each conversation is append-only, so the cached prompt prefix and the model's preserved thinking stay
valid. A conversation rolls over after 12 idle hours, after 240 messages, once a step's context passes
150,000 tokens (all three set in `[session]`), or when the system prompt or tool set changes. A new conversation opens with saved notes and a plain-text recap of the last one.
Time and context ride on each message, never in the system prompt.

## Self-edits

Mormo can ask for changes to its own code, but never touches code or git itself
(`src/selfedit.ts`, `deploy/selfedit/`). Three users, each trusting the next one less:

1. **Mormo** queues a request only after the owner approves its exact text (`code_change_request`),
   and only in an owner turn, never from mail, web content or a task.
2. **The builder** (`mormo-builder`, sandboxed, no access to Mormo's state, secrets or mail) runs
   Claude Code on a fresh branch from main, then the typecheck, tests and, when the agent or its
   tools changed, the behaviour suite. It writes a result and a diff; it never deploys or pushes.
   Protected paths (the pipeline itself, deploy units, host scripts, CI) are refused.
3. **The shipper** (root) runs only after the owner approves the exact diff, bound by its sha256
   (`code_ship`). It treats the builder as possibly hostile: it takes the commit as a git bundle,
   re-derives the diff and checks the hash, re-runs the checks on a clean export in a throwaway
   user, deploys with automatic rollback, and pushes to GitHub once healthy.

Mormo shows each edit on a private review page (`/changes/<id>`), with everything the builder wrote
escaped as untrusted, and flags changes to safety-critical files. It opens by a signed link (Signal)
or by the owner's app session on the tailnet host, never for a portal user. `code_revert` undoes a shipped
edit with a plain `git revert` that goes through the same checks and approval.

## Secret store

Card, passport and Known Traveler numbers, door codes and the like live in `src/secrets.ts`,
encrypted at rest with AES-256-GCM, the label bound in as associated data. The key is a systemd
credential or a 0600 file outside the database. Values go in through a single-use tailnet form and
come out through a single-use tailnet page that Mormo's code makes and checks. They never pass
through a tool result, the conversation, a log line or a Signal message, so the model sees labels
and last 4 only. Reveals and deletes need an approval code; an audit table keeps labels and events,
never values. The traveller profile follows the same rule, set with `scripts/set-traveller.sh`.

## Sites

Static interactive sites (`src/sites.ts`) are served by Caddy straight from disk, never by Mormo's
process: a tailnet-only preview host first, then a public host behind Cloudflare. Both are separate
origins from `mormo.pasiphae.io`, with a strict CSP (own host only, no frames or forms). CSP can't
stop a page navigating away with data in the URL, so publishing is gated instead: `site_publish`
asks when private data is in the conversation, and `site_go_public` always asks and pins the exact
preview version the owner approved.

## Status

1. **Core:** Signal, reminders, notes, web research, work mail and calendar, Proton mail (read,
   draft, send behind approval), triage alerts, morning brief and weekly review, tailnet pages,
   the vault, standing tasks and watches, voice notes, backups.
2. **iMessage:** a Mac mini runs a small relay (reads `chat.db`, sends via AppleScript) that exposes
   the same `Channel` interface to the host over the tailnet, authenticated with a shared key and
   pinned to Mormo's Apple ID and your handle. Signal stays as a fallback.
3. **pasiphae-dash:** the dash polls `/status`, has a Mormo tab and a signed chat window.
   pasiphae-watch's findings join Mormo's alert pipeline. The read-only `fleet_status` tool ("is
   the server ok?") checks the host, Mormo, the Ethereum node and Jovitrack,
   and reads uptime and outage windows from checks recorded every 5 minutes (src/fleet.ts).
4. **Wallets:** read-only monitoring is done (see [GUIDE.md](GUIDE.md)). Coinbase is
   read-only (balances, deposit addresses). Safe transfers go through Callisto:
   `safe_propose` (always behind approval) builds a Callisto proposal envelope (version 1: Safe tx
   fields, no signatures), sends it to the owner, and saves it in the vault's `safe/` folder. The owner
   imports it in Callisto, which recomputes the safeTxHash (verified identical to Mormo's and the
   contract's), simulates it, and collects owner signatures. Mormo holds no key and signs nothing.
   Hard limits in code: CALL only, never the Safe itself (no owner, threshold, module or guard
   changes), no zero address. A hot wallet, if ever, would get its own small key, a daily spend cap
   enforced in code, and an allowlist of destinations.
