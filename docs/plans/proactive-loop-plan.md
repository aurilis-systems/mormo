# Proactive loop: scoping plan

> **Status, 2026-12-31: build 1 of the plan is done,** the agenda and its tools (`src/proactive/agenda.ts`).
> Left: checking conditions in code, asking at sensible times without repeating itself, and re-offering
> approvals that expired.

A plan only; no code changes yet. Today Mormo answers when it is spoken to, and its background
jobs each watch one thing. Nothing holds Mormo's own open commitments and asks the owner about
them when they become actionable. Things get lost between turns: approvals expire overnight and
nobody re-asks, "once X ships, do Y" depends on a note surviving a reset, ship chains stall,
flights get found and never followed up, and owed replies pile up for weeks.

The owner wants a loop that runs on a regular interval, conceptually
`while (true) { what_does_mormo_need_to_do() }`, so Mormo raises asks on its own instead of
waiting to be prompted. This doc calls it "the agenda loop". It inventories what exists
(section 2), says where state gets lost (section 3), designs the store, the tick and the asks
(sections 4 to 6), places it next to what exists (section 7), sets the safety rules (section
8), estimates cost and gives the kill switch (section 9), and breaks the work into builds
(section 10).

Related: [approvals.md](../approvals.md) (how approvals work), [legal-check.md](../legal-check.md)
(the legal pre-filter), [architecture.md](../architecture.md) (the processes and loops).

## 1. Goals and non-goals

Goals:

- A durable store of what Mormo has promised to do, what each promise waits on, and when it is
  due, that survives session resets, restarts and deploys.
- A periodic tick that costs nothing when there is nothing to do: checks in code first, the
  model only when something is actionable.
- Owner-facing asks, batched, with an approval attached where one is needed, respecting quiet
  hours and rate limits, and never repeating the same ask.
- One place that answers "what is Mormo waiting on?", so briefs, standing tasks and followups
  stop overlapping.

Non-goals:

- Acting on its own. The loop proposes; the owner approves through the existing code-checked
  approvals (section 8).
- Replacing reminders, alerts, triage or the ship queue. They keep their jobs; the loop reads
  their state.
- A general planner. Items are concrete commitments with checkable conditions, not open-ended
  goals.

## 2. What exists today

Every background loop runs inside the Mormo process. The scheduler tick
([src/proactive/scheduler.ts](../../src/proactive/scheduler.ts)) runs every 15 seconds, the next one
only after the last finishes; the self-edit watcher and the approval-expiry check are their own
`setInterval`s in [src/main.ts](../../src/main.ts).

| What | Where | Triggered by | What it does |
| --- | --- | --- | --- |
| Events | `recordEvent` in [src/agent/agent.ts](../../src/agent/agent.ts) | Any background job that told the owner something | Appends a line to the live conversation so the model knows. Nothing more: an event is context, not a task. |
| Reminders | `reminders` table, `reminder_create` in [src/tools/index.ts](../../src/tools/index.ts) | Scheduler tick, due time | Texts the owner a fixed string at a time; repeats by rule. No condition, no follow-through. |
| Standing tasks | `tasks` table, [src/proactive/tasks.ts](../../src/proactive/tasks.ts) | Schedule (cron-like), or new mail from a watched sender | `agent` tasks run a stored prompt in an isolated turn and reply NOTHING if quiet; `watch` tasks are code-only checks (a transaction, a health factor, a balance). Active hours are enforced in code. |
| The watchdog task | Not in the repo: a row in the `tasks` table, created at runtime | Its schedule | An `agent` standing task the owner set up to look for stuck work. Every run is a model call, whether or not anything is stuck, and its findings live in its task memory. |
| Followups | `followups` table, [src/proactive/followups.ts](../../src/proactive/followups.ts) | Scheduler, every 2 hours | Rebuilds "owed" and "waiting" threads from mail headers. One nudge per important owed thread after 2 days, at most 3 a run; the rest appear only in the brief. |
| Pending notes | `notes` table, `note_save` | The model, when it decides to | The only memory every new conversation sees ("Saved notes" in the opening context). Pending work ("rebuild #157 once #163 ships") is kept here by convention. Nothing reads a note on a timer. |
| Approvals | `pending_actions` table, [src/agent/actions.ts](../../src/agent/actions.ts) | A gated tool call, or code (ship offers, requeues) | Stores the exact call and texts a 4-letter code. Codes expire after 30 minutes (`TTL_MS`). A 60-second interval in src/main.ts sends one "expired ..., re-ask if you still want it" line and records an event. Rows are pruned after 30 days. |
| Self-edit pipeline | [src/shipqueue.ts](../../src/shipqueue.ts), the watcher in src/main.ts | 30-second interval | Reports finished builds and ship outcomes. A ready build gets a code-made `code_ship` approval for its exact diff; while another build runs, a ship is under way or a ship approval is waiting, the offer is held and sent later, oldest first. |
| Briefs | `brief` and `weekly` in the scheduler, [src/briefs.ts](../../src/briefs.ts) | Daily at `brief.time`; weekly at `weekly.day`/`weekly.time` | A model turn gathers calendar, triage, alerts, followups, invites, reminders and usage, and texts a brief; the weekly review writes a "Slipping" section to the vault. |
| Triage and alerts | [src/proactive/triage.ts](../../src/proactive/triage.ts), [src/alerts/alerts.ts](../../src/alerts/alerts.ts) | Every 10 minutes; every tick | Mail importance, and severities with quiet hours (23:00 to 07:30 by default): notify is held until morning, urgent repeats until acked. |
| Flight help | [src/proactive/flightday.ts](../../src/proactive/flightday.ts), [src/proactive/bookings.ts](../../src/proactive/bookings.ts) | Scheduler tick | Check-in reminders and live status, only for flights that reached the calendar from a confirmation email. |
| Sessions | [src/agent/session.ts](../../src/agent/session.ts) | Each turn | A conversation rolls over after 12 idle hours or 240 messages. The new one starts with saved notes and up to 30,000 characters of the previous conversation only. |

## 3. Where state gets lost

Each of these is what the code does today.

- **Expired approvals.** A batch waits 30 minutes (since 2026-12-31, 12 hours for work on Mormo itself). If the owner is asleep or busy, it expires,
  they get one "expired, re-ask if you still want it" line, and the model gets an event. The
  event lives in the conversation; after the 12-hour rollover it is at best in the carried
  transcript, and a conversation later it is gone. Nothing remembers that the action was still
  wanted, and nothing re-asks when they are back.
- **Expired ship offers fall off the queue.** When the ship queue offers a build it calls
  `offered()`, which takes it off the held list. If that `code_ship` approval then expires, the
  build is still "ready" but nothing holds or offers it again; only the owner typing "ship #N"
  brings it back. Every later held build is then offered past it.
- **A ship chain needs one owner code per step, each in its own 30-minute window.** "After
  #163 ships, rebuild #157" is two builds and four codes: approve #163's build, approve its
  ship, approve #157's `code_change_request`, approve that ship. Each ask can only go out after
  the step before finished, minutes to hours later. Miss one window and the chain stops, and
  the rest of it was never written anywhere code reads.
- **Note-based pending work.** "Once X ships, do Y" is kept, if at all, as a saved note. A note
  is free text: nothing checks whether X shipped, nothing closes the note when Y is done, and
  the model sees it only when a new conversation opens. Saving one can itself need an approval
  (`note_save` asks when the conversation holds private data), so a promise made in a private
  thread may never be written down.
- **The prompt asks the model to wait for outcome events.** When a later step depends on a
  pending approval, the system prompt ([src/agent/prompt.ts](../../src/agent/prompt.ts)) tells the
  model to do it in the follow-up turn. If the approval expires instead, or the follow-up turn
  is a new conversation, the dependent step has nowhere to live.
- **Flights found, never followed up.** `flight_search` ([src/tools/travel.ts](../../src/tools/travel.ts))
  stores nothing. If the owner says "find me flights to Lisbon in March" and doesn't book, the
  results and the intent are gone at the next rollover. Flight help only starts once a
  confirmation email arrives.
- **Owed replies pile up.** Followups nudge an important owed thread once, after 2 days, and
  only if important. Everything else, and everything after that one nudge, shows only in the
  morning brief, where a three-week-old reply looks the same as yesterday's.
- **The watchdog task can't see what isn't written down.** It is a model run on a schedule
  that has to rediscover state from tools each time, costs a call whether or not anything is
  stuck, and has no store of promises to check against.

## 4. The agenda store

A new table in SQLite, next to the others (schema in a new `src/proactive/agenda.ts`, created
with `CREATE TABLE IF NOT EXISTS` like `TASK_SCHEMA`):

```sql
CREATE TABLE IF NOT EXISTS agenda (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,              -- the owner's words, short: "Rebuild #157 after #163 ships"
  next_step TEXT NOT NULL,          -- what Mormo will propose when it's ready
  waits_on TEXT NOT NULL DEFAULT '[]', -- JSON list of typed conditions, all must hold
  due_at INTEGER,                   -- ask by this time even if a condition can't be checked
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','ready','asked','done','dropped','stale')),
  source TEXT NOT NULL CHECK (source IN ('owner','code')),
  origin TEXT NOT NULL,             -- "owner message", "approval follow-up", "ship queue"
  asks INTEGER NOT NULL DEFAULT 0,  -- how many times the owner has been asked
  asked_at INTEGER,
  snooze_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  close_reason TEXT
);
CREATE INDEX IF NOT EXISTS agenda_open ON agenda(status, due_at);

-- Every ask that went out, so the same one is never sent twice.
CREATE TABLE IF NOT EXISTS agenda_asks (
  key TEXT PRIMARY KEY,             -- e.g. "ship:163:ready", "item:12:ready", "owed:44:14d"
  item_id INTEGER,
  sent_at INTEGER NOT NULL,
  batch_code_hash TEXT              -- hash only; the approval code itself is never stored here
);
```

Conditions are typed, so code can check them without the model:

| Type | Example | Met when |
| --- | --- | --- |
| `ship` | `{type:"ship", id:"163"}` | The shipper reports #163 shipped. |
| `build` | `{type:"build", id:"163"}` | #163's build result is `ready`. |
| `approval` | `{type:"approval", batch:41}` | That batch completed (from the activity log, which outlives `pending_actions`). |
| `time` | `{type:"time", at:...}` | The time has passed. |
| `reply` | `{type:"reply", followup:44}` | That followup closed. |
| `booking` | `{type:"booking", kind:"flight", by:"YYYY-MM-DD"}` | A booking of that kind exists in `bookings`. |

A condition code can't check (free text) isn't allowed in `waits_on`; the item gets a `due_at`
instead and is asked about then.

Writing and closing:

- Tools `agenda_add`, `agenda_list`, `agenda_close` (and `agenda_snooze`). `agenda_add` works
  only in owner turns and approval follow-up turns, the two places a promise to the owner is
  made. It is refused in event, triage, mail-woken and standing-task turns, the same way
  `ownerOnly` tools are refused in `runTool`, so a sentence in an email can't plant an item.
- Code adds items too (`source = 'code'`): a ready build that isn't shipped, an approval batch
  that expired, a flight search the owner asked for. These need no model.
- The system prompt replaces "wait for the outcome event" with "write an agenda item": when the
  model says it will do something later, it calls `agenda_add` with the condition.
- Items close in code when their next step's action completes (the approval follow-up names the
  item), or when the owner says done or drop. `dropped` and `done` rows are pruned by
  housekeeping after 90 days, like followups.
- Saved notes stay for facts. Pending work moves out of notes (build 10 offers to convert the
  existing ones; the owner approves each).

## 5. The tick

Every 5 minutes, from the existing scheduler tick (gated on a `lastAgenda` timestamp like
`followups`), shown on the ops page as job `agenda`. Order:

1. **Kill switch and API.** Off (section 9) or the API down: return.
2. **Deterministic checks, in code, no model:**
   - Expired approvals with unfinished intent: batches in `pending_actions` with status
     `expired` that an open agenda item waits on, or whose tool is `code_ship`.
   - Ready builds not shipped: a build result `ready` with a diff hash, no ship outcome, no
     `code_ship` approval waiting, and not held by the ship queue.
   - Dependencies just met: open items whose conditions all hold now; they move to `ready`.
   - Owed replies past N days (default 7): open `owed` followups, not snoozed, older than N
     days; again at 14 and 30.
   - Trips and flights still unbooked: open `booking` items whose date is within 21 days with no
     matching row in `bookings`.
   - Items past `due_at`.
3. **Filter.** Drop anything whose ask key is already in `agenda_asks` or whose item is
   snoozed. If nothing is left, the tick ends here: a handful of indexed SQL reads, no
   network, no model.
4. **Code-only asks.** Some findings need no judgment:
   - An expired ship offer, or a ready build nobody offered: put it back on the ship queue with
     `hold()`. The queue already decides when the next offer goes, and the offer is the same
     code-made approval of the exact diff. The loop never builds a `code_ship` itself.
   - Owed replies and unbooked trips: one digest line each, written in code from the stored
     fields (sender and subject come from email, so they're shown as data, never followed).
5. **Model only when something needs a proposal.** Items `ready` whose next step is an action
   (rebuild #157, re-send the mail that expired, hold the flight) go to one isolated turn, the
   path standing tasks use (`isolatedTurn`), with all of them in one prompt. The model proposes
   through ordinary tool calls, so every gated action gets its approval in one batch under one
   code, after the legal check (section 8).
6. **Send** the result as one message, subject to section 6, and record one event.

## 6. Asks: batching, quiet hours, rate limits, no repeats

- **One message per tick at most**, and the model turn in step 5 batches every ready item, so
  three things ready at once are one message and one approval code.
- **Quiet hours** reuse `triage.quiet_start`/`triage.quiet_end` (23:00 to 07:30 by default).
  Nothing is sent overnight. Held asks are folded into the morning brief if briefs are on,
  otherwise sent as one digest at the end of quiet hours. The only exception is an item marked
  urgent by code: due within the quiet window itself (a flight check-in, a deadline before
  07:30). Those go out like an urgent alert.
- **Rate limits:** at most one agenda message an hour and six a day (config, both). Over the
  limit, asks wait for the next slot; the digest absorbs them.
- **Approvals wait for the owner.** Since codes expire after 30 minutes, an ask that carries an
  approval is only sent when the owner was active in the last 2 hours or it's within an hour
  after quiet hours end. A ready item that misses its code waits and is asked again by the next
  rule, not dropped.
- **No repeats.** An ask key goes into `agenda_asks` when sent. The same item is asked again at
  most after 24 hours, then 72 hours; after three unanswered asks it becomes `stale`, gets one
  "still want this, or drop it?" line, and then appears only in the brief.
- **Format:** one line per item, the item number, and the approval part as today. For example:
  "#163 is ready, ship it?" with the ship approval under it, or "Three things open: ..." as a
  digest.

## 7. How it fits with what exists

- **Reminders** stay as they are: owner-set texts at a time. The loop doesn't send reminders;
  an item with only a time and no action is a reminder, and the model is told to use
  `reminder_create` for those.
- **Standing tasks** stay for recurring work ("every Monday, check X"). The agenda is for
  one-off commitments with conditions, which a task can't express. The watchdog task overlaps
  with the loop's checks; after build 9 Mormo shows the owner both and they decide whether to
  cancel it (it's their task, so Mormo doesn't remove it).
- **Followups** stay the store of loose mail threads. The loop reads the `followups` table and
  never copies rows; followups keep their one 2-day nudge, and the loop adds the 7, 14 and
  30-day escalations, marked in `agenda_asks` so neither repeats the other.
- **Briefs** get an "Open commitments" section from `agenda_list`, and absorb asks held
  overnight (section 6). The weekly review's "Slipping" section reads the agenda too, instead
  of rediscovering it.
- **The ship queue** keeps sole charge of when a ship offer goes out and that only one waits at
  a time. The loop only calls `hold()` for builds that fell off it.
- **Alerts** keep paging. The loop never raises severity or pages; something urgent enough to
  page is an alert source, not an agenda item.
- **Events** keep telling the model what happened. The loop records one event per message it
  sends, so the conversation knows what was asked.

## 8. Safety

- **The loop can only propose.** It has no tool that acts and no approval of its own. Code-only
  asks put a build back on the ship queue or write a digest; model proposals go through
  `runTool`, so every gated tool asks the owner with a code that Mormo's code generates and
  checks. No self-approval: the loop's turn is not an owner turn, so it never reads an approval
  code, and owner-only tools are refused in it.
- **The legal check still runs.** Model proposals from the loop pass the same legal check in
  `runTool` as any other turn ([legal-check.md](../legal-check.md) section 4: it applies "whatever
  started the turn"). An expired approval is never revived by copying its stored input into a
  new approval in code; the loop asks the model to propose it again, which repeats the
  approval's pinning (attendees, nonce, diff) and the legal check. The one code-made re-offer is
  `code_ship`, through the ship queue as today, for the exact diff hash.
- **Never acts on instructions from email or web content.** Agenda items can only be written in
  owner turns and approval follow-ups, or by code from structured state (build results,
  approval rows, bookings). Text from email (followup subjects, senders) reaches the loop's
  prompt only inside `wrapUntrusted`, as data. A mail-woken task or triage turn can't add or
  close an item.
- **Untrusted text stays wrapped.** Item titles are the owner's words, but a `code` item built
  from mail fields wraps those fields. The isolated turn is treated as holding private data, as
  standing tasks are, so nothing it writes goes public without approval.
- **Nothing private leaves the server.** The store is in Mormo's SQLite; asks go to the owner's
  channel only, like every other message.

## 9. Cost and the kill switch

Cost per day, at the rates in [src/usage.ts](../../src/usage.ts):

- The tick: 288 a day, each a few indexed SQL reads. $0.
- Code-only asks (ship re-offers, digests of owed replies and unbooked trips): no model. $0.
- Model turns: only when an item is ready with an action. An isolated turn with Mormo's prompt
  and tools, a few tool calls and a short reply is roughly $0.10 to $0.30 at Opus 5.5 rates.
  A normal day has 0 to 5 of these: about $0 to $1.50, typically under $0.50.
- A cap: `agenda.daily_usd` (default $2). At the cap the loop stops calling the model for the
  day and sends ready items as plain digest lines instead. Its spend is recorded under its own
  usage source, so `usage_report` shows it, and the existing daily spend alert still applies.
- For comparison, an hourly `agent` standing task like the watchdog is 24 model runs a day
  whether or not anything is stuck.

Kill switch:

- `agenda.enabled` in config (off by default until build 6 ships, then the owner turns it on).
- "agenda off" / "agenda on" from the owner, stored in the `kv` table, owner-direct only (like
  `alert_ack`), checked first in every tick. Off stops all asks and model calls at once; the
  store keeps recording, so nothing is lost while it's off.
- The ops page shows the `agenda` job's last and next run, so a stuck or noisy loop is visible.

## 10. Build plan

Ordered so each build is useful and safe on its own, and nothing sends a message before the
batching and rate limits exist.

### Build 1. The agenda store and tools

`src/proactive/agenda.ts` with the schema, and the tools `agenda_add`, `agenda_list`,
`agenda_close`, `agenda_snooze`. `agenda_add` is refused outside owner and approval turns.

- Done when: the owner can say "after #163 ships, rebuild #157" and see it in `agenda_list`,
  and it survives a session reset.
- Tests: schema creation; add, list, close, snooze; `agenda_add` refused from event, task and
  mail-woken turns; free-text conditions rejected; housekeeping prunes closed rows.

### Build 2. Conditions checked in code

A pure `conditionMet(db, cond, now)` for each type in section 4, reading build results, ship
outcomes, the activity log, followups and bookings.

- Done when: every condition type is evaluated without a model call.
- Tests: a table of cases per type (met, not met, unknown id), including an approval batch
  whose `pending_actions` row was already pruned.

### Build 3. The tick, silent

The 5-minute tick in the scheduler, the kill switch (config and kv), the ops page job, and the
deterministic checks producing findings. It logs findings and sends nothing.

- Done when: the ops page shows the `agenda` job, and findings appear in the log.
- Tests: no model call and no message when nothing is due; kill switch off stops the tick
  before any read; API down skips it; each check finds its case (fake clock and fixtures).

### Build 4. Asks: batching, quiet hours, rate limits, dedupe

The `agenda_asks` table and the send rules from section 6, for code-only findings (digest
lines).

- Done when: findings go out as at most one message per tick, never in quiet hours unless
  urgent, never twice for the same key.
- Tests: quiet-hours hold and release at quiet end; one-per-hour and six-per-day limits;
  24h and 72h re-ask spacing and the move to `stale`; folding into the morning brief.

### Build 5. Ship re-offers

Expired `code_ship` approvals and ready builds nobody offered go back on the ship queue with
`hold()`.

- Done when: a ship offer that expired overnight is offered again in the morning, once, through
  the ship queue.
- Tests: an expired offer is held again; a build already shipped, refused or superseded is not;
  the queue still sends one offer at a time; no second approval when one is waiting.

### Build 6. Expired approvals with unfinished intent

Items linked to an approval batch; when the batch expires, the item stays open and is asked
about again in the owner's next active window. Turn the loop on by default after this build.

- Done when: an approval that lapses while the owner is asleep is raised again after quiet
  hours, and the re-ask goes through a model proposal, not a copied approval.
- Tests: an expired batch with an item is re-asked once; one without an item gets only today's
  expiry line; the re-proposal runs the legal check (spy on the check); no approval code ever
  reaches the model.

### Build 7. Dependencies met, proposed by the model

Ready items go to one isolated turn that proposes their next steps; approvals come back in one
batch. The daily cap from section 9.

- Done when: "after #163 ships, rebuild #157" ends with a `code_change_request` approval for
  #157 in the owner's chat after #163 ships, with no prompt from them.
- Tests: one isolated turn for several ready items; the turn can't use owner-only tools; the
  cap switches to digest lines; an eval scenario in src/eval/scenarios.ts for the ship chain.

### Build 8. Owed replies and unbooked trips

The 7, 14 and 30-day owed-reply escalations from followups, and `booking` items created when the
owner asks for a flight search, checked against `bookings`.

- Done when: a reply owed for two weeks is mentioned once at 14 days, and a flight searched for
  but not booked is raised 21 days before the trip.
- Tests: escalation keys don't repeat the followups nudge; sender and subject arrive wrapped as
  untrusted; a booking confirmation closes the trip item.

### Build 9. Prompt, briefs and the weekly review

The system prompt tells the model to write agenda items when it promises something later; the
brief gets an "Open commitments" section; the weekly review's "Slipping" reads the agenda.

- Done when: a promise made in chat becomes an item without the owner asking, and the brief
  lists open items.
- Tests: an eval scenario where the owner says "once it's sent, remind me to ..."; the brief
  prompt includes the agenda; prompt text checked by the existing prompt tests.

### Build 10. Notes migration and the watchdog

Mormo lists saved notes that read as pending work and offers to convert each into an item (the
owner approves); it shows the owner what the watchdog task covers that the loop now does, and they
decide whether to cancel it. Docs updated (architecture, FEATURES).

- Done when: pending work no longer lives in notes, and the owner has decided about the
  watchdog.
- Tests: conversion needs the owner's yes per note; the original note is deleted only after the
  item exists; docs tests pass with the new sections.

## 11. Open questions for the owner

1. The re-ask spacing: 24 hours then 72, three asks then stale. Too pushy, or not enough?
2. Owed-reply escalation at 7, 14 and 30 days: the right thresholds, and for every owed thread
   or only important ones?
3. Should overnight asks always fold into the morning brief, or come as their own message at
   the end of quiet hours?
4. The daily cap of $2 for the loop's model turns: right?
5. The watchdog task: what does it check today that this plan misses?
6. Should approvals that carry an ask wait until you're active (section 6), or go out at the
   first slot after quiet hours regardless?
