# Input sanitization audit

November 2026. Every path where untrusted data enters Mormo or gets rendered, checked against
prompt-injection breakout, rendering injection, approval spoofing, mail header injection,
SQL/path/shell/SSRF injection, oversized input, and the owner-only gates. Model judgment is
not counted as a defence: each finding is about what the code does.

## Summary (worst first)

1. **High, fixed: the `<untrusted>` wrapper could be broken out of.** Most wrappers escaped
   only the exact, lower-case string `</untrusted>`. `</UNTRUSTED>`, `</untrusted >` or a
   fullwidth `＜/untrusted＞` closed the tag, and whatever followed read as Mormo's own text.
   Worse, triage and follow-up prompts put the email's **From, To and Subject** inside the
   wrapper unescaped, and the triage alert replayed into the conversation (model-written
   summaries plus the sender's display name) had no escaping at all. A subject line alone was
   enough to break out. All wrappers now go through one function, `wrapUntrusted` /
   `wrapMail` in `src/sanitize.ts`, which neutralizes every spelling of the tag.
2. **Medium, fixed: fake conversation markers.** Untrusted text could start a line with
   `[Event ...]`, `Owner/event:`, `Mormo:`, a timestamp, `Action <hash>` or `Reply "yes ..."`
   and pass for the real marker, in a wrapper or in the transcript carried into a new
   conversation. These lines are now prefixed with `> ` inside wrappers, and the carried
   transcript indents continuation lines, so only real turns start a line.
3. **Medium, fixed: approvals didn't flag lookalikes.** A recipient, domain, URL or ENS name
   using Cyrillic, Greek or fullwidth letters, punycode, or a right-to-left override showed
   exactly as the attacker wanted. `approvalText` now lists code-generated warnings drawn from
   both the stored input (what runs) and the summary (what the owner reads). It also shows
   every invisible or bidi character as `<U+XXXX>`, so nothing can reorder or hide part of an
   approval.
4. **Medium, fixed: portfolio_query wasn't checked locally.** The model's SQL went straight to
   the portfolio service, which is read-only on its own side. `assertReadOnlySql` now requires
   a single SELECT or WITH ... SELECT and refuses ATTACH, PRAGMA, writes, transactions and
   `load_extension` / `readfile` / `writefile` before anything is sent.
5. **Medium, fixed: an SSRF bypass in `publicFetch` (news feeds).** URL parsing rewrites
   `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`, which the IPv4-mapped check didn't recognise.
   That opened loopback and private addresses, and NAT64 and 6to4 weren't covered either.
   IPv6 addresses are now expanded and any IPv4 address embedded in them is judged on its own.
6. **Medium, fixed: the markdown renderer had no link scheme allowlist.** `[x](javascript:...)`
   rendered as a live link on pages, vault views, review pages and share pages. The CSP
   stopped it from running. Links and images now go through `safeHref` (http, https, mailto,
   tel or relative; control characters stripped first, so `java\tscript:` is caught).
   Anything else renders as plain text.
7. **Medium, fixed: vault list and search followed symlinks.** A symlink synced into the vault
   let `doc_list` and `doc_search` read files outside it, and a link loop recursed forever.
   Symlinks are now skipped (reads through `resolve` were already contained).
8. **Medium, fixed: huge mail was loaded whole.** IMAP `read` and `attachment` downloaded and
   parsed the full message in memory with no limit. Mormo now checks the size first and
   refuses anything over 64 MB.
9. **Medium-low, fixed: a dash upload could choose its own content type.** A dropped file
   could claim `text/html` or `image/svg+xml` and be served inline on the dash origin. Only
   the known types are served inline now; anything else downloads. SVGs on the private
   `/f/` route also download now instead of rendering.
10. **Medium, fixed: mail-triggered tasks trusted a forged From.** A task woken by
    `on_mail_from` got the From header as is. Mail where Proton's DMARC verdict doesn't back
    the From domain is now marked "sender not verified" in what the run sees. Matching was
    already on the address only, never the display name.

No issue found in: mail header injection, subprocess arguments, the owner-only gate against
events, tasks and mail, attachment filenames, site paths, or magnet storage. Details below.

## Paths checked

### 1. Wrapper breakout and spoofing

| Source | Where it's wrapped | Before | Now |
|---|---|---|---|
| Tool results (web/news/calendar/fleet/hotels/travel/weather/bookings/invites...) | `untrusted()` in `src/tools/types.ts` | exact `</untrusted>` only | `wrapUntrusted` |
| Web fetch / web search | Anthropic server tools; results arrive as tool results | n/a | covered by the system prompt rule; content isn't ours to rewrite |
| Email body, sender, subject (triage) | `src/proactive/triage.ts` | headers unescaped, body exact-match | `wrapMail` |
| Follow-ups | `src/proactive/followups.ts` | headers unescaped | `wrapMail` |
| Booking extraction | `src/proactive/bookings.ts` | escaped (case-insensitive) | `wrapMail` (shared) |
| Attachments, voicemail transcripts | `mail_attachment` in `src/tools/index.ts` | filename outside escaping; body exact-match | filename and body via `wrapUntrusted` |
| Mail-trigger sender/subject | `mailContext` in `src/proactive/scheduler.ts` | exact-match; newlines kept | one line each, `wrapUntrusted`, DMARC mark |
| Triage alert replayed as an event | `src/proactive/scheduler.ts` | **no escaping** | `wrapUntrusted`; display name's bidi shown in the alert |
| Builder output | `src/main.ts` | escaped (case-insensitive) | `wrapUntrusted` (shared) |
| Carried-over transcript | `transcript()` in `src/agent/session.ts` | multi-line text could forge `Owner/event:` lines | continuation lines indented |
| Calendar / ics invites | tools via `untrusted()`; invite alerts build fixed text | as above | as above |

`neutralize()` also strips zero-width, BOM, soft-hyphen, tag and bidi-control characters
from wrapped content and notes how many it removed.

### 2. Rendering

Escape helpers (`escapeHtml` in `src/pages.ts` and its local copies) cover `& < > " '`.
Every page checked quotes and escapes its attributes. `renderMarkdown` escapes raw HTML.
JSON in `<script>` (`vaultshare.ts`) escapes `<`.

The CSP on the private pages server is `default-src 'none'`, with inline styles only,
`base-uri`, `form-action` and `frame-ancestors` set to `'none'`, plus nosniff. Brief and
report pages use their own complete policy. The app, bot and vault-share sign-in pages allow
scripts by nonce only. No `'unsafe-inline'` scripts anywhere. Checked: briefs, reports,
pages and share pages, the private app, self-edit review pages, the vault web view (always
rendered as markdown or a code block, never served raw), the status page, the dash, ops and
activity.

### 3. Approvals

`approvalText` (`src/agent/approval.ts`) runs for every tool that needs an OK. Warnings come
from `spoofWarnings`, which flags invisible or bidi characters, words mixing Latin with
Cyrillic, Greek, Armenian or Cherokee, non-ASCII or punycode in anything that looks like an
address, domain, URL or ENS name, and fullwidth letters. Recipients aren't clipped: only
fields over 300 characters are cut, and the cut says how much was left out (with a
full-text link from `preview()`).

### 4. Mail

`buildRfc822` (used by mail_send and mail_draft for both IMAP and Gmail) strips CR/LF from
every header value, encodes non-ASCII subjects as RFC 2047, and accepts only bare addresses
in To and Cc. A regression test now covers this. Auto-actions: booking-to-calendar requires
Proton's topmost Authentication-Results to show `dmarc=pass` for the From domain
(`dmarcPass`). Mail triggers match on the address, never the display name, and now mark
unverified senders.

### 5. Injection and resource limits

- **SQL:** portfolio_query is now checked locally (see above).
- **Paths:** `Vault.resolve` refuses hidden or empty segments, checks containment, and
  realpaths the nearest existing ancestor. Site paths are one folder deep with strict names.
  Attachment filenames are reduced to `[A-Za-z0-9._-]` with a random prefix. Magnet storage
  uses lstat, `O_NOFOLLOW` and `sanitizePaths`.
- **Subprocesses:** none use a shell. aria2c gets magnets over JSON-RPC, never on argv.
  ffmpeg reads stdin with `-protocol_whitelist pipe`. rsvg reads stdin. git gets `--`
  before paths.
- **SSRF:** web_fetch is Anthropic's server-side tool, so it never touches this host.
  `publicFetch` (news feeds) is https-only, checks every resolved address against loopback,
  private, tailnet, link-local and multicast ranges, and checks again at every redirect.
- **Size:** mail is capped at 64 MB (new). Attachments to the model are capped by type
  (5 MB images, 25 MB PDF, 50 MB audio, 200k characters of text). ics invites are under
  512 KB. HTTP request bodies are capped. Nothing extracts archives, so zip bombs don't
  apply. `JSON.parse` only sees capped bodies or Mormo's own data.

### 6. Owner-only gates

`runTool` refuses an `ownerOnly` tool unless the turn kind is `"owner"`. Event turns are
`"event"`, approval follow-ups are `"approval"`, and standing tasks, mail triggers and
reviews go through `isolatedTurn` as `"task"`. Only `ownerTurn` uses `"owner"`. The gate
runs before approval, so an event can't even queue an owner-only action.

## Deferred (low, or by design)

- **Medium, by design:** the owner-only gate keys on what started the turn, not on where an
  instruction came from. Inside an owner turn, an email or page read during that turn can
  still ask for an owner-only tool. Approvals and the system prompt are the defence today.
  The same goes for adding a calendar event with no attendees, which needs no approval.
- **Low:** `loop` and `runTool` default `kind` to `"owner"`. A future caller that leaves it
  out gets owner rights. Making it required is a small refactor.
- **Low:** `publicFetch` resolves DNS, then fetch resolves again, which leaves a
  DNS-rebinding window. Responses have no size cap.
- **Low:** the 95 MB check in `mail_attachment send_to_me` runs after the attachment is in
  memory. The new 64 MB message cap bounds it.
- **Low:** the public status page sends no CSP of its own (it has no scripts and escapes
  its data). The share pages' meta CSP can't carry `frame-ancestors`.
- **Low:** the Signal attachment id pattern accepts `..` (owner-authenticated, and it can
  only reach the attachments directory's parent).
- **Low:** homoglyph checks flag mixed-script words and non-ASCII identifiers. A display
  name written entirely in Cyrillic lookalikes, outside an address, isn't flagged.
- **Low:** approval summaries are model-written. Model text could imitate a `Reply "yes"`
  line, but the code and hash Mormo appends always come last.

## Out of scope, noted

- **Self-edit pipeline** (`src/selfedit.ts`, `src/tools/selfedit.ts`): not changed. Builder
  output reaching the conversation now uses the shared wrapper (in `src/main.ts`), and the
  builder's markdown on review pages gets the link allowlist through `renderMarkdown`.
- **Deploy units and host scripts** (`deploy/`, `scripts/`): not audited in this pass.
- **aria2c** gets its RPC secret on argv, visible in `/proc` to anything in its namespace
  (low, worker sandbox).
- **Portfolio service:** its read-only connection should still be verified in that repo.
  Mormo now enforces read-only on its side as well.

## Tests

`test/sanitize.test.ts` has malicious samples for each fix: every tag spelling, fake marker
lines, zero-width and RLO characters, header-line injection, a forged-transcript case,
Cyrillic and punycode recipients, `javascript:` / `data:` / `java\tscript:` links, SQL
stacking, ATTACH and `load_extension`, IPv4-in-IPv6 addresses, vault symlinks (including a
loop), scriptable dash upload types, and CRLF in mail fields.
