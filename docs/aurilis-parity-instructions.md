# Bringing Aurilis to parity with Mormo: instructions for a fresh session

For a model working in the `aurilis-core` repo (https://github.com/pasiphae00/aurilis-core) with
no other context. Mormo's side is described in [mormo-audit.md](mormo-audit.md); this file says
what to build in Aurilis, in what order, and when each step is done.

## Summary for the owner (one screen)

- **Aurilis wasn't read.** The session that wrote this couldn't reach GitHub: its sandbox refuses
  network calls. So the "Aurilis status" column below is marked **check**, and step 0 is for the
  next session to read the files listed in section 2 and fill it in.
- **The gap table** (section 3) lists 30 Mormo features, from channels and approvals to
  self-edits.
- **The build order** (section 5) has 20 small steps. The first six are the safety floor
  (approvals, untrusted wrapping, secrets, owner-only tools, activity log, legal check). Nothing
  that sends, publishes, books or moves money gets built before them.
- **What to copy:** code-checked approvals, untrusted wrapping, secrets the model never reads,
  quarantined calls, the money boundary.
- **What not to copy:** Mormo's US/NY legal assumption, its host names and people, its
  third-party data sinks, and its huge files.
- **The "no creative work" rule isn't Mormo's.** Mormo builds games and sites on request. If
  Aurilis's PRINCIPLES.md or CLAUDE.md has that rule, Aurilis keeps it and drops Mormo's
  site-building tools.
- **Done for each step:** `go test ./...` passes, the step's own tests pass, and docs/backlog.md
  is updated.

## 1. Ground rules for this session

1. **Read before writing.** Do step 0 first. Aurilis's own rules (PRINCIPLES.md, CLAUDE.md,
   rfcs/) win over anything here. Where they conflict, follow them, and note the conflict in
   docs/backlog.md.
2. **Small steps.** One step, one branch or commit series, with tests. Don't start the next step
   until the current one meets its done criteria.
3. **Don't port Mormo's TypeScript line by line.** Port the behaviour and the safety properties,
   in Aurilis's shape: the aurilisd engine, store, scheduler and control socket; the `aurilis`
   CLI; aurilis-web; the Swift mac dash; MCP-style extensions.
4. **Nothing private leaves the machine** except through a gated action the owner approved.
   Don't add telemetry, third-party analytics or crash reporting.
5. **No real names, hosts or addresses** from Mormo (people, the owner's domains, wallet
   addresses, tailnet names). Use config.
6. **Ask before** anything new that's outward-facing: a new public endpoint, a new third-party
   service, a new credential.

## 2. Step 0: read Aurilis first (the gap this doc couldn't close)

This doc was written without seeing Aurilis. Before step 1, read these and record what you find
in the gap table's "Aurilis status" column. Use `ls`/`git ls-files` to find the real paths: the
names below come from the owner's description, not from the repo.

- `README.md`, `PRINCIPLES.md`, `CLAUDE.md`: the rules. Note any rule about creative work,
  approvals, secrets or network access.
- `docs/backlog.md`: what's planned. Don't duplicate an item; extend it.
- Everything in `rfcs/`: accepted designs. A step here that an RFC already covers follows the RFC.
- The aurilisd daemon: engine (the agent or tool loop), store (schema and migrations), scheduler,
  and control socket (protocol and permissions).
- The `aurilis` CLI: its commands, and how it authenticates to the socket.
- `aurilis-web`: routes, auth, and what it binds to.
- The Swift mac dash: what it shows and how it talks to the daemon.
- The extensions layer: how a tool is declared, its schema, and whether a tool can declare that
  it needs approval.
- `go.mod` and CI config: the Go version, test command and linters.

**Done when:** every row of the gap table has a status (**has**, **partial**, **missing** or
**n/a**) with a file path for **has** and **partial**, and the build order below is re-checked
against it. Commit that as an edit to this file's table (or a copy in Aurilis's docs/).

## 3. Gap table

Mormo's column is from [mormo-audit.md](mormo-audit.md). "Where to look" is a guess at the
Aurilis component to check.

| # | Mormo feature | Where in Mormo | Where to look in Aurilis | Aurilis status |
|---|---|---|---|---|
| 1 | Owner-only sender allowlist per channel | `src/channels/*` | engine, control socket | check |
| 2 | Signal channel (signal-cli, identity watch) | `src/channels/signal.ts` | extensions | check |
| 3 | iMessage relay from a Mac | `src/relay/` | extensions, mac dash | check |
| 4 | Multi-channel reply routing, remembered across restarts | `src/channels/multi.ts` | engine | check |
| 5 | CLI over a permissioned unix socket | `cli/`, `src/cli.ts` | `aurilis` CLI, control socket | check (likely has) |
| 6 | Code-checked approvals: parked call, code, batches, expiry, hash-pinned input | `src/agent/actions.ts`, `approval.ts` | engine, store | check |
| 7 | Untrusted-content wrapping and invisible-char display | `src/sanitize.ts` | engine | check |
| 8 | Owner-only tools | `ownerOnly` in `src/tools/types.ts` | extensions | check |
| 9 | Private-data rule (gate when private data entered) | `src/agent/agent.ts` | engine | check |
| 10 | Legal pre-filter (warn or block, never approve) | `src/agent/legal.ts` | engine | check |
| 11 | Fact check before replies | `src/agent/factcheck.ts` | engine | check |
| 12 | Encrypted secret store, one-time pages | `src/secrets.ts` | store, aurilis-web | check |
| 13 | Activity and audit log | `src/activity.ts` | store | check |
| 14 | Scheduler with non-overlapping ticks and claim-before-run | `src/proactive/scheduler.ts` | scheduler | check (likely partial) |
| 15 | Reminders | `src/tools/index.ts` | scheduler, extensions | check |
| 16 | Standing agent tasks with memory, active hours, mail triggers | `src/proactive/tasks.ts` | scheduler, engine | check |
| 17 | Watches checked in code (no model) | `src/proactive/tasks.ts` | scheduler | check |
| 18 | Mail read, triage (no tools), drafts, gated send, archive | `src/integrations/mail.ts`, `src/proactive/triage.ts` | extensions | check |
| 19 | Calendar with gated changes, invites, bookings | `src/integrations/calendar.ts`, `src/proactive/` | extensions | check |
| 20 | Morning brief and weekly review | `src/proactive/scheduler.ts` | scheduler | check |
| 21 | Alerts pipeline: severities, dedup, repeat until ack, pager | `src/alerts/` | engine, store | check |
| 22 | Health, fleet and API-outage handling | `src/fleet.ts`, `src/apihealth.ts` | scheduler | check |
| 23 | Docs vault (markdown in git) | `src/vault.ts`, `src/tools/docs.ts` | store, extensions | check |
| 24 | Private pages, reports and files on the tailnet | `src/pages.ts`, `src/reports.ts` | aurilis-web | check |
| 25 | Public sharing and static sites (gated) | `src/share.ts`, `src/sites.ts` | aurilis-web | check, and see section 4 |
| 26 | Travel and hotel search; gated booking | `src/tools/travel.ts`, `hotels.ts` | extensions | check |
| 27 | Read-only money: portfolio, chain, Coinbase; unsigned Safe proposals | `src/tools/safe.ts`, `src/integrations/` | extensions | check |
| 28 | Cost tracking, spend alerts, model modes that lapse | `src/usage.ts`, `src/agent/mode.ts` | engine, store | check |
| 29 | Encrypted nightly backup | `src/backup.ts` | store | check |
| 30 | Self-edit pipeline (builder and shipper that don't trust each other) | `src/selfedit.ts`, `deploy/selfedit/` | none yet, probably | check |

Left out of the table on purpose: the trading bot, torrents, the portal for second users, the
chat app, voice notes. They come last, if at all (section 5, step 20).

## 4. Copy, adapt, or deliberately not

| Mormo behaviour | Decision | Why |
|---|---|---|
| **Approvals:** code makes the code; the model never sees it and has no approving tool; only an authenticated owner message approves; the stored, hash-checked input is what runs; changeable details are pinned at ask time. | **Copy exactly.** | It's the property everything else rests on. A model or an email must never be able to approve. |
| Approval UX: batches, `except`/`only`, 30-minute expiry, one-line lapse notice, no duplicate asks. | Copy. | It took several rounds of fixes in Mormo ([approvals-audit.md](approvals-audit.md)). Start from the finished version. |
| The calendar exception (an owner-asked event added without a code). | Adapt later. | Add only after the approval core is tested, and list it in Aurilis's approvals doc. |
| **Secrets:** encrypted at rest, key outside the DB, values only through one-time local pages, model sees labels and last 4, credential files must be 0600. | **Copy.** | Nothing secret ever enters a model call or a log. |
| **Untrusted wrapping** of mail, web, calendar and extension output, plus quarantined no-tool calls for triage. | **Copy.** | This is the prompt-injection boundary. Extension output counts as untrusted. |
| Owner-only tools and the private-data rule. | Copy. | Stops a task, event or email from driving self-edits, publishing or secret links. |
| **Legal check:** separate call, no tools, fixed output, can warn or block, never approves. | **Copy the shape, not the jurisdiction.** | Mormo hardcodes US law and New York, and its fix is parked. In Aurilis, jurisdiction is a config value the check names in its verdict. Log verdicts where the owner can see them. |
| Fact check before replies. | Copy. | Cheap with the code screen in front of it, and it stops recommendations made from memory. |
| Money: no owner keys; unsigned proposals only. | Copy. | Mormo's one exception, the bot's own hot wallet, is not part of parity. |
| **No-creative-work rule.** | **Not a Mormo behaviour.** | Mormo has no such rule; it builds games, toys and sites on request (`site_publish`). If Aurilis's rules forbid creative work, keep that rule and skip gap row 25's site-building half. Don't import Mormo's prompt text about interactive sites. |
| Hostnames, domains, people's names, wallet addresses. | Don't copy. | Private, and Mormo already had to scrub them (`test/no-real-names.test.ts`). |
| Third-party sinks (Pushover text, GCS public shares, Cloudflare). | Don't copy by default. | Each one is a place private text could leave. Add one only on the owner's request, gated, with generic text. |
| Huge files, duplicated helpers, links without expiry, a Signal call without a timeout. | Don't copy. | Known weak spots ([mormo-audit.md](mormo-audit.md) section 9). Signed links get an expiry, every outbound call gets a timeout, and one helper per job. |

## 5. Build order

Each step is small enough for one session. **Every step's done criteria include:** `go test
./...` passes (or Aurilis's documented test command), with new tests for the step; the linters
pass; docs/backlog.md is updated; and no secret value or private text appears in logs or test
fixtures. Steps that add a tool also list the tool in Aurilis's approvals doc (create one in
step 1 if there isn't one).

**Safety floor first.** Steps 1 to 6 must be done before any step that sends, publishes, books or
moves money.

1. **Approval core.** A store table for pending actions (tool, input, input hash, code, expiry,
   batch). The engine parks any tool declared as needing approval. The reply matcher runs in
   code on authenticated owner input only. The model gets a status, never the code.
   *Done:* tests show a model-written "yes CODE" doesn't approve; a changed input fails the
   hash; an expired code is refused and the owner is told; a near-miss code is refused.
2. **Untrusted wrapping.** One function wraps every external text (extension output, mail, web)
   in `<untrusted>` tags, neutralising closing tags and showing invisible and bidi characters.
   The system prompt states the rule. *Done:* a test feeds text with a fake closing tag and
   zero-width characters and checks the wrapped result; every extension result path goes
   through it.
3. **Owner-only flag and the private-data rule.** Tools can declare `owner_only` and
   `gate_when_private`. The engine tracks whether private data entered the conversation.
   *Done:* tests show an owner-only tool refused on a scheduled or event turn, and a
   gate-when-private tool that runs without asking before a mail read and asks after one.
4. **Activity log.** Every gated outcome (approved, denied, expired, failed) with a scrubbed
   summary, shown in the CLI and the dash. *Done:* a test shows the log holds no codes or secret
   values.
5. **Secret store.** Encrypted at rest, with the key from a 0600 file or a credential, never in
   the DB. Values come in and go out only through one-time local web pages. The model sees
   labels and last 4. Reveal and delete are gated. *Done:* a test shows a reveal's tool result
   holds no value; a looser-than-0600 key file is refused.
6. **Legal check.** A no-tool call with a fixed JSON verdict (allow, warn or block) that runs
   before in-scope tools act or ask. Jurisdiction comes from config and is named in the verdict.
   Verdicts are logged and visible. Fail-open is allowed only for non-money, non-public actions.
   *Done:* tests for warn (approval shows the note), block (tool refused, owner told), and a
   timeout on a money action (it asks rather than runs).
7. **Scheduler discipline.** Non-overlapping ticks. Each job claims its row in SQL before
   running, so it fires at most once. API-outage handling: model work waits, and on recovery it
   catches up once if under 12 h late. *Done:* tests for double-claim and catch-up.
8. **Reminders** (one-off and repeating, time-zone correct). *Done:* DST-crossing repeat test.
9. **Standing tasks and watches.** Tasks run isolated, with memory scoped to their own id (not
   Mormo's open `task_memory`), active hours, a `NOTHING` reply for silence, and a notice after
   3 failures. Watches are checked in code. *Done:* tests that one task can't write another's
   memory, and that a task can't call owner-only tools.
10. **Alerts pipeline.** Severities (info, notify, urgent, critical), dedup keys, rate limits,
    repeat until ack, quiet hours, an `ack` from the owner only. *Done:* tests for dedup, repeat
    and ack.
11. **Health and cost.** Self-health, external checks, per-call usage records, and a daily spend
    alert. Model modes lapse back to the default. *Done:* spend-threshold test; mode-lapse test.
12. **Mail, read side.** Read, search, and triage as a quarantined call with a fixed output.
    Follow-ups. *Done:* a hostile email can at worst mislabel itself (test it).
13. **Mail, act side.** Drafts, a gated send, archive gated for important mail. *Done:* send asks
    every time; tests pin the recipient list at ask time.
14. **Calendar.** List, plus gated create, update and delete, with attendees pinned at ask time.
    Invites from mail. *Done:* tests as in step 13.
15. **Brief and weekly review.** Scheduled isolated turns, written to the docs store. *Done:* runs
    once per day and week even across restarts.
16. **Docs store.** Markdown in git with targeted edits (not full rewrites) and history. *Done:*
    an owner edit between two model edits survives.
17. **Private pages and reports** on aurilis-web. Bound to localhost or the tailnet only. Signed
    links **with an expiry**. Peer check on every private route. *Done:* tests that an expired
    link and a non-tailnet peer are refused.
18. **Channels.** Owner-allowlisted adapters (Signal, then iMessage) as extensions, with
    multi-channel routing remembered across restarts. Every outbound call has a timeout and a
    status check. *Done:* a stranger's message is dropped (test); a hung adapter doesn't block
    the reply on another channel.
19. **Self-edit pipeline**, only if Aurilis's RFCs want one. The builder runs as a separate
    sandboxed user with no state or secrets, and protected paths are refused. The owner approves
    the diff's sha256. A shipper re-derives the diff and re-runs the checks before deploying,
    with rollback. Ship one at a time and rebase when conflict-free: Mormo's concurrency bugs
    are listed in [concurrency-audit.md](concurrency-audit.md). *Done:* a test shows a changed
    diff after approval is refused.
20. **The rest, by owner priority.** Travel and hotels, read-only money and unsigned Safe
    proposals, public sharing and sites (unless the creative-work rule says no), voice notes,
    the second-user portal. Ask the owner which ones they want before starting any.

## 6. When parity is reached

Every gap-table row is **has** or **n/a** (with a reason). Aurilis's approvals doc lists every
gated tool, and a test ties that list to the tool declarations (Mormo's
`test/approvals-doc.test.ts` is the model). The security properties in section 4's "copy" rows
each have at least one test.
