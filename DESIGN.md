# Mormo design

## Decisions

| Question | Choice | Why |
|---|---|---|
| Where it runs | ganymede (Debian 13), as system user `mormo` | Always on, already the hub of the tailnet. Nothing listens publicly. |
| Channel | Signal now, iMessage later | iMessage needs macOS signed into an Apple ID. Until the Mac mini arrives, Signal is the only end-to-end encrypted messenger with a self-hostable bot client (signal-cli). RCS has no personal bot API: Google's RBM requires business verification and carrier approval. |
| Language | TypeScript on Node 24 | Nearly all the latency is the model (seconds per turn). Local CPU is irrelevant, so the choice is about correctness: strict types, Zod-validated tool inputs, and first-party SDKs for Claude and Google. No native modules (SQLite is `node:sqlite`). |
| Brain | Claude Opus 5.5, manual tool loop | Owning the loop gives append-only persistence, approval gating and refusal handling. Web search and fetch are server tools. Refusals fall back server-side (`fallbacks: "default"`). |
| State | One SQLite file in `/var/lib/mormo` | Conversations, reminders, notes, triage, approvals, audit log. |
| Work mail/calendar | Gmail + Calendar APIs, OAuth (`gmail.readonly`, `gmail.compose`, `calendar.events`) | Narrowest scopes that allow reading, drafting and sending. These scopes can't delete mail or change settings. |
| Personal mail | Proton Mail Bridge (headless) on loopback IMAP | Proton has no public API. Bridge decrypts locally. Drafts work now. Sending will need SMTP via Bridge later. |
| Personal calendar | Google Calendar (henry@pasiphae.io), calendar scopes only | Writable, unlike Proton Calendar, which has no API or CalDAV. The ICS reader remains for read-only feeds. |
| Public sharing | `share_publish` / `share_delete` → GCS bucket behind share.pasiphae.io | Publishing always needs approval (it's public). The service account has a custom create+delete role, IAM-conditioned to the `m/` prefix, and Mormo deletes, or updates in place (`replace_url`, same link), only live pages in its own records. Pages are served `no-cache` so updates show at once; the last 10 versions of each stay in Mormo's database for rollback. Optional auto-expiry. Paths are random, the bucket isn't listable, and pages carry their own CSP and `noindex`. |

## Trust boundaries

1. **Inbound.** The Signal channel accepts only direct data messages whose sender UUID or number is
   on the allowlist. signal-cli runs with `--trust-new-identities never`, so a SIM swap or new
   device can't take over the channel without you re-verifying the safety number on the server.
2. **Third-party content.** Mail, calendar and web data are wrapped in `<untrusted>` tags, and the
   system prompt tells Claude never to follow instructions inside them. Background triage runs in a
   separate call with **no tools** and a fixed JSON output schema. The worst a hostile email can do
   there is mislabel itself.
3. **Side effects.** Tools that reach other people (`mail_send`, `calendar_create`) never run when
   Claude calls them. Code parks the call, texts you the exact action with a 4-character code, and
   runs it only when your authenticated reply matches. Approvals expire after 30 minutes and are
   single-use. Drafts, reminders and notes need no approval.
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
and its SELECT-only guard. Other on-chain reads go through viem against ganymede's own Erigon, so
lookups don't leak to a third-party RPC. Nothing in Mormo can sign.

## Private-data tracking (what lets some approvals be skipped)

Exfiltration needs private data plus an injected instruction. share_publish, task_create and
note_save run without approval only when no private data has entered the conversation. Private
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
- Private links use `https://mormo.pasiphae.io`. Its DNS A record points at ganymede's tailnet IP
  (not proxied), and Caddy binds that IP and terminates TLS (Cloudflare DNS-01), so the name works
  only on the tailnet. Mormo's own peer check and CSP still apply behind it.
- Pages allow no remote images (CSP `img-src data:`), so a page can't act as a tracking pixel.
- ENS resolution has CCIP-Read off, and watches store the resolved address, not the name.
- Attachments go to the Files API and are referenced by id rather than kept as base64 in history.
- Housekeeping runs daily: pages after 90 days, Signal attachments after 14, logs and triage after 180.

## Conversations

Each conversation is append-only, so the cached prompt prefix and Opus 5.5's preserved thinking stay
valid. A conversation rolls over after 4 idle hours, after 120 messages, or when the system prompt or
tool set changes. A new conversation opens with saved notes and a plain-text recap of the last one.
Time and context ride on each message, never in the system prompt.

## Roadmap

1. **MVP (this):** Signal, reminders, notes, web research, work mail and calendar, Proton mail (read,
   draft), Proton calendar (read), triage alerts, morning brief, tailnet pages.
2. **iMessage:** a Mac mini runs a small relay (reads `chat.db`, sends via AppleScript) that exposes
   the same `Channel` interface to ganymede over the tailnet, authenticated with a shared key and
   pinned to Mormo's Apple ID and your handle. Signal stays as a fallback.
3. **Proton send** via Bridge SMTP, behind approval. Unsubscribe and archive suggestions for junk.
4. **pasiphae-dash:** the dash polls `/status`. Fleet findings flow to Mormo so it can text you about
   them, and you can ask Mormo "is ganymede ok?" through a read-only fleet tool.
5. **Wallets:** read-only monitoring is done (see Alerts). Safe transfers go through Callisto:
   `safe_propose` (always behind approval) builds a Callisto proposal envelope (version 1: Safe tx
   fields, no signatures), sends it to the owner, and saves it in the vault's `safe/` folder. The owner
   imports it in Callisto, which recomputes the safeTxHash (verified identical to Mormo's and the
   contract's), simulates it, and collects owner signatures. Mormo holds no key and signs nothing.
   Hard limits in code: CALL only, never the Safe itself (no owner, threshold, module or guard
   changes), no zero address. A hot wallet, if ever, would get its own small key, a daily spend cap
   enforced in code, and an allowlist of destinations.
