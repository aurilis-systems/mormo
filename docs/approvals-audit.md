# Approvals audit (after #57, #58 and #61)

Docs only: nothing here changes behaviour. It maps every approval path as the code stands at
c01a474 (batched codes from #57, `app_passkey_link` and the wait-for-the-outcome prompt sentence
from #58, docs/web-refactor-plan.md from #61), traces each failure the owner reported to its
cause, checks the system prompt against the code, and ends with a prioritised fix list.
test/approvals-audit.test.ts pins the behaviour this audit describes, so a fix that changes it
has to update the test and this page together.

Line numbers are as of c01a474. src/agent/agent.ts, src/agent/actions.ts and
src/agent/approval.ts haven't changed since #57; src/main.ts has moved about 50 lines.

## 1. Map of the approval paths

### Creation

There are three places an approval is made:

- **Model tool calls.** `Agent.runTool` (src/agent/agent.ts:449). A tool with `confirm` asks
  when `autoApproveWhenNoPrivateData` doesn't let it off, or when its `needsApproval` says so
  (which may also pin details into the input: code_ship pins the diff hash, file_publish the
  files). The legal check can force an ask (below). The stored input is what runs.
  `app_passkey_link` (#58, src/tools/app.ts) always asks and is owner-direct only, so it is
  only ever in the batch of a turn the owner's own message started.
- **The self-edit watcher.** src/main.ts:785-800. When a build finishes `ready`, Mormo's own
  code calls `actions.create("code_ship", …)` (main.ts:795) and sends its own `🔐 Needs your OK`
  text, one message per build. Not part of any turn's batch, and made whether or not the owner
  is around to read it.
- **The trading bot's address change.** src/main.ts:355-358, `requestWithdrawChange`: same
  pattern, its own code and message.

### Batching (#57)

- `Agent.loop` (agent.ts:298-303) gives each turn one `TurnBatch`; every approval queued in that
  turn joins it via `actions.add(…, { batch: code })` (actions.ts:197) and one message is
  appended at the end of the turn by `approvalMessage` (agent.ts:42).
- The batch is per turn, not per conversation. Each owner message, each event turn (mail alert,
  standing task, weekly review), each approval follow-up turn (`approveAndContinue`), each
  finished build and each bot address change makes its own code. Several codes open at once is
  normal, not an edge case.
- A batch expires as one, at its first item's time (actions.ts:210). A batch whose items all
  lapsed mid-turn restarts under a new code (agent.ts:532).

### Message rendering and length

- `approvalText` (src/agent/approval.ts:119) is the tool's `confirm` text with every input field
  over 300 chars that is quoted in it cut to 300 (`clipFields`), plus a short action hash.
  site_publish, share_publish, mail_send and a few others use short `contentSummary` forms.
- Not clipped at all: `code_change_request`, `code_ship`, `code_revert` (`NOT_CLIPPED`,
  approval.ts:87). A code_change_request brief may be 2,500 chars (src/tools/selfedit.ts:35) and
  is pasted whole, by design ("nothing reaches the builder that the owner didn't see").
- Long text that the `confirm` function transforms before quoting (escaped, joined, re-wrapped)
  doesn't match its input field, so `clipFields` can't find it and it goes out whole.
- There is no cap on the item or on the message. A batch prints every item's full summary and
  legal note (agent.ts:47-52), so N items is N times the length.

### Code matching

- Codes: 4 chars from a 21-char alphabet, always at least one letter and one digit
  (`newCode`, actions.ts:43), so no ordinary word is a code.
- `parseReply` (actions.ts:91) runs on every owner text without attachments, in `handle`
  (main.ts:550), before the model sees it. An open code anywhere in the message, any case,
  approves with a yes-word or on its own; a no-word anywhere declines; `except`/`only` pick
  items. Two open codes in one message → "several".
- Before #57 the match was one regex over the whole message: a yes/no word, optionally a code,
  and nothing else. "yes KPA3" alone matched; "yes KPA3 and the other one", or a code that was
  no longer open, didn't, and fell through to the model without a word from Mormo's code.
- Approvals answered here never reach the model's conversation: not the owner's text, not the
  code, not Mormo's reply. The model only gets the outcome event from `runBatch`
  (agent.ts:602-621), which names the batch number, never the code.

### Typos

- A token one edit from an open code (`oneOff`, actions.ts:72) counts as a mismatch when it has a
  digit or comes with a yes/no; a yes/no plus any 4 code-alphabet letters that aren't an open
  code is also a mismatch (`BARE` with a code group, actions.ts:67). Mismatch replies
  "That code doesn't match an open approval." plus `ownerList` (main.ts:552). It never guesses.
- It only compares against open codes. A code that was already answered, or expired, is
  treated exactly like a typo: "doesn't match", with no word on what happened to it.

### Bare yes/no without a code

- `BARE` (actions.ts:67) matches only a short whole message: yes, y, approve, confirm, ok, no,
  n, decline, cancel, deny. "yes please", "do it", "go ahead", "sure", "ship it" don't match it.
- Even when it matches, it acts only if the last message Mormo sent (any message: a reply, an
  alert, an expiry line) was under 15 minutes ago, carried exactly one code, and that code's
  batch has exactly one item (main.ts:555-561). `lastOutbound` (main.ts:520) is overwritten by
  every `send`.
- Otherwise the text falls through to the model as conversation (main.ts:576). The model has
  no tool that approves, and its prompt only says "tell them to reply with the code". Nothing
  in code answers the owner.

### Expiry and expiry notices

- TTL 30 minutes for every tool (`TTL_MS`, actions.ts:19), including the watcher's code_ship
  approvals and code_change_request; the messages say so in fixed text (agent.ts:45, 51;
  main.ts:796). `expire` (actions.ts:246) marks rows and logs `expired` to the activity log. A
  60-second timer (main.ts:814-823) calls `Agent.expired` (agent.ts:658), which sends one
  lower-case line per batch ("expired: …, re-ask if you still want it") and records an event.
- The line doesn't give a code to revive it; the owner has to ask the model again, which makes a
  fresh approval.

### Dedupe

- `actions.duplicate` (actions.ts:233) finds an open action with the same `askHash` (tool and
  arguments, canonical JSON) or the same stored input. `runTool` checks it before asking and
  again after pinning (agent.ts:476-487, 524-526); the model gets `already_awaiting_owner_approval`.
- The ship watcher checks it too, so a `code_ship` the model asked for isn't asked twice
  (main.ts:792). The reverse (watcher first, then the model) is caught by the pinned check.

### Events back to the model

- Approved: `approveAndContinue` runs the batch and gives the model an `"approval"` event turn
  with each item's outcome (agent.ts:573). The owner sees the model's reply; Mormo's own
  `Done (CODE).` line (agent.ts:638) is used only if the model says nothing.
- Declined: one event (agent.ts:650). Expired: one event per batch (agent.ts:661), recorded,
  not a turn, so the model doesn't act on it until the owner next writes.
- Self-edit build finished and ship outcome: events (main.ts:799, 805).
- Mismatch, "several", "already handled", a bad pick: no event. The model never learns of them.

### approvals_pending and activity_log

- `approvals_pending` (src/tools/activity.ts:53) lists open items with batch number, item, tool,
  summary, times; never codes.
- `activity_log` rows are written by `logApproval` when an item completes, fails, is declined or
  expires. For `code_ship`, "completed" means the approval ran and the diff was handed to the
  shipper (`status: "shipping"`), not that it shipped. The shipper's real outcome (shipped,
  rolled back, failed, refused) is written to the activity log only by the one-off backfill
  (src/activity.ts), never at runtime.
- `code_changes` without an id (`SelfEdit.jobs`, src/selfedit.ts) returns `status` (the
  build's: `ready`, `failed`) and `ship` as separate fields, for the 15 most recent jobs only.
  `stageOf` (src/changes.ts:103), which folds them into one owner-words stage, isn't used by the
  tool.

### The legal check

- `runTool` calls it after `needsApproval` and before asking (agent.ts:498-512). block → error
  to the model and a line to the owner; warn → a note on the approval, and a tool that wouldn't
  have asked now asks; unchecked → silent except money and public actions (now including
  `magnet_publish`). It never approves. Matches docs/approvals.md section 6. No problems found
  here beyond the note adding length.

### The ship gate for builds whose evals failed

- deploy/selfedit/builder.sh:88-93: the behaviour suite runs only when src/agent or src/tools
  changed, and a failing suite sets the build's status to `failed`, same as a failing typecheck.
- `code_ship.needsApproval` refuses anything not `ready` (src/tools/selfedit.ts:66), the
  watcher only makes ship approvals for `ready` builds (main.ts:793), and the shipper refuses a
  result that isn't `ready` (deploy/selfedit/shipper.sh:47). The shipper's own re-run is
  typecheck, tests and build only, no evals.
- The shipper also refuses a build whose base isn't the current main ("main changed since this
  was built; ask Mormo to rebuild it", shipper.sh:55). So of several builds made on the same
  main, only the first one shipped can ship; the rest need a rebuild whatever their approval
  says. #59 was refused this way, and this page is its rebuild.
- The suite makes real model calls and its own runner says results vary run to run
  (src/eval/run.ts:6). One flaky scenario fails the whole build, and the only way out is a new
  build (another Claude Code run, $1-8 and an approval of its brief).

## 2. Each reported failure, traced

### 2.1 Several approvals queued separately; owner answers one, the rest expire

Ship #46, #51, #52, a calendar delete, notes; and on 2026-11-28, batch 306 expired while the
owner answered batch 307.

- Cause: batching is per turn (section 1, Batching). Each owner message, event turn and
  follow-up turn opens its own batch, so two turns a few minutes apart show two codes. The
  owner reads the newest message, answers its code, and the older batch runs out its 30 minutes
  untouched. Each finished build makes its own ship code in the watcher (main.ts:793-796) too.
  Each message reads as complete on its own.
- Cause: answering one code says nothing about the others. The reply is the model's follow-up
  (or `Done (CODE).`), with no "still waiting" list.
- Cause: the expiry line is easy to miss (one lower-case line, no code to revive) and arrives
  30 minutes later, often after the owner has moved on. Expiries from before the `expiry_told`
  column existed were never announced (db.ts:160-162).

### 2.2 "xjyx" then "ok xyjx"; the model said both failed, but xjyx had worked

- Every code has a digit (actions.ts:43), so the code shown can't have been "XJYX" exactly; the
  owner's memory of it is approximate, and the transcript would settle it. What the code does
  either way:
  - The first reply matched the open code and ran in code. The model got only the outcome
    event, which names a batch number and never the code.
  - "ok xyjx" was then parsed against the codes still open. The answered code was no longer
    one, so "ok" plus four code-alphabet letters is a mismatch (actions.ts:119); Mormo replied
    "That code doesn't match an open approval" and listed what was open (perhaps nothing). It
    didn't say the code had just been approved.
  - Neither reply nor the owner's two messages were in the model's history. Asked about them,
    it had no code-to-batch mapping and no record of the mismatch, so it guessed.
- Root cause: code-handled replies are invisible to the model, the model and the owner have no
  shared name for an approval (the owner sees codes, the model sees batch numbers), and a
  mismatch against a just-answered code reads like a failure.

### 2.3 "yes kpa3" approved one of three separate approvals; the model couldn't tell which

- Cause: the same missing shared name. The outcome event says "batch 14: 1. calendar_delete:
  …", but the owner asks about KPA3, which the model never sees, and the two other batches look
  the same in `approvals_pending`. The approval message itself never shows the batch number.
- Cause: Mormo's own reply for a single item is `Done (KPA3).`, which doesn't say what was done
  (agent.ts:638); usually the model's follow-up replaces it, and that may not be specific either.

### 2.4 "yes", "ok", "do it" with no code: nothing happens, the approval expires

- Cause: the bare rule (main.ts:555-561) acts only for a single-item batch whose code was in the
  very last message Mormo sent, within 15 minutes. Any other message in between (a model reply,
  an alert, an expiry line, another approval) or a batch of two or more items disables it.
- Cause: "do it", "yes please", "go ahead", "sure", "ship it" don't match `BARE` at all.
- Cause: everything else goes to the model as conversation. Nothing in code tells the owner a
  code is needed; the prompt asks the model to, but it doesn't know the message was an
  unmatched approval attempt, and it often just replies to the content ("Great, doing it now").

### 2.5 Approval messages dump long payloads into Signal

- Cause: code_change_request, code_ship and code_revert are never clipped (approval.ts:87), and a
  brief can be 2,500 chars.
- Cause: clipping only finds input fields quoted verbatim in the summary, and caps each at 300
  chars, not the whole item; there's no cap on the message, and a batch repeats every item in
  full.
- There is no private page for the full payload (the self-edit diff page is the only one), so
  showing it all in Signal is currently the only way to show it at all.

### 2.6 The model misreports status (#50 "unshipped" when it had shipped)

- Cause: `activity_log` records code_ship "completed" when the diff is handed to the shipper,
  and never records the real ship outcome at runtime. An earlier expired ship approval for the
  same build also shows as `code_ship expired`, which reads as "not shipped".
- Cause: `code_changes` returns build `status: "ready"` with the ship outcome in a separate
  `ship` field; "ready" reads as "not shipped yet". `stageOf` already gives the right word
  ("shipped") but isn't used.
- Cause: the ship outcome otherwise reaches the model only as one event (main.ts:805), which
  falls out of context in long conversations.

### 2.7 A failed eval blocks shipping even when it's unrelated

#56 → #58.

- Cause: builder.sh:93 makes any eval failure a failed build, and three gates refuse non-ready
  builds (section 1, ship gate). The suite is nondeterministic. There is no "ship anyway" and no
  rerun; the only route is a rebuild.
- Constraint: builder.sh and shipper.sh are in deploy/, which self-edits can't change. The
  status values they write and check are the gate, so this fix needs the owner (or a manual
  change) for the deploy side; the Mormo side can be a self-edit.

### 2.8 Ship approvals made while the owner is away expire unseen

#58, #59 and #60 finished at 04:07-04:20 on 2026-11-28; all three ship approvals expired.

- Cause: the watcher makes a ship approval the moment a build is `ready` (main.ts:795), with the
  same 30-minute TTL as a mail send (actions.ts:19). A build that finishes overnight has expired
  before the owner wakes. Nothing waits for the owner to be around.
- Cause: three builds, three separate codes and messages (2.1), then three expiry lines.
- Cause: the expiry line says "re-ask"; the watcher won't make another ship approval for that
  build (it has told the owner once, `markTold`), so the owner has to ask the model to ship it,
  which makes a new approval through `code_ship`.
- Even answered in time, only one of the three could have shipped: they were all built on the
  same main, and the shipper refuses a build whose base isn't current main (section 1, ship
  gate). #59 shipped late was refused with "main changed since this was built". A longer TTL
  alone doesn't fix overnight builds; the owner also needs to see which builds still apply.

### 2.9 Before #57, "yes <code>" matched nothing and three actions expired

A calendar delete (a flight), a calendar update (a car rental) and a note expired; the model
told the owner one had gone through.

- Cause: before #57 each action had its own code, and the reply had to be the whole message:
  yes/no plus at most one code (pre-#57 `parseReply`, quoted in section 1, Code matching). With
  three codes open, a reply that named one code with more words, or that named a code that had
  already closed, matched nothing.
- Cause: an unmatched reply went to the model as conversation, with no line from Mormo's code
  saying nothing was approved. The model can't approve and hadn't been told of any outcome, so
  its claim that one went through had nothing behind it. The prompt (rule 2, prompt.ts:75)
  already says "Never claim an action happened when it is only awaiting approval"; the model
  broke it because nothing told it this was an approval attempt.
- Since #57: a code anywhere in the message matches (any case, with extra words), one code
  covers a turn's batch, and a near-miss or closed code gets "doesn't match" plus the open list
  in code. What remains is 2.4: a reply with no code still reaches the model silently, and the
  model can still claim an outcome it hasn't seen.

## 3. The prompt's Approvals section against the code

src/agent/prompt.ts:26, plus rule 2 at line 75.

- Correct: codes are made by code, one batch per turn, `except`/`only`, no self-approval,
  dedupe, outcome and expiry events, check `approvals_pending`/`activity_log` before stating
  status, public pages skip approval without private data.
- Correct (#58): a step the owner made depend on a waiting action waits for the outcome event and
  runs in that follow-up turn only if the action completed. The code backs it: approving starts
  an `"approval"` turn with each item's outcome (agent.ts:573), and an expiry is only a recorded
  event, so a dependent step is dropped with its action. Two gaps: owner-direct tools
  (`code_change_request`, `site_publish`, `app_passkey_link`, …) refuse in the follow-up turn
  (agent.ts:470), so a dependent step that is one of them can't run there; the model should
  then ask the owner to say so. And when the action expires, nothing reminds the model that a
  step was waiting on it.
- Too narrow: "for actions that reach other people". Calendar changes, secrets, money, code,
  monitoring and app passkeys also ask (docs/approvals.md section 3). Rule 2 at line 75 repeats
  the narrow version.
- Too narrow: "Everything you queue in one turn is one batch" is right, but it doesn't say that
  other turns' batches stay open beside it (2.1), so the model doesn't mention them.
- Missing: a reply that answers an approval is handled in code and never reaches the model.
  If a "yes"/"ok"/"do it" reaches the model, it was not matched and nothing was approved; the
  model should say so and point to what's open (call `approvals_pending`). Today it isn't told
  (2.4, 2.9).
- Missing: the model can't know whether a given code worked; it should look the batch up in
  `activity_log`/`approvals_pending` and say what it can see, not guess.
- Missing: `code_ship` "completed" in `activity_log` means "handed to the shipper"; whether it
  shipped is in `code_changes` (`ship`). Without this the #50 misreport recurs.
- Missing: the bare-yes rule exists (single item, last message); the model shouldn't tell the
  owner "just say yes" when a batch has several items.
- The tool-result note (agent.ts:541) says Mormo appends the request "to your reply"; true for
  owner and event turns (scheduler and main both send `asMessage`).

docs/approvals.md section 1 is accurate except that "A bare yes or no works only right after a
request for a single action" should say "only when Mormo's last message was that request".

## 4. Fixes the owner asked to weigh (2026-11-28)

### 4.1 Merge new approvals into the open batch instead of opening a new one

- Helps: 2.1 and 2.8 directly; one code to answer instead of several.
- Problem, as asked: adding items to a code the owner has already seen breaks "you approve what
  you read". A "yes KPA3" typed against a two-item message would also approve a third item
  added a minute later, which the owner never saw. The reply arrives in code, so there is no
  way to tell which version of the list the owner meant.
- Safe form: re-issue, never extend. When a turn makes a new approval while another batch is
  still wholly open (nothing in it answered yet), send one message listing all of it under a
  new code and retire the old code; a reply with the old code gets "replaced by NEWC" and the
  current list, and approves nothing. `except`/`only` already work on a long list.
- Expiry: the re-issued batch gets a fresh TTL (the owner has just been shown every item).
  Batches expire as one at their first item's time (actions.ts:210), so don't re-issue
  long-lived approvals (4.2) into a short batch; keep them in their own.
- Cost: medium. `Actions.add` and the turn's `TurnBatch` (agent.ts) learn "retired"; `handle`
  answers a retired code. Verdict: worth it after 4.4, in the re-issue form only.

### 4.2 A longer expiry, or none, for code_ship and code_change_request

- Helps: 2.8, and a self-edit brief asked for late in the day.
- Safe because what runs is pinned: code_ship to the diff hash (the shipper checks it again,
  shipper.sh:69) and code_change_request to the exact brief shown. A ship approval for a build
  whose base is no longer main is refused by the shipper anyway, so it can't ship anything
  stale.
- Against no expiry: a ship approval that can never succeed (main moved) would sit in every
  open list for ever, and every open code is one more for typos to land near (`oneOff`).
- Proposal: per-tool TTL in `Actions.add` (code_change_request 24 hours, code_ship 24 hours or
  until main moves past the build's base, whichever is first; everything else stays 30
  minutes: mail and calendar actions go stale). The "Expires in 30 minutes" texts
  (agent.ts:45, 51; main.ts:796) print the real time. Cost: small.

### 4.3 A "ready to ship" list in the app's work section, instead of time-limited ship approvals

- Helps: 2.8 at the root, and 2.6. The owner's app (src/app.ts, #58) already has a work section
  (main.ts:441) that today links only to the self-edit index and the activity page; #61's plan
  (docs/web-refactor-plan.md, Build 4: work) moves those pages under `/app/work`.
- Shape: list each build whose stage (`stageOf`, changes.ts:103) is ready and not shipped,
  with title, when it finished, its review page link, and whether it still applies to current
  main or needs a rebuild. Read-only. The watcher stops making a ship approval when a build
  finishes; its notice says "ready to ship; tell me to ship #N" and points at the list.
  Shipping stays a `code_ship` approval with a code over Signal, made when the owner asks, so
  the owner is there to answer it within 30 minutes.
- Not a ship button. A button in the app would be a new approval path checked by the session
  cookie, not by a code; that is a different security model (passkey per action, CSRF, its own
  audit trail) and needs its own design. Keep approvals code-checked.
- Cost: small to medium (main.ts work section, changes.ts helper, main.ts watcher text). Fits
  Build 4 of the web plan. Verdict: do it; it makes 4.2 matter only for code_change_request.

### 4.4 "Still open: N" on every Mormo reply while approvals are open

- Helps: 2.1 and 2.8 cheaply; the owner sees forgotten batches every time Mormo writes.
- Shape: appended by `send` in main.ts, not by the model, so the model never sees codes:
  "Still open: KPA3 (2 items, until 14:30), MX7T (ship #60, until 04:37). /pending". Skip it on
  the message that is itself the approval request, and on expiry lines (they already say what
  happened).
- Must not change what a bare "yes" means: `lastOutbound` collects codes written as
  "(code KPA3)" (main.ts:523), so the line must not use that form, or a bare yes would aim at
  it. Codes are fine to show there; the owner's channel is where codes belong.
- Noise: with 4.2's longer TTLs one open ship would ride on every reply for a day; another
  reason to do 4.3 rather than long ship approvals.
- Cost: small. Verdict: do it first, with fix 4 below.

## 5. Fix list, in priority order

Sizes: S under ~50 lines with tests, M a few files, L touches deploy/ or the pipeline.

**1. Bare yes while approvals are open gets an immediate reply asking for the code. (S)**
- Problem: 2.4, 2.9. Approvals expire after the owner said yes.
- Cause: unmatched yes/no goes to the model, which doesn't know it was an approval attempt.
- Fix: in `handle` (main.ts), when `parseReply` returns a code-less approve/decline that the
  bare rule doesn't apply to, and anything is open, reply in code at once: "Which one? Reply
  with the code:" plus `ownerList` (codes, batch numbers, items, expiry). Widen the yes-words
  for this check only ("do it", "go ahead", "yes please", "sure", "ship it", "yes to all"):
  they still never approve without a code. Record an event so the model knows. No codes go to
  the model; nothing is approved without one.

**2. "Still open" line and a list after answering one approval. (S)**
- Problem: 2.1, 2.8.
- Fix: 4.4. Also make the expiry line start with "⌛ Expired" and name the batch.

**3. Show the batch number to the owner, and tell the model what happened in code. (S)**
- Problem: 2.2, 2.3. The owner and model can't talk about the same approval.
- Cause: the owner sees only codes, the model only batch numbers; code-handled replies leave no
  trace for the model.
- Fix: put the batch number in every approval message and code reply ("🔐 #14 needs your OK
  (code KPA3)", "Done #14: calendar_delete Team sync"). Record an event (no code) for mismatch,
  several, already-handled and bad-pick replies. The batch number isn't a secret and can't
  approve anything.

**4. A code that was already answered or expired says so. (S)**
- Problem: 2.2. "ok xyjx" after xjyx worked looked like a failure.
- Cause: matching considers only open codes.
- Fix: before calling something a mismatch, check codes resolved or expired in the last few
  hours (exact or one edit away): "KPA3 (#14) was already approved at 14:02: done." Never acts
  on it; informational only.

**5. Ready-to-ship list instead of unattended ship approvals. (S-M)**
- Problem: 2.8, 2.6.
- Fix: 4.3. Plus a longer TTL for code_change_request (4.2); code_ship keeps 30 minutes once
  it's only made when the owner asks.

**6. Cap approval messages and link the full payload. (M)**
- Problem: 2.5.
- Cause: no length cap; self-edit briefs unclipped by design.
- Fix: each item at most ~400 chars and ~6 lines in Signal; the full stored action (pretty
  JSON and the tool's full summary, including a whole brief) on a private tailnet page via
  `ctx.pages.publish`, like the diff page, linked from the item with its action hash. The page
  shows exactly the stored input the hash covers, so approving still means approving what was
  shown; it's tailnet-only and nothing leaves the server. Untrusted text on the page stays
  escaped. Keep code_change_request's "owner saw all of it" promise by pointing at the page,
  and keep its title and first ~300 chars in the message.

**7. Unrelated eval failures don't force a rebuild. (L: deploy/ plus src)**
- Problem: 2.7.
- Cause: any eval failure is a failed build; three gates check `ready`.
- Fix, two parts:
  - Rerun once automatically: in builder.sh, when the suite fails, rerun only the failing
    scenarios once (`node dist/eval/run.js <names>`); pass if they pass. Catches flakes at a
    few cents. Needs the owner (deploy/).
  - Ship anyway, with the failure shown: builder writes a new status `ready_evals_failed`
    (typecheck and tests must pass; only evals failed). The ship approval's summary names the
    failing scenarios and their one-line reasons from eval.log (clipped, untrusted-wrapped for
    the model), with "⚠️ behaviour suite failed: …; shipping anyway is your call". `code_ship`
    and shipper.sh accept that status. Safety-critical-file warnings and the diff-hash binding
    stay as they are. The shipper side needs the owner (deploy/).

**8. Ship status the model can't misread. (S)**
- Problem: 2.6.
- Fix: `code_changes` returns `stage` from `stageOf` and drops the bare `status` from the list;
  the watcher writes the shipper's outcome to the activity log as its own `code_ship` row
  (shipped / rolled back / failed); prompt line: shipped only when `stage` is "shipped". The
  tool lives in src/tools/selfedit.ts, which self-edits can't change, so this needs the owner,
  or the list part can come from src/changes.ts through another tool.

**9. Prompt and docs match the code. (S)**
- Problem: section 3.
- Fix: widen "reach other people" to the doc's rule of thumb; add the missing points in
  section 3 (including that other turns' batches stay open, and what to do when a dependent
  step is owner-direct); correct the bare-yes sentence in docs/approvals.md.

**10. Fewer separate codes: re-issue the open batch. (M)**
- Problem: 2.1, the root of several codes at once.
- Fix: 4.1, re-issue form only. Do after 1-5; they fix most of the pain with less risk.

**11. Small clean-ups. (S)**
- `Actions.resolve` (actions.ts:317) is unused in src; remove it or use it.
- `lastOutbound` is overwritten by any send; key the bare rule to the last approval message and
  the time since, so an alert in between doesn't change what "yes" means (stay strict: one
  single-item batch, recent, no other approval sent since).
