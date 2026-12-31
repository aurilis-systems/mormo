# Mormo and Anthropic (Claude)

Every way Mormo uses Anthropic: which parts call the API, with what model and what data, how the self-edit builder runs Claude Code, where the key lives, what it costs and what happens when the API fails. The first section is for anyone; the rest is the technical detail, with file references. Written 2026-11-28 against the code as of a00a104. Recommendations are at the end; nothing here changes behaviour.

## In plain words

**What Anthropic does for Mormo.** All of Mormo's thinking is done by Claude, Anthropic's AI, over the internet. Mormo's own server holds your mail connection, calendar, notes, wallet data and the conversation history; when Mormo needs to think, it sends the relevant part of that to Anthropic and gets an answer back. Voice notes are the exception: they are turned into text on the host, and the recording never leaves it.

**Who calls Claude.** Your conversation with Mormo (including morning briefs, standing tasks and the weekly review, which run as the same agent). Five small background jobs that each make their own, tool-less call: email triage, the follow-ups list, travel-booking extraction from email, a legal check before actions that reach the world, and a fact check on replies that state facts without looking them up. A tiny "is it working again?" ping during outages. And, separately, the self-edit builder, which runs Claude Code to change Mormo's own code.

**One key for everything.** One Anthropic API key is used by Mormo and, as a copy, by the self-edit builder. Whoever has it can spend on your Anthropic account. It never appears in chats, pages or logs.

**What leaves the server.** Whatever a given call needs: for a chat, the conversation so far, your saved notes, and what Mormo's tools looked up (emails, calendar entries, documents, portfolio figures, web pages); for triage, the new emails themselves. Photos and PDFs you send are uploaded to Anthropic's file storage. A copy is deleted there only after you delete the file in Mormo, once no conversation can still replay it. Never sent: voice recordings, stored secrets, the trading bot's key, Signal's keys, or the API key itself.

**Safety.** Text from emails, calendars and the web is marked as untrusted, and the AI is told not to follow it. More importantly, anything that matters (sending mail, publishing, moving money, changing code) needs your approval code, which Mormo's code checks, not the AI. So an email that fools the AI still can't make anything happen without you.

**Cost.** Mormo records the price of every call it makes and texts you when a day passes your threshold ($60 by default), and again at twice that. Self-edit builds aren't in that total. Mormo doesn't know your Anthropic account's monthly limit.

**When Anthropic is down or unpaid.** Mormo notices, texts you once it's clearly not a blip, keeps your messages and answers them in order once calls work again, and runs missed briefs and tasks if they're under 12 hours late. Gaps remain: email triage failures are silent, a failure Mormo doesn't recognise as an API problem can drop a brief without a word, and the weekly review is lost if an outage covers its window. The morning brief that went missing on Nov 25 failed before this handling existed (it landed that evening).

## 1. Every call to the Anthropic API

All calls use `@anthropic-ai/sdk`, each module with its own `new Anthropic()` client. The key comes from `ANTHROPIC_API_KEY` in the environment (section 3). Nothing sets `maxRetries` except the legal and fact checks, so the SDK default applies elsewhere: retries with backoff on connection errors, 408, 409, 429 and 5xx before the error reaches Mormo's code.

| Caller | Code | Model and how chosen | API features | Context per call | Data sent |
|---|---|---|---|---|---|
| Owner conversation | `Agent.ownerTurn` → `steps` → `create` in `src/agent/agent.ts` | Mode (`src/agent/mode.ts` `setupFor`): standard uses `model`; smart and fast use `smart_model`; fast adds `speed: "fast"` on Opus only. Standard adds the advisor tool with `advisor_model` when it differs from `model`. | Beta Messages (`client.beta.messages.create`; `client.beta.messages.stream` while someone is watching the reply in the app, with one non-streamed retry if the stream breaks), tool use, server tools `web_search` and `web_fetch` (each `max_uses: 12`), advisor tool (`max_uses: 3`), top-level `cache_control` (prompt caching), `output_config.effort`, betas `server-side-fallback-2026-07-01` and `advisor-tool-2026-03-01` with `fallbacks: "default"`, fast output where configured | System prompt and 101 tool schemas plus the server tools (cached prefix), plus the whole conversation; a fresh conversation starts once a step's context passes `session.rollover_tokens` (150,000 by default). Up to 20 steps per turn, `max_tokens` 16,000 per step. Tool results are cut at 60,000 characters. | The owner's text and attachments (images and PDFs as Files API references, text inlined, voice as a local transcript), saved notes, a transcript of the previous conversation, and every tool result: mail, calendar, documents, portfolio, triage, web pages |
| Approval follow-up | `Agent.approveAndContinue` | As the owner conversation (kind `approval`, fast mode allowed) | As above | As above | The approved action's result (first 500 characters) as an event |
| Morning brief | `Scheduler.composeBrief` in `src/proactive/scheduler.ts` → `Agent.eventTurn` | As the owner conversation, never fast (kind `event`) | As above | As above, inside the owner conversation | Calendar, triage, alerts, follow-ups, invites, reminders, usage, weather, fleet status, as the model gathers them with tools |
| Standing tasks | `Scheduler.runTask` → `Agent.isolatedTurn` | Always standard mode (`run(true)`), never fast | As above; nothing persisted; shares the cached prefix | A fresh history: the task's instructions, its memory, and the mail that woke it (wrapped) | Whatever the task's tools read. Evening briefs, if set up, are standing tasks; no code schedules them |
| Weekly review, `/weekly` | `Scheduler.weekly`, `/weekly` in `src/main.ts` → `Agent.isolatedTurn` | Standard | As standing tasks | As standing tasks | Follow-ups, invites, reminders, alerts, triage, calendar, tasks, 14 days of usage |
| Email triage | `classify` in `src/proactive/triage.ts`, every `triage.interval_minutes` (10) | `triage_model`, `triage_effort` | Messages with structured output (`client.messages.parse`, `zodOutputFormat`); no tools | Up to 20 emails per call, each body cut to 4,000 characters, plus `owner_context` and saved notes; `max_tokens` 8,000 | Sender, recipients, subject, date and body of each new email on triage-enabled accounts |
| `mail_archive` classification | `classifyMail` in `src/main.ts` (the same `classify`) | `triage_model` | As triage | As triage | Emails in an archive batch that triage hasn't seen |
| Follow-ups refresher | `judge` in `src/proactive/followups.ts`, every 2 hours | `triage_model`, `triage_effort` | Structured output, no tools | Up to 15 emails per call, 3,000 characters each, at most 40 per account per run; `max_tokens` 6,000 | Headers and bodies of recent threads (21 days) that may leave a reply owed |
| Booking extraction | `extractBookings` in `src/proactive/bookings.ts`, after triage; also `backfillBookings` once at first start | `triage_model`, effort `low` | Structured output, no tools | One email per call, up to 12,000 characters; `max_tokens` 8,000 | Sender, subject, date and body of mail that looks like a travel booking |
| Legal check | `checkLegal` in `src/agent/legal.ts`, from `Agent.legal` | `legal_check.model` (Haiku by default) | Structured output, no tools, `maxRetries: 0`, `legal_check.timeout_ms` (15 s) | The request (up to 4,000 characters) and the tool input (up to 12,000); `max_tokens` 400 | The owner's latest message or what started the turn, and the input of the tool about to run (an email's text, a page, a transfer) |
| Fact check | `checkFacts` in `src/agent/factcheck.ts`, from `Agent.factGate`, only on a finished reply from a turn that looked nothing up and that might state facts | `fact_check.model` (Haiku by default) | Structured output, no tools, `maxRetries: 0`, `fact_check.timeout_ms` (8 s) | The request (up to 3,000 characters), the draft reply (up to 8,000) and the names of the tools called this turn; `max_tokens` 400 | The owner's latest message or what started the turn, and the reply about to be sent (which can repeat private data from earlier in the conversation) |
| Outage probe | `probe` passed to `ApiHealth` in `src/main.ts` | `model` | Messages, `max_tokens` 1 | The word "ping" | Nothing private |
| Files API | `uploadFile`, `downloadFile` in `src/main.ts` | none | `files.upload`, `files.retrieveMetadata`, `files.download` | Images up to 5 MB, PDFs up to 25 MB (`src/agent/attachments.ts`) | Photos and PDFs the owner sends; images and PDFs from `mail_attachment` read; downloads of code-execution output for `send_file` and `file_publish` (up to 90 MB) |
| Behaviour evals | `src/eval/harness.ts` and `src/eval/run.ts`; run by the builder after changes to `src/agent/` or `src/tools/`, or by hand | Sonnet 5.5, effort medium by default, as the live config; `MORMO_EVAL_MODEL` and `MORMO_EVAL_EFFORT` choose another | As the owner conversation | Synthetic scenarios | Made-up mail and calendar data, no owner data |
| Self-edit builder | Claude Code, section 2 | Fixed Opus (`--model` in the builder script) | Claude Code's own use of the API | The repository and the owner's request | Source code and the request text |

Notes on the table:

- **Models.** The code defaults (`src/config.ts`) are Opus for `model`, `smart_model`, `advisor_model` and `triage_model`, and Haiku for `legal_check.model`. With those defaults the advisor is off, because it only runs when it differs from `model`. `config.example.toml` suggests Sonnet for `model` and `triage_model` with Opus as the advisor. The live config is on the host, not in the repo; `mode_set` and the ops page show the current setup.
- **Voice** is not an Anthropic call: `src/agent/voice.ts` runs ffmpeg and whisper.cpp locally, and only the transcript enters the conversation.
- **Approval summaries** are built by code (`src/agent/approval.ts`), not by a model.
- **Batch API**: not used. **Code execution**: `agent.ts` declares no code-execution tool, but `outputFiles` collects file ids from `code_execution_tool_result` blocks in the history, and `send_file` and `file_publish` rely on them; the prompt tells the model it can make files with code execution. Which configured tool produces those blocks today is not established from the code (see the hardening list).
- **Advisor** consultations come back in `usage.iterations` and are recorded separately at the advisor model's price.
- **Fast mode** is used only for kinds `owner` and `approval`. A 429 on a fast call retries at standard speed and keeps standard for 10 minutes (`Agent.create`).

**Prompt cache.** Tools and system prompt are one shared prefix for conversations and standing tasks,
cached for an hour (`run` in `src/agent/agent.ts`); the conversation after it uses the five-minute
cache. `src/usage.ts` bills the two kinds of write at their own rates.

**Tools sent.** In production only tools whose integration is set up are sent
(`src/tools/available.ts`), and the system prompt names the missing ones. The behaviour suite sends
every tool. Section 5 lists them all.

## 2. The self-edit builder (Claude Code)

The owner asks for a change; Mormo queues it after the owner's approval (`code_change_request`); a separate, sandboxed service builds it; the owner approves the exact diff; a root-run shipper deploys it. The builder's side is in `deploy/selfedit/`; Mormo's side is `src/selfedit.ts` and `src/tools/selfedit.ts`.

**How Claude Code is invoked** (`deploy/selfedit/builder.sh`). For each job in `/var/lib/mormo-jobs/queue`: a fresh branch from `origin/main`, `npm ci`, then

```
claude -p "<fixed prompt around the owner's request>" --output-format stream-json --verbose --model claude-opus-5-5
  --max-budget-usd 8 --no-session-persistence --permission-mode acceptEdits
  --allowedTools Read Edit Write Glob Grep "Bash(npm run typecheck)" "Bash(npm test)" ...
  --disallowedTools WebFetch WebSearch
```

with 45 minutes to finish. A run that errors, or stops at its budget or time limit, fails the build with that reason; what it had changed is kept for a retry, never offered to ship. Its shell use is limited to typecheck, tests, `npx tsx --test` and read-only git. The builder script then commits, refuses any diff that touches `deploy/`, `scripts/`, `.github/`, `src/selfedit.ts` or `src/tools/selfedit.ts` (or adds binaries outside `design/`), runs typecheck and tests again itself, and runs the behaviour evals when `src/agent/` or `src/tools/` changed. Failing checks are run once more on main without the change, to tell a bad change from a broken main. It never pushes or deploys. Claude Code is installed root-owned under `/usr/local/lib/mormo-claude`, so the builder can't replace it; `DISABLE_AUTOUPDATER` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` are set.

**Sandbox** (`deploy/selfedit/mormo-builder.service`). Runs as `mormo-builder`, `NoNewPrivileges`, `ProtectSystem=strict`, writable only `/var/lib/mormo-builder` and the results folder, `PrivateTmp`, `PrivateDevices`, no capabilities. `InaccessiblePaths` hides Mormo's state (`/var/lib/mormo`), its secrets (`/etc/mormo`), the shipper's GitHub key, the mail bridge, `/data`, `/root` and `/home`.

**Network.** Internet only: `IPAddressDeny` blocks the tailnet range and private networks, except Tailscale's DNS resolver. It can reach the Anthropic API and the npm registry, and, through `npm test` and `npm ci`, anything else on the public internet; nothing in the unit restricts destinations beyond private ranges.

**Credentials.** Its own env file, `/etc/mormo-builder/env` (`root:mormo-builder`, 0640), written by `deploy/selfedit/setup.sh` as a copy of the `ANTHROPIC_API_KEY` line from `/etc/mormo/env`. Builder and runtime therefore share one key. The builder has no GitHub access (the source refresh runs privileged before it starts) and no Mormo secrets.

**What it can touch.** Its own checkout and the job results, which Mormo reads and shows on the review page. Not Mormo's database, conversations, mail, vault or keys. What ships is decided by the owner's approval of the exact diff hash and by the shipper's own checks, not by the builder.

**Cost.** Capped at $8 per build by `--max-budget-usd`; the reported cost is in each job's `result.json` (`cost_usd`) and shown with the build, but it is not written to Mormo's `usage` table, so it is missing from `usage_report`, the daily alert and the dashboard (the comment on `costSummary` in `src/usage.ts` says so). Evals run by the builder are not recorded either.

## 3. Credentials

**Where the key lives.** `/etc/mormo/env`, created by `scripts/setup-host.sh` as `root:mormo` 0640; the owner adds the `ANTHROPIC_API_KEY=` line by hand (`docs/setup.md`). A copy is in `/etc/mormo-builder/env` (section 2). It is not in `config.toml`, the repo or Mormo's secret store.

**How it's loaded.** systemd reads the file into Mormo's environment (`EnvironmentFile=` in `deploy/mormo.service`); every `new Anthropic()` picks it up from `process.env`. `src/main.ts` only warns at start if it is missing. `scripts/deploy.sh` checks the line exists (it greps, never prints it) before starting Mormo. `scripts/eval.sh` sources the file to run evals by hand as `mormo`.

**Which processes can read it.**

- Mormo (`mormo.service`, user `mormo`): in its environment, and as a file through the group.
- Any child process Mormo starts inherits that environment, since no spawn clears it: ffmpeg and whisper for voice, git for the vault, the renderer for printouts.
- signal-cli (`deploy/signal-cli.service`) runs as the same user `mormo` and gets only `/etc/mormo/signal.env` in its environment, but its unit doesn't hide `/etc/mormo`, so it could read the key file.
- The builder: its own copy only; `/etc/mormo` is inaccessible to it.
- root.

**Where it never goes.** Not to the model (no tool reads the environment), not into pages or chats. Mormo's code never logs it; the ops page's log tail also replaces anything shaped like an Anthropic key with `[secret]` (`src/ops.ts`), and API health keeps the error class only, never the error text (`src/apihealth.ts`).

**Rotation.** Not automated. By hand:

1. Create a new key in the Anthropic console (ideally one per process, see the hardening list).
2. On the host, replace the `ANTHROPIC_API_KEY=` line in `/etc/mormo/env` with an editor (not by echoing it, which leaves it in shell history), keeping `root:mormo` 0640.
3. `sudo systemctl restart mormo`; the key is read only at start.
4. Update the builder's copy: re-run `deploy/selfedit/setup.sh` (idempotent; it rewrites `/etc/mormo-builder/env` from `/etc/mormo/env`), or edit that file directly. The builder reads it at each build.
5. Send Mormo a message and check `fleet_status` shows the API up, then revoke the old key in the console.

A revoked or wrong key shows as `auth` in API health and is texted to the owner after 2 failed calls or 5 minutes (section 6).

## 4. Data flow and privacy

**Per caller, what leaves the host for Anthropic.** As in the table in section 1. In short: the owner conversation sends the conversation itself plus everything its tools return, which can include any mail, calendar entry, vault document, portfolio figure, triage summary or web page it reads. The background calls send only the emails they judge. The legal check sends the request and the proposed action. The fact check sends the request and the draft reply. Files the owner sends (images, PDFs) and email attachments the model reads are uploaded to the Files API and referenced by id.

**Untrusted-content wrapping.** Third-party text reaches the model inside `<untrusted source="...">` tags (`untrusted` in `src/tools/types.ts`), with any closing tag inside it neutralised:

- Tool results: `mail_search`, `mail_read`, mail archive previews, `followups_list`, `calendar_list`, `triage_recent`, `share_versions`, Jovitrack portfolio data, and travel, hotel, news, weather, charts, alerts, invites, bookings, briefs, fleet, activity, bot, Coinbase, trades and positions results.
- `mail_attachment`: text is wrapped; an image or PDF can't be wrapped, so it is preceded by a wrapped note saying it is data.
- The mail that wakes a standing task (`mailContext` in `src/proactive/scheduler.ts`) and triage alert text replayed into the conversation.
- Background calls: each email is its own `<untrusted>` block (triage, follow-ups, bookings; bookings also strips anything that looks like the tag), and the legal check wraps its inputs in `<data>` tags. The fact check wraps the request and draft in `<untrusted>` blocks, and the claims it sends back to the model for a verify pass are wrapped again.
- Events Mormo records (reminders, task results, alerts) are marked `[contains private data]` and their links defanged (`defang`).
- Not wrapped: `web_search` and `web_fetch` results, which the API inserts server-side; the system prompt's safety rule 1 (`src/agent/prompt.ts`) still names web content as untrusted. Vault documents (`doc_read`) are the owner's own and aren't wrapped.

**What is stored locally** (`/var/lib/mormo`, SQLite `mormo.db` unless noted):

| What | Where | Kept |
|---|---|---|
| Conversations, including tool results and API response blocks | `sessions`, `messages`, `session_meta` (`src/agent/session.ts`) | Indefinitely; housekeeping keeps conversations |
| Saved notes | `notes` | Until deleted |
| Usage, one row per API call (kind, model, speed, tokens, searches, cost, task) | `usage` (`src/usage.ts`) | 400 days |
| Standing-task runs and their cost | `task_runs` | 400 days |
| Triage results (summary, importance) | `triage` | 180 days |
| Follow-up judgments | `followup_judgments` | 60 days |
| Legal checks that weren't "allow" | `legal_checks` | Not pruned |
| Owner messages queued during an API outage, with attachment blocks and transcripts | `api_queue` | Until answered |
| API health state | `kv` (`api.state`, `api.last_success`, `api.last_outage`) | Overwritten |
| Pending approvals | `pending_actions` | 30 days |
| Received attachments | signal-cli's attachments folder | 14 days |
| Self-edit results and diffs | `/var/lib/mormo-jobs/results` | Not pruned by Mormo |

The nightly backup (`src/backup.ts`) carries the database, encrypted to a key held off the server.

**Retention at Anthropic.** Nothing in the code sets it. Photos and PDFs you send stay in the Anthropic account's file storage. A copy is deleted there only after you delete the file in Mormo, once no conversation can still replay it. Other uploads, such as mail attachments Mormo reads, are never deleted. Message data follows the Anthropic organisation's own retention settings, which should be checked in the console.

**Never sent to Anthropic by Mormo's code:** voice recordings (transcribed locally); stored secret values (`src/secrets.ts`; tools see labels, `secret_reveal` sends the owner a one-time link without the model learning the value); the trading bot's key (`src/bot/signer.ts`); Signal's keys and account data; API keys and tokens for other services; full card numbers in the owner's messages (redacted in `src/main.ts` before the turn). Private data reaching a web search is restricted by the prompt only (safety rule 4), not by code.

## 5. Tools the model can call

Every tool Mormo defines (`TOOLS` in `src/tools/index.ts`), grouped by area. **Approval**: "always" means the call is parked until the owner replies with the code; "if private data" means only when private data is in the conversation (as defined in `docs/approvals.md`); "—" means none. **Legal check**: whether `inScope` in `src/agent/legal.ts` sends the call to the legal check. **Kind**: read-only, private (its results mark the conversation as holding private data), or what it changes.

**Mail**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `mail_search` | — | — | read-only, private |
| `mail_read` | — | — | read-only, private |
| `mail_attachment` | — | — | read-only, private; `send_to_me` forwards to the owner |
| `voice_retranscribe` | — | — | read-only; transcribes one of the owner's voice notes kept for 24 h, on the host |
| `mail_archive` | if the batch holds recent important, security or unclassified mail | — | moves mail, private |
| `mail_archive_older_than` | always for the real run; the dry run doesn't ask | — | moves mail, private |
| `mail_undo_archive` | — | — | moves mail back |
| `mail_draft` | — | if a recipient isn't the owner | creates a draft |
| `mail_send` | always | yes | sends mail |
| `followups_list` | — | — | read-only, private |
| `followup_update` | — | — | local list |
| `triage_recent` | — | — | read-only, private |

**Calendar, invites and bookings**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `calendar_list` | — | — | read-only, private |
| `calendar_create` | unless owner-directed (own message or approval follow-up), no attendees, own calendar, starts within 2 years, ≤ 24 h | if it has attendees | changes calendar |
| `calendar_update` | unless owner-directed, no attendees, own calendar | if Google will email attendees | changes calendar |
| `calendar_delete` | unless owner-directed, no attendees, own calendar | if Google will email attendees | changes calendar |
| `invites_list` | — | — | read-only, private |
| `invite_add` | — | — | copies an invite to the calendar, no attendees |
| `invite_ignore` | — | — | local list |
| `bookings_list` | — | — | read-only, private |
| `booking_add` | always | — | changes calendar |
| `credits_list` | — | — | read-only, private |
| `credits_upsert` | — | — | local ledger; owner-direct only |
| `credits_update` | — | — | local ledger; owner-direct only |

**Notes, reminders, tasks and documents**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `reminder_create` | — | — | local |
| `reminder_list` | — | — | read-only, private |
| `reminder_cancel` | — | — | local |
| `reminder_snooze` | — (owner-directed only) | — | local; may move the owner's own calendar event |
| `note_save` | unless owner-directed | — | local, seen by every later conversation |
| `note_list` | — | — | read-only, private |
| `note_delete` | unless owner-directed | — | local |
| `file_list` | — | — | read-only, private; the photos and PDFs the owner sent |
| `file_delete` | unless owner-directed | — | local at once; Anthropic's copy once no conversation can replay it |
| `task_create` | unless owner-directed | — | local, replayed later as instructions |
| `watch_create` | — | — | local |
| `task_list` | — | — | read-only, private |
| `task_cancel` | — | — | local |
| `task_memory` | — | — | local |
| `agenda_add` | — | — | local; owner turns and approval follow-ups only |
| `agenda_list` | — | — | read-only, private |
| `agenda_close` | — | — | local; owner turns and approval follow-ups only |
| `agenda_snooze` | — | — | local; owner turns and approval follow-ups only |
| `doc_create` | — | — | writes the vault (git history kept) |
| `doc_read` | — | — | read-only, private |
| `doc_edit` | — | — | writes the vault |
| `doc_list` | — | — | read-only, private |
| `doc_search` | — | — | read-only, private |
| `doc_history` | — | — | read-only |

**Pages, files and sites**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `page_publish` | — | — | private tailnet page |
| `send_file` | — | — | sends a file to the owner |
| `file_publish` | always when `public: true` | when `public: true` | private link, or public |
| `render_printout` | — | — | local render |
| `share_publish` | if private data | yes | public page |
| `share_list` | — | — | read-only, private |
| `share_versions` | — | — | read-only, private |
| `share_delete` | — | — | takes a page down |
| `site_publish` | if private data | yes | private preview site; owner-direct only |
| `site_go_public` | always | yes | public site; owner-direct only |
| `site_list` | — | — | read-only |
| `site_delete` | — | — | takes a site down |
| `magnet_fetch` | — | — | queues a torrent download behind the VPN, private; owner-direct only |
| `magnet_status` | — | — | read-only, private |
| `magnet_list` | — | — | read-only, private |
| `magnet_pin` | — | — | keeps a download past 30 days |
| `magnet_delete` | — | — | cancels or deletes a private download |
| `magnet_publish` | always | yes | public copy of torrent content |
| `magnet_unpublish` | — | — | takes a public copy down |
| `brief_publish` | — | — | private page |
| `brief_list` | — | — | read-only, private |
| `brief_theme` | — | — | brief page look; owner-direct only |
| `report_publish` | — | — | private page |
| `price_chart` | — | — | read-only; publishes a private report |

**Money, crypto and portfolio**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `portfolio_schema` | — | — | read-only, private |
| `portfolio_query` | — | — | read-only, private |
| `portfolio_price` | — | — | read-only, private |
| `portfolio_chain_state` | — | — | read-only, private |
| `eth_lookup` | — | — | read-only, private |
| `market_prices` | — | — | read-only |
| `asset_search` | — | — | read-only |
| `wallet_list` | — | — | read-only, private |
| `wallet_add` | — | — | adds monitoring |
| `wallet_remove` | always | yes | removes monitoring |
| `wallet_expect` | always | — | quiets alerts for a wallet |
| `coinbase_balances` | — | — | read-only, private |
| `coinbase_deposit_address` | — | — | read-only, private |
| `trade_add` | — | — | local ledger, private; chain cross-check read-only; owner-direct only |
| `trade_list` | — | — | read-only, private |
| `trade_update` | — | — | local ledger, private; owner-direct only |
| `trade_delete` | — | — | local ledger; owner-direct only |
| `trade_verify` | — | — | chain reads only, private; owner-direct only |
| `positions_list` | — | — | read-only, private |
| `safe_propose` | always | yes | proposes a Safe transaction |
| `bot_status` | — | — | read-only, private |
| `bot_control` | always, except `pause` and `kill` | for `start` and `withdraw` | controls the trading bot |

**Travel, weather and news**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `weather` | — | — | read-only |
| `news_headlines` | — | — | read-only |
| `guardian_search` | — | — | read-only |
| `news_feeds` | for `add` only | — | local feed list |
| `travel_places` | — | — | read-only |
| `flight_search` | — | — | read-only |
| `flight_book_links` | — | — | read-only |
| `traveller_profile` | — | — | read-only |
| `hotel_search` | — | — | read-only |
| `hotel_details` | — | — | read-only |
| `hotel_quote` | — | — | read-only |
| `hotel_bookings` | — | — | read-only, private |
| `hotel_book` | always | yes | books and pays |
| `hotel_cancel` | always | yes | cancels a booking |

**Secrets and the portal**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `secret_request_link` | — | — | sends the owner an entry link; owner-direct only |
| `secret_list` | — | — | read-only, private (labels only) |
| `secret_reveal` | always | yes | sends a one-time link; owner-direct only |
| `secret_delete` | always | — | deletes a secret; owner-direct only |
| `portal_user_add` | always | — | adds a portal user with named areas and texts the owner their link; owner-direct only |
| `portal_invite` | always | — | re-sends an existing portal user's link |
| `portal_revoke` | — | — | revokes access |
| `portal_users` | — | — | read-only: users, areas, last sign-in, passkey count |
| `vault_share_link` | — | — | owner-page link |
| `app_passkey_link` | always | — | texts the owner an app passkey link; owner-direct only |
| `app_password_link` | always | — | texts the owner a one-time link to set an app password; owner-direct only |
| `app_password_off` | — | — | turns app password sign-in off; owner-direct only |
| `chat_invite` | always | — | mints a chat app invite and texts the owner the link; owner-direct only |
| `chat_revoke` | always | — | revokes an unused chat app invite |
| `chat_list` | always | — | lists chat app accounts (usernames wrapped as untrusted) and unused invites |
| `chat_ban` | always | — | bans a chat app account; owner-direct only |

**Operations and Mormo itself**

| Tool | Approval | Legal check | Kind |
|---|---|---|---|
| `alerts_recent` | — | — | read-only, private |
| `alert_ack` | — | — | silences repeats; owner-direct only |
| `usage_report` | — | — | read-only |
| `fleet_status` | — | — | read-only, private |
| `activity_log` | — | — | read-only, private |
| `approvals_pending` | — | — | read-only, private |
| `ops_link` | — | — | read-only |
| `mode_set` | over 24 hours or indefinitely | — | changes model and price; owner-direct only |
| `code_change_request` | always | yes | queues a self-edit; owner-direct only |
| `code_changes` | — | — | read-only |
| `pipeline_status`, `pipeline_log` | — | — | read-only |
| `pipeline_repair` | always | — | one of five fixed repairs, run by a root-owned script (`deploy/selfedit/repair.sh`) |
| `code_ship` | always | — | ships an approved diff |
| `code_revert` | always | — | queues a revert; owner-direct only |
| `research_trial` | if private data | — | queues a trial of public software in the research worker's sandbox (`docs/research-runner.md`) |
| `research_report` | — | — | read-only; trial output wrapped as untrusted |

**Server tools** (run by Anthropic, declared in `Agent`'s constructor and `run`): `web_search` and `web_fetch`, 12 uses each per call, no approval, no legal check, results not wrapped by Mormo; `advisor`, up to 3 consultations, only in standard mode when an advisor model is set.

**Prompt-injection defences, in order of strength:**

1. **Approval in code.** A gated tool never runs when the model calls it. The exact input is stored, hashed and texted to the owner with a code; only a reply on the owner's authenticated channel, matched by code before the model sees it, runs it (`src/agent/actions.ts`, `Agent.executeApproved`). The model never sees the code.
2. **Owner-direct tools** (`ownerOnly`) refuse to run in event, task or approval turns, so mail that wakes a task can't reach them.
3. **The private-data rule.** Tools that could leak (`share_publish`, `site_publish`) ask once anything private has been read, and standing tasks always count as private (`Agent.touchesPrivateData`). The owner's own writes (notes, standing tasks, calendar events without attendees) follow the core principle in docs/DESIGN.md instead: no approval in a turn the owner directed (`ownerDirected`), an approval in any other.
4. **Quarantined background models.** Triage, follow-ups, bookings and the legal check have no tools and a fixed output shape; bookings handles one email per call so one email can't claim another sender's trust, and confirmation numbers not in the email are dropped.
5. **The legal check** can refuse or add a note, never approve; a failed check is "unchecked", and for money or public actions that is shown in the approval.
6. **Wrapping and the system prompt's safety rules** (`src/agent/prompt.ts`), which depend on the model complying.

## 6. Cost, limits and API failures

**Metering.** Every model response's `usage` is written with `recordUsage` (`src/usage.ts`) under a kind: `owner`, `event`, `approval`, `task`, `advisor`, `triage`, `followups`, `bookings`, `legal`. The model recorded is the one the API says served the call (`res.model`), so a server-side fallback shows up. Cost is computed locally from a price table in `src/usage.ts` (2x for fast output, $10 per 1,000 web searches; an unknown model is priced as Opus). Not recorded: the outage probe, Files API calls, evals and self-edit builds. Recorded cost is Mormo's estimate, not Anthropic's invoice.

**Reports.** `usage_report` (`usageReport`) gives per-day totals by kind, the three biggest calls and cost per standing task; the brief mentions yesterday's cost and the weekly review compares weeks. The dashboard reads `costSummary`, with month-to-date and a projected month.

**Daily alert.** `Scheduler.checkSpend`, every 5 minutes: once today's recorded spend reaches `spend.daily_alert_usd` ($60 by default) it raises a `notify` alert, and `urgent` at twice the threshold. Nothing stops spending. There is no monthly threshold, and Mormo doesn't know the organisation's monthly spend limit.

**When calls fail** (`src/apihealth.ts`). `classifyApiError` sorts errors into `billing` (message mentions credit balance, billing, payment or usage limits, which covers the monthly spend limit), `auth` (401, 403), `rate_limit` (429) and `overloaded` (529, other 5xx, connection errors). Anything else is not an API failure to ApiHealth.

- The owner's message: on a classified failure (`handle` in `src/main.ts`) it is queued in `api_queue` with its attachment blocks and answered in order on recovery. Unclassified errors get "Something went wrong on my end" with the first 200 characters of the message.
- API health is told through `onError` in `src/main.ts`. Billing and auth are texted after 2 failed calls or 5 minutes ("update payment at console.anthropic.com", which reads the same for a spend limit as for a failed card), and other kinds after 15 minutes, repeated every 2 hours. A canned "got it" goes out at most hourly while messages queue.
- While down, the scheduler skips the brief, weekly review, triage, follow-ups and agent tasks, and probes with a 1-token call, backing off from 30 seconds to 10 minutes. The first success sends "mormo is back", replays the queue, and lets missed briefs and tasks run if under 12 hours late (`catchUp`); older ones are skipped with a text.
- Overloads first go through the SDK's retries and, on the main conversation, the API's server-side fallback (`fallbacks: "default"`).
- A mail from an Anthropic domain about a failed payment raises a `notify` alert (`anthropicPaymentFailed`), but only through triage, which is itself an API call.
- The legal check does one try within 15 seconds; a failure is logged to `legal_checks` and the turn continues.

**Loops that fail silently or lose work:**

1. **Triage.** `runTriage` catches classification errors itself and logs a warning; they never reach `onError`, so API health isn't told and nothing pauses. The mail stays unseen and is retried each poll, so nothing is lost, but alerts stop without a word. If triage is the only thing calling the API (a quiet night), an outage isn't noticed until some other call fails.
2. **Briefs on an unrecognised error.** `brief` marks the day done before composing; `composeBrief` unmarks it only when `classifyApiError` recognises the error. Any other failure (a new error message for a spend limit or a disabled organisation, a bug) leaves the day marked: no brief, no text, only a log line and the ops page's last error.
3. **Standing tasks on an unrecognised error** (including evening briefs, if they are tasks) count a failure; the owner hears only at 3 failures in a row. A run that replies `NOTHING` is silent by design.
4. **The weekly review** retries within 6 hours of its slot; an outage covering that window loses the week's review without a note, since it doesn't use `catchUp`.
5. **The follow-ups refresher** skips a batch silently when the response has no parsed output.

**Nov 25 and Nov 26.** Nov 25: the API failure handling (commit 3a2d407) landed at 18:21 UTC that day, after the morning brief was due, so that brief failed under the earlier code, which kept no retry. Nov 26 evening: no code schedules an evening brief, so it comes from a standing task, whose schedule lives in the `tasks` table on the host, not in the repo. From the code, a recognised API failure would have put the run back for catch-up (or produced a "Skipped" text after 12 hours), so a brief that vanished without a text points to an unrecognised error (item 3), or to a run that replied `NOTHING`. Checking the journal for `task <id>` errors around that time would tell which.

## 7. Failure modes and single points of dependence

- **One provider.** Every reply, brief, task, triage decision and legal check depends on the Anthropic API being reachable, paid and not rate limited. Reminders, alerts, watches, wallet monitoring, fleet checks and backups run in code and continue; nothing answers the owner in words.
- **One key, one organisation.** Runtime and builder share a key and so a spend limit, rate limits and blast radius: a runaway build or a leaked builder key can exhaust what the owner's conversation needs, and revoking one stops both.
- **One payment method.** A failed card shows up first as a payment mail (if triage is working), then as `billing` errors.
- **The error classifier.** Catch-up, queueing and alerts all depend on `classifyApiError` recognising the error's wording.
- **The channel.** Outage texts go out over Signal or iMessage; if the channel is also down, the owner learns nothing (the pager isn't used for API health).
- **Unbounded storage at Anthropic.** Files API uploads accumulate unless the owner deletes the files they came from.
- **Configuration drift.** Code defaults and `config.example.toml` disagree on the main and triage models (section 1), so cost and behaviour depend on the live file.

## Recommended hardening

Ordered by protection per unit of work. Recommendations only; none is implemented by this document.

1. **Separate keys per process**: one for the runtime, one for the builder (and evals), ideally in separate Anthropic workspaces, so each has its own spend cap and can be revoked alone.
2. **Workspace spend caps** in the Anthropic console: a monthly cap on the builder's workspace well below the runtime's, so builds can never use up the owner's conversation budget.
3. **Report triage failures to API health** (pass classify errors to `onError`), so a failing API is noticed on a quiet night.
4. **Make brief and task failures visible**: when a brief or agent task fails for any reason, unmark it for a retry or send a one-line "the brief failed: <reason>"; tell the owner on the first task failure, not the third.
5. **Catch up the weekly review** after an outage with `catchUp`, like the brief.
6. **Widen and test the error classifier** against the API's actual messages for spend limits, disabled organisations and expired credit, and word the billing text for the spend-limit case ("monthly limit reached" as opposed to "update payment").
7. **Route API-health alerts to the pager** when an outage passes an hour, since the owner may not be looking at chat.
8. **Record all spend**: write the builder's `cost_usd` and eval costs into `usage` under their own kinds, and add a monthly threshold alert set below the organisation's limit.
9. **Delete the remaining Files API uploads** (mail attachments, and photos and PDFs the owner hasn't deleted) after a set number of days.
10. **Clear the environment for child processes** (ffmpeg, whisper, git, the renderer) and add `InaccessiblePaths=/etc/mormo` to `signal-cli.service`, so only Mormo can read the key.
11. **Settle code execution**: either declare the code-execution tool explicitly or drop `send_file`'s and the prompt's reliance on it, and document which.
12. **Graceful degradation**: when the configured model fails with overload after retries, fall back once to a smaller model for owner replies (marked as such), and let a canned reply say what still works in code (reminders, alerts) during an outage.
