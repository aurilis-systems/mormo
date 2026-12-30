# Self-edit pipeline: concurrency audit (2026-11-28)

Docs only: nothing in `src/` changed. This is a rebuild of #60, first on main `2534c78` (as
#69), now on main `e6192ff`, with the evidence from later the same day added. (The first
rebuild, #64, was itself a victim of symptom 5. #69 was refused at ship time with "main
changed", and its rebuild #73 hit the API spend limit: symptom 8.) The evidence is the
builder's results folder, the shipper's outcome files, and git, checked from the builder on
2026-11-28 at about 08:45 UTC, about 12:00 UTC and about 17:00 UTC. The counts in section 1
are from the 12:00 check; symptoms 7 and 8 are from the 17:00 one.
I couldn't read Mormo's database (activity log, kv, pending approvals) or the shipper's
`approvals-done/` folder from the builder's sandbox. Claims that rest on those are marked
**likely**; the rest were checked directly. Times are UTC unless they say "local". Local is
UTC−5: 05:24 local is 10:24 UTC.

Most of the fixes below are in `deploy/selfedit/`, `src/selfedit.ts` or `src/tools/selfedit.ts`.
A self-edit can't change those paths, so you have to apply those fixes by hand.

## In plain words

- **One systemd setting does most of the damage.** The builder and shipper units say
  `Conflicts=` with each other, and that works both ways. Starting the builder **stops a
  running ship**, and starting a ship **stops a running build**. Mormo starts the builder far
  more often than you'd expect: every time it tidies the queue, which happens within 30
  seconds of any build finishing. A build that finishes during a ship kills the ship. A ship
  that starts during a build kills the build.
- **#50 never shipped.** Its ship was most likely killed when #51 finished. The shipper had
  already taken the approval and wrote no outcome, so #50 shows as "ready" forever. Then #51,
  built from the same base, shipped cleanly over it.
- **Seven builds are stuck at "building" for good**: #8, #26, #28, #45, #54, #62 and #64. For
  all but #28, a ship started less than three minutes after the build did. A build stopped
  like that never writes a final result, and the builder never looks at it again.
- **It happened twice more this morning.** #61's ship at 05:12 local stopped #62. #63's ship
  at 05:25 local stopped #64. Both were told as "timed out" an hour later. (#62 was stopped by
  #61's ship, not #63's: it started at 05:10 and was dead before #63 began building.)
- **"Timed out, marked failed" marks nothing that lasts.** #54 has said "building" for over
  6 hours. The flag lives in one kv key. The review, ops and status pages read it;
  `code_changes` and the build's own files never do.
- **Ships are one at a time, but they don't queue or rebase.** Each approved ship is checked
  against main as it is at that second. At 06:38–06:39 local you approved #65, #66 and #67,
  all built on the same main. #65 shipped, and #66 and #67 were refused one and two seconds
  later ("main changed since this was built"). Each needs a full model rebuild, though
  neither touched a file #65 changed.
- **The shipper deploys only what it was approved for, and that part works.** Every build
  marked shipped is on main, and nothing reached main without an approval.
- **Nothing reconciles after a crash or restart.** Nothing notices an approval with no
  outcome, a "building" result with no builder running, or a deploy that never reached GitHub.
- **And again this afternoon.** #71's ship at 07:51 local stopped #72, which then said
  "building" until the 60-minute timeout. #62 and #64 still say "building" more than six
  hours after they died. (Symptom 7.)
- **A build that errors out is reported as "no change".** #73, #74 and #75 failed in under a
  second on the Anthropic spend limit. The builder ignores the model's error, sees no diff,
  and writes `no_change`, so you were told "the builder made no changes", and the error was
  never shown. They should be `failed`, with the error in the notice. (Symptom 8.)

Later the same day #81 (`e6192ff`) landed: Mormo now holds ship offers so only one goes out at
a time, and flags builds it finds "building" at startup as interrupted (`src/shipqueue.ts`).
That makes the collisions below less likely, but it doesn't change the units or the shipper,
so every cause below is still there.

## 1. The checks against git

`origin/main` is at `2534c78`. For every build, I compared its result
(`results/<id>/result.json`), its ship outcome (`shipped/<id>.json`) and its commit.

**Every build the shipper marked `shipped` is on main.** That is 36 builds: #2, 3, 5, 6, 7,
9, 10, 12, 13, 15, 16, 17, 19, 20, 27, 30, 32, 33, 34, 36, 37, 38, 39, 41, 43, 44, 46, 47,
48, 51, 53, 57, 58, 61, 63 and 65. In the other direction, main has exactly 36 commits by
"Mormo builder", and each one is one of these builds.

Mismatches and loose ends:

| Build | Result | Ship outcome | Commit on main? | What happened |
|---|---|---|---|---|
| #50 | ready, base `2c116b4` | **none** | **no** (`a8060a6`) | Its ship approval completed, but the ship never finished. See symptom 1. Rebuilt as #61, which shipped. |
| #52 | ready, base `a00a104` | none | no | Stale: #53 shipped from the same base first. Rebuilt as #62 (killed) and #66 (refused). Still not shipped. |
| #40, #35 | ready | none | no | Replaced by rebuilds (#49, #39). |
| #59 | ready, base `bc22385` | failed: "main changed" | no | #58 shipped from the same base at 09:42; #59 was refused at 09:45, as #60 predicted. Rebuilt as #65, which shipped. |
| #60 | ready, base `bc22385` | none | no | This audit. Never shipped; stale since #58. Rebuilt as #64 (killed), #69 (refused), #73 (spend limit), then this build. |
| #8, #26, #28, #45, #54, #62, #64, #72 | **building**, forever | none | no commit | Builds that were stopped part-way. See symptoms 2, 5 and 7. |
| #66, #67 | ready, base `c01a474` | failed: "main changed" | no | Approved together with #65 from the same base. See symptom 6. #67 was rebuilt as #68. |
| #69 | ready, base `2534c78` | failed: "main changed" | no | This audit's first rebuild. #68 shipped from the same base at 12:27:09; #69 was refused one second later. |
| #73, #74, #75 | **no_change**, $0 | none | no commit | Failed on the API spend limit and reported as "no change". See symptom 8. #75 was requeued as #78, which shipped. |
| #11, #18, #31, #42, #1 | ready/failed | failed: "main changed" | no | Lost the race for main and were rebuilt. Working as designed, but costly. |

Your Mac can check what I couldn't. For each `code_ship` row in the activity log with outcome
`completed`, there should be a `shipped/<id>.json`:

```sql
SELECT datetime(at/1000,'unixepoch') AS at, summary, outcome, detail FROM activity WHERE type = 'code_ship' ORDER BY at;
```

Any completed `code_ship` with no outcome file is a ship that was killed, like #50. And for
the timeout flags:

```sql
SELECT key, datetime(value/1000,'unixepoch') FROM kv WHERE key LIKE 'selfedit.timed_out.%' ORDER BY key;
```

## 2. The symptoms

### Symptom 1: #50 "approved" but never shipped; a second "Ship #51" approval

**Root cause (timing confirmed from the files; the kill itself is likely).** The shipper was
stopped part-way through #50 because the builder unit started.

Timeline:

- 02:34:45 #50 finishes building (base `2c116b4`). Mormo sends the ship approval.
- 02:37 (21:37 local) You approve #50. `code_ship` writes `approved/50.json`, so the activity
  log says **completed**. That means "handed to the shipper", not "shipped".
- 02:37 The shipper starts. Its first step moves `approved/50.json` to `approvals-done/`.
- 02:37:26 #51 finishes building, from the same base `2c116b4`.
- Within 30 s, Mormo's watcher runs `tidyQueue()` and deletes `queue/51.json`.
  `mormo-builder.path` uses `PathChanged=` on the queue folder, which also fires on deletes,
  so it starts `mormo-builder.service`.
- Because of `Conflicts=mormo-shipper.service`, systemd **stops the shipper** in the middle
  of #50: fetching the bundle, verifying, or deploying. No outcome is written, and the
  approval file is already gone.
- 02:39 (21:39 local) You approve #51. Main is still `2c116b4`, because #50 was never merged
  or pushed, so #51's base check passes. It ships at 02:40:10.

That's why `code_changes` shows #50 as **ready**. `code_changes` reads only
`results/50/result.json` (ready) and `shipped/50.json` (missing). The "shipping" stage on the
review page comes from `approved/50.json`, which the shipper had already moved. #50 couldn't
ship as it was, because main had moved; its rebuild, #61, shipped at 10:12.

You can't tell from the files whether #50's code ever ran. It depends on where the shipper was
when it was killed. If it was past the `rsync` into `/opt/mormo` but before the restart, the
next start of Mormo would have run #50. Either way, #51's deploy replaced `/opt/mormo`
completely 2 minutes later.

**The second "Ship #51" at 22:07 (likely).** 22:07 local is exactly 30 minutes, the approval
lifetime, after #51's ship approval was created (about 21:37:30). The code deployed then
(`a00a104`) had no duplicate check on either path. So the watcher's approval for #51 and one
made when you asked the model to ship #51 could both exist. You answered one at 21:39. The
other stayed pending and expired at 22:07. `Actions.expire` logs an expired row with the
expiry time, so it shows in the activity log as a second "Ship #51" at 22:07.

`bc22385` (#57) added duplicate checks, but they still miss this case:

- The watcher stores `{id, diff_hash}`.
- `code_ship`'s `needsApproval` pins `diff_hash` and `__summary` into the model's input.
  The `__summary` contains a freshly published diff page link.
- So the pinned hash never equals the watcher's, and the ask hash `{id}` doesn't either.

The test in `test/batch.test.ts` checks the hash without `__summary`, so it doesn't catch this.
Nothing closes a build's other ship approvals once it has shipped or gone stale.

### Symptom 2: #54 "timed out, marked failed" but still "building" six hours later; #45 building for a day

**Root cause (confirmed).** Two separate problems.

1. **The ship stopped the build.** `shipper.sh` starts with
   `systemctl stop mormo-builder.service`, and `Conflicts=` would do the same anyway. A build
   that's running dies without writing a final `result.json`. The builder skips any id whose
   `results/<id>` folder exists, so it never retries the build or marks it failed. That id
   says "building" forever. The timings match:

   | Build | Started building | Ship that stopped the builder |
   |---|---|---|
   | #8 | 11-13 04:10:17 | #7 shipped 04:11:11 |
   | #26 | 11-24 17:52:10 | #25 ship attempt 17:52:24 |
   | #45 | 11-27 21:27:26 | #44 shipped 21:28:33 |
   | #54 | 11-28 05:27:37 | #53 shipped 05:29:07 |
   | #62 | 11-28 10:10:00 | #61 shipped 10:12:26 (symptom 5) |
   | #64 | 11-28 10:23:02 | #63 shipped 10:25:40 (symptom 5) |
   | #72 | 11-28 12:50:25 | #71 shipped 12:52:09 (symptom 7) |
   | #28 | 11-25 18:22:11 | Not proven. #27 had just finished. The shipper overwrites `shipped/<id>.json` on every attempt, so an earlier attempt for #27 would leave no trace. A reboot or a manual stop would leave the same signs. |

   The git branches agree: `job-8`, `job-26`, `job-28`, `job-45`, `job-54`, `job-62`,
   `job-64` and `job-72` point at their base, with no build commit.

2. **"Marked failed" is only a kv key.** `Changes.watch` sets `selfedit.timed_out.<id>`
   once a build has said "building" for `BUILD_TIMEOUT_MS` (60 minutes), and you are told
   "marked failed". Mormo can't write the builder's `result.json`, by design. The review page
   (`stageOf`, `buildStatus`), the ops page and the status page read the kv key and show
   "timed out". `SelfEdit.jobs()` and `result()` don't, so `code_changes` and
   `mormoVersion()` still say "building", and so does `results/54/result.json` itself. At
   12:00 UTC #54 had said "building" for 6 h 32 min. Nothing will ever change that: no
   component's job is to finish a build that died.

   If you never got a timeout notice for #54 at all, the second query in section 1 shows
   whether the flag was set. Either way the fix is the same: the dead build needs a final
   state that every reader sees.

   The limit itself is fine now. It was 45 minutes when #60 was written; it's 60 now, with
   the builder's `timeout 45m` on the Claude step and the checks after it. But the notice
   still says "marked failed" about a build that nothing marked.

### Symptom 3: #55, #56 and #57 all from `4062ce2`; #57 shipped, #56 went stale; why #56 touched `docs/anthropic-integration.md`

**Root cause (confirmed).** This is not a stale-checkout bug. The builder starts each build
with a clean `checkout -f -B job-<id> origin/main` and `git clean -fdx`, and #56's diff
against its base is real. #53 (`4062ce2`, the shared base) added
`docs/anthropic-integration.md` and `test/anthropic-doc.test.ts`. That test fails unless
**every tool** appears in the doc's section 5 tables. `test/approvals-doc.test.ts` does the
same for gated tools in `docs/approvals.md`.

From that commit on, every build that adds or re-gates a tool must edit both docs:

- #56 added a one-line `app_passkey_link` row and two approvals.md lines.
- #57 added `approvals_pending` and rewrote an approvals.md paragraph.
- #55 added the `magnet_*` rows.

All three were built in parallel from `4062ce2`. #57 shipped first (08:28:00) and moved main,
so #56 could no longer pass the shipper's `HEAD == base` check. (#56 had also failed its
behaviour suite, so it couldn't ship anyway.) The tool registry (`src/tools/index.ts`,
`src/tools/types.ts`) overlaps the same way. So does `src/main.ts`, which #55, #56 and #57
all edited.

The doc-coupled tests are worth keeping. But they make "two tool-adding builds from the same
main" a guaranteed conflict, and nothing warns before the second one is approved. #58 and #59
were in exactly that position when #60 was written; #59 lost (symptom 6 is the same thing,
three at once).

### Symptom 4: #35's builder clone had a stale local branch that looked like a bad main commit

**Root cause (confirmed).** The builder clone's local `main` is
`9d6c47e "test: niceStep(1000) case"` (Mormo builder, 2026-11-12 18:56). It is 1 ahead of
and far behind `origin/main`. Its reflog shows it was committed straight onto `main` right
after the clone, during the pipeline's first test runs, before builds used their own
`job-<id>` branches.

`builder.sh` only ever does `checkout -B job-<id> origin/main`. It never updates or deletes
the local `main`. Builds are unaffected, because they start from `origin/main`. But anything
that reads `main` in that clone sees a commit that isn't on GitHub. That includes a person,
Claude Code, `git log main`, or "ahead 1" in `git branch -v`. That is what #35/#36 saw. The
`job-*` branches are never pruned either; there are now 73.

### Symptom 5: #62 and #64 "timed out" this morning

**Root cause (confirmed).** The same as symptom 2, part 1, twice in 15 minutes. From the
builder's git reflog and the result files:

- 10:09:54 #61 (rebuild of #50) commits; 10:10:00 it's ready and the builder moves straight on
  to #62 (rebuild of #52), from main `66d4464`.
- 10:12:26 (05:12 local) #61 ships. The shipper's first step stopped the builder, so #62 died
  within 2½ minutes of starting, with `result.json` still `building`.
- 10:18:27 the builder starts again, most likely because #63 (rebuild of #55) was queued. It skipped #62,
  whose results folder exists, and built #63 from `a35024a`. Ready at 10:23:02; the builder
  moves on to #64 (rebuild of #60, this audit).
- About 10:24 (05:24 local) you approve #63. The shipper stops the builder as it starts, so
  #64 dies about 2 minutes in. #63's outcome, shipped, is written at 10:25:40.
- About 11:10 and 11:23 (06:10 and 06:23 local), 60 minutes after each start, the watcher
  sends "timed out … marked failed" for #62 and #64.

So the timeouts were reported correctly, but late and with the wrong cause. Both builds had
been dead for nearly an hour when you were told, and nothing said a ship had stopped them. Neither
was retried: the builder never looks at an id with a results folder again.

The order made this likely. Each rebuild was queued right after the previous one, so the next
build was always starting just as you approved the previous one's ship. With the builder
running one job after another, any approval you give while more work is queued stops
whatever is building.

### Symptom 6: #65, #66 and #67 approved together; only #65 shipped

**Root cause (confirmed).** The shipper doesn't queue ships behind each other or rebase them.

- #65 (rebuild of #59), #66 (rebuild of #52, again) and #67 (design system) were built one
  after another between 11:15 and 11:36, all from main `c01a474`. None had shipped, so each
  started from the same main.
- At 06:38–06:39 local you approved all three within a minute.
- The shipper handles approvals one at a time, in a loop over `approved/*.json`
  (`mormo-shipper.path` uses `PathExistsGlob=`, so approvals that arrive mid-run aren't
  lost). Each ship first resets to `origin/main` and requires it to equal the build's base.
- 11:39:18 (06:39:18 local) #65 shipped, moving main to `2534c78`.
- 11:39:19 #66 was refused and 11:39:20 #67 was refused: "main changed since this was built;
  ask Mormo to rebuild it". Neither got past the base check.

Neither #66 nor #67 touched a file #65 changed (#65 added `docs/archive/approvals-audit.md` and its
test), so both would have rebased onto #65 cleanly. They do overlap each other, in
`src/briefs.ts` and `test/briefs.test.ts`, so whichever went second might have conflicted.
But the shipper's only answer to "main moved" is to refuse, and the only way back is a full
model rebuild (about $1 and 5–20 minutes each). #67 was rebuilt as #68; #66 hasn't been yet.
#52's change has now been built three times (#52, #62, #66) without shipping.

Refusing is the safe default: your approval is bound to the exact diff's hash on the exact
base, and today the shipper deploys exactly the tree the builder tested. What's missing is
everything around the refusal: no warning when you approve several ships from one base, no
ordering, and no cheap way to carry the losers forward.

This audit's own first rebuild went the same way: #68 and #69 were both built on `2534c78`,
#68 shipped at 12:27:09, and #69 was refused at 12:27:10.

### Symptom 7: #72 stopped by #71's ship; #62 and #64 still "building"

**Root cause (confirmed).** The same as symptom 2, part 1, a third time today, and the same as
symptom 2, part 2, for the older ones.

- 12:50:25 (07:50 local) #72 (audit triage) starts building, from main `e5a4b8f`.
- About 12:51 (07:51 local) you approve #71. The shipper stops the builder as it starts, so
  #72 dies about a minute in, with `result.json` still `building` and no build commit
  (`job-72` points at `e5a4b8f`). #71's outcome, shipped, is written at 12:52:09.
- About 13:50 (08:50 local), 60 minutes after #72 started, the watcher sends "timed out …
  marked failed" (the kv flag itself is **likely**; I can't read kv). Until then it said
  "building", though it had been dead for 59 minutes.
- #72 was requeued as #75 (symptom 8), then as #78, which shipped at 16:51.

At about 17:00, `results/62/result.json` and `results/64/result.json` still say `building`,
almost seven hours after they died, and so does #72's. `code_changes` reads them through
`SelfEdit.jobs()`, which ignores the timeout flag, so it says "building" for all three. #81's
new startup check doesn't help them either: it marks a build "interrupted" only if it hasn't
already timed out. Nothing will ever give these builds a final state. That's fix 2 (the
builder closes leftover `building` results) and fix 6 (readers apply the flag).

### Symptom 8: #73, #74 and #75 failed on the spend limit but were reported as "no change"

**Root cause (confirmed).** The builder doesn't check whether the model run failed.

- 13:55:08 (08:55 local) #73 (this audit's rebuild), #74 (turn off the 08:00 brief) and #75
  (#72's requeue) are queued together, and the builder takes them one after another.
- Each `claude` run fails at once. `results/73/claude.json` has `"is_error": true`,
  `"terminal_reason": "api_error"`, `"api_error_status": 400`, a cost of $0, a duration of
  225 ms, and the result "API Error: 400 You have reached your specified API usage limits.
  You will regain access on 2026-12-01 at 00:00 UTC." #74 and #75 are the same.
- `builder.sh` reads only `.result` and `.total_cost_usd` from `claude.json`. It ignores the
  exit status and `is_error`, goes on to `git diff --cached --quiet`, finds nothing, and writes
  `{status: "no_change", summary: <the error>}`.
- Mormo's `buildNotice` sends "#73 …: the builder made no changes." It never shows the
  summary, by design, so the error text reached no notice. A build that never ran looks like
  a build that ran and decided nothing needed changing.

It also costs a retry. The result folder exists, so the builder will never take those ids
again; each needs a new request. And the builder keeps going through the queue after the
first spend-limit error, so every queued build hits the same wall and is used up the same way.

Builds that error out should be `failed`, with stage `claude` and the error kept, and the
notice should show the error's first line. That's fix 11.

## 3. Who writes the build and ship state

Each side can only write its own files, by design. Mormo can't touch results or outcomes,
the builder can't approve, and only root deploys. So "the state of #N" is never stored in one
place. Each reader rebuilds it from several sources.

| Writer | Runs as | Writes | When |
|---|---|---|---|
| `code_change_request` → `SelfEdit.queue` | mormo | kv `selfedit.next_id`, `queue/<id>.json`, then kv `selfedit.job.<id>` | Owner approves a request. |
| `builder.sh` | mormo-builder | `results/<id>/` (`request.json`, then `result.json` as building, then final `result.json` + `diff.patch` + logs); git branch `job-<id>` | Every start of `mormo-builder.service`. |
| `refresh-src.sh` (`ExecStartPre`) | root | resets `/var/lib/mormo-src` main to GitHub | Every builder start. |
| Watcher (`main.ts`, every 30 s) | mormo | kv `selfedit.told_build.<id>` / `told_ship.<id>`; **deletes** `queue/<id>.json` (`tidyQueue`); new `code_ship` pending action | Each tick. |
| Timeout watcher (`Changes.watch`) | mormo | kv `selfedit.started.<id>`, `selfedit.timed_out.<id>` | Each tick. |
| Approvals (`runItem` → `code_ship.run` → `SelfEdit.approve`) | mormo | `pending_actions.status`, activity row "completed", `approved/<id>.json` | Owner says yes. |
| `shipper.sh` | root | moves `approved/` to `approvals-done/`; **overwrites** `shipped/<id>.json` and `.verify.log`; `refs/jobs/<id>` + main in `/var/lib/mormo-src`; GitHub main; `/opt/mormo`, `/opt/mormo.prev`; stops the builder; restarts Mormo | Each start of `mormo-shipper.service`. |
| Restart path | mormo | nothing build-related; `backfillActivity` reads outcomes once | Each start of Mormo. |

Readers:

- **`code_changes`** reads `jobs()`: `result.json` status, or "queued"/"unknown", plus the
  `shipped/<id>.json` status. With an id, it reads `result()` plus `shipped()`. It does not
  read `timed_out`, `approved/` or anything about git.
- **The review page** adds `approved/` and the kv `timed_out` flag.
- **The status page** adds `queue/`, `approved/` and the `timed_out` flag.
- **The ops page** adds kv `started` and the `timed_out` flag (`timedOut` in `src/ops.ts`).

The same build can therefore be "timed out" on one page and "building" in `code_changes`.

**Last writer wins, or not atomic:**

- **`shipped/<id>.json`** is replaced on every attempt, so earlier failures disappear. That's
  why #28 can't be explained from the files.
- **`results/<id>/result.json`** has a first write (`building`) that is a plain `jq > file`,
  not write-then-rename like the final one. Mormo can read a half-written file. `result()`
  then returns nothing, and the build shows as "queued" or "unknown" for one tick.
- **Shipper:** an approval is consumed (moved) before the ship starts, and the outcome is
  written only at the end. Nothing is recorded in between, so a killed ship leaves no
  trace. The same gap makes "shipping" vanish from the pages as soon as the shipper starts.
- **`SelfEdit.queue`** writes the queue file before the kv job record. A crash between the two
  builds a request that Mormo doesn't list.
- **`selfedit.next_id`** is a kv counter checked against nothing. If the database is ever
  restored from a backup, new requests reuse ids whose `results/<id>` already exists. The
  builder silently skips them (`[ -e "$out" ] && continue`), and Mormo shows the old build
  under the new title.
- **The watcher** calls `markTold` before `send`, and creates the ship approval before
  `send`. If Mormo stops in between, or the send fails (Signal not up yet after a restart),
  the notice is lost, and the approval exists without your having seen it. It expires 30
  minutes later.
- **`runItem`** claims an approval as `done` before it runs. If Mormo dies mid-run, the row
  stays `done`, with no "completed" or "failed" in the activity log.
  `Actions.mark` is an unconditional `UPDATE`. That's harmless today, because only the
  claimant calls it.

## 4. Serialization, queueing, rebase, restarts, startup

- **Are ships serialized?** Yes. `mormo-shipper.service` is a single oneshot unit, and one
  run handles approvals one after another. The danger isn't two ships at once. It's a ship
  being **killed** by `Conflicts=` when the builder starts (symptom 1), and a ship **killing**
  a build (symptoms 2 and 5).
- **Are ships queued?** No. Serial isn't the same as queued. Every approval is checked
  against main as it is when its turn comes, in whatever order the glob lists them. Nothing
  holds a later approval until the earlier one has landed and then carries it forward. When
  approvals share a base, the first ships and the rest are refused within seconds: #41 and
  #42 the same second; #65, #66 and #67 within two seconds (symptom 6).
- **Does a ship rebase and re-test if main moved?** No. It requires
  `origin/main == base` exactly. Otherwise it fails with "ask Mormo to rebuild". It does
  re-run typecheck, tests and the build on the exact approved commit. Refusing is safe: the
  approval is bound to the diff's hash, and a rebased diff is a different diff. But every
  pair of parallel builds costs a rebuild, and the rebuild is a full model run.
- **The push can fail after deploying.** When the push to GitHub fails after a healthy
  deploy, the shipper still writes `shipped` ("deployed, but the push failed"). The next ship
  does `reset --hard origin/main` in `/var/lib/mormo-src`, and so does every builder start, in
  `refresh-src.sh`. That throws the local merge away. The next deploy then silently removes
  the change that went live. This hasn't happened yet: every `shipped` record says "pushed".
- **What a ship's restart of Mormo does to work in flight:**
  - On `SIGTERM`, Mormo waits up to 80 s for a reply in progress (`TimeoutStopSec=90`).
  - Scheduler jobs and the watcher stop wherever they are. A notice that was marked told but
    not yet sent is lost (above).
  - Pending approvals survive in SQLite.
  - An approved action that was mid-run is left `done` with no outcome.
  - Mormo's first watcher tick comes about 30 s after it starts, and the shipper is still in
    `wait_healthy` then (it sleeps 30 s after the first healthy check). If that tick tidies a
    finished build's queue entry, it starts the builder and **kills the shipper after the
    deploy but before the merge, push and outcome**. The new code is then live and not on
    main, with no outcome. That's the worst version of symptom 1.
- **A killed shipper leaves its verify job running.** `systemd-run --wait` runs it as a
  separate transient unit, `mormo-verify-<id>`. It keeps running in
  `/var/lib/mormo-verify/src` and can overlap the next ship's verify in the same folder. The
  old run works in the deleted folder, so this is probably harmless. Not observed.
- **Is state reconciled on startup?** No, on any side:
  - Mormo runs `backfillActivity` only.
  - The builder skips existing result folders.
  - The shipper only looks at new approvals.
  - Nothing compares git with the outcome files, and nothing resolves a "building" result
    with no builder or an approval with no outcome.
- **Builder pickup.** Requests queued while a build runs aren't in that run's list. They're
  picked up only because Mormo's later `tidyQueue` deletion fires `PathChanged=` again. That
  works by accident.

## 5. SQLite

- **Setup.** Mormo opens one `node:sqlite` `DatabaseSync` connection with
  `journal_mode = WAL`, `busy_timeout = 5000` and foreign keys on (`src/db.ts`).
- **Who writes.** All of Mormo's loops are in one process: the agent lane, the watcher, the
  scheduler, the expiry timer and the pages server. Every statement is synchronous, so two
  statements never interleave. The only other process that opens the database is the
  `secret-set` CLI, which is rare and covered by WAL plus `busy_timeout`. The builder and
  shipper never touch SQLite; their state is files.
- **So there's no SQLite-level race in practice.** The races are logical:
  - between the files and the database (above);
  - across an `await` (`markTold` → `send`; claim → `run` → `mark`).
- **Transactions.** The self-edit and approval code uses none. Each step is a single
  statement, which is atomic on its own. `Actions.expire` (a `SELECT` then an `UPDATE`) and
  `nextId` (`kvGet` then `kvSet`) are safe only because nothing can run between their two
  statements in one process. A second writer process would break `nextId`.
- **The compare-and-set that exists works.** `claim()` is
  `UPDATE … WHERE status = 'pending'`, and it really does stop an approval running twice.
  The build state below needs the same pattern.

## 6. The proposals

**A global ship lock, with rebase and re-test before deploy.**

- **Recommended in part.** A lock adds little, because systemd already runs one ship at a
  time. What's needed is that **nothing can preempt anything**:
  - Drop `Conflicts=` from both units. It's symmetric, so removing it from one isn't enough.
  - Replace the shipper's `systemctl stop` of the builder with a wait: the ship waits for
    the current build to finish (up to a cap), then runs. Builds take 5–20 minutes; a ship
    that waits is cheaper than a build that dies. This alone would have saved #8, #26, #45,
    #54, #62 and #64.
  - Give the builder an `ExecCondition=` that skips while the shipper is active.
  - Have the shipper start the builder again at its end, so a queue change it skipped isn't
    lost.
  - If you want belt and braces, a `flock` on `/run/mormo-ship.lock` in both scripts costs
    one line each.
- **Queue ships from the same base.** When the shipper's run has several approvals, it
  ships them in approval order, and after each one that lands, it handles the others as
  "main moved" (below) instead of refusing them outright.
- **Rebase.** It must not silently ship a diff you didn't approve. Two ways, in order of
  preference:
  - **No-model rebase build.** When main moved, the shipper writes the outcome `stale` (not
    `failed`), and Mormo queues a rebase build automatically, the way reverts already work.
    The builder cherry-picks the commit onto main, re-runs the checks and sends a new diff
    and a new ship approval, marked "rebased from #N, no conflicts". That keeps the exact-diff
    binding, costs no model run, and takes the time of the checks only. On a conflict, it
    says so and offers a normal rebuild. For #66 and #67 that would have been two short
    approvals at about 06:50 local, instead of two full rebuilds.
  - **Optional, your call: ship under the same approval when the change is identical.** If
    the cherry-pick applies cleanly and its `git patch-id` (the diff with line numbers and
    base ignored) equals the approved one's, the shipper could re-run the checks on the
    rebased commit and ship it without asking again, telling you "rebased onto #65, same
    change". That saves an approval, but it means the tree that deploys is one you didn't see
    as a whole. Today the shipper deploys exactly what the builder tested on exactly that
    base. I'd start with the first way.
- **Warn at approval time.** When a ship approval is created or answered and another build
  from the same base is already approved or shipping, say so: "#65 is shipping from the same
  main; if it lands, #66 will need a rebase". That also covers approving several in one
  minute.

**Build status as one state machine with compare-and-set.**

- **Recommended, in Mormo's database.** Mormo can't own the builder's or shipper's files, and
  shouldn't. Instead, keep a `builds` table, with states:
  - `queued`, `building`, `ready`, `failed`, `timed_out`, `interrupted`, `approved`,
    `shipping`, `shipped`, `stale`, `ship_failed`, `rolled_back`.
- Every transition is `UPDATE … WHERE id = ? AND state = ?`. Mormo ingests the files on each
  tick and applies only legal transitions.
- Every reader uses the table: `code_changes`, the pages, the status page and `mormoVersion`.
- A timeout is `building → timed_out`. A late finish is an explicit `timed_out → ready`, told
  as "finished late", not a second contradictory notice. A builder's `interrupted` result
  (below) is `building → interrupted`, told at once, with the cause.
- The privileged sides stay file writers. Mormo can't forge an outcome, so the security model
  is unchanged.

**Git reconcile on startup.**

- **Recommended, but in the shipper and builder, because Mormo has no git by design.**
- **Shipper, at start:**
  - Any approval in `approvals-done/` with no outcome, or a `shipping` marker (fix 3), whose
    commit is an ancestor of `origin/main`, becomes `shipped (found on main)`. The others
    become `failed: interrupted`.
  - It also compares `/opt/mormo`'s build with the last outcome.
- **Builder, at start:** any `results/<id>/result.json` still `building` is from a dead run,
  since only one builder runs at a time. It becomes `failed`, stage `interrupted`, and the
  builder runs it again if it is still queued. That would have closed #54, #62 and #64 within
  minutes.
- **Mormo, at start:** for approvals it recorded (keep an `approved_at` per build in the
  database, since the file vanishes) with no outcome after 15 minutes, tell you plainly that
  the ship didn't report.

**Record each build's base, and warn in the ship approval.**

- **Recommended. The base is already recorded** (`result.json` `base`).
- Mormo can't see GitHub, but it knows the commit of the newest shipped build. If that isn't
  this build's base, add the warning "⚠️ main moved since this was built (#53 shipped); the
  shipper will refuse it, rebuild instead". That would have flagged #42, #50/#51, #52, #56 and
  #59.
- Also list every other `ready` or approved build on the same base, and any file overlap:
  "also built on this main: #66, #67; also touched by #58: docs/approvals.md". That would
  have flagged #65–#67 before you approved them.
- `shipSummary` is in `src/selfedit.ts`, so you have to apply this by hand.

**Idempotent ship.**

- **Recommended.** The shipper writes `shipping` at the start of an attempt and keeps a
  history of attempts (`shipped/<id>/<attempt>.json` plus the latest), instead of one file
  that's overwritten.
- Before the base check: if the commit is already an ancestor of `origin/main`, write
  `shipped (already on main)` and stop. A retry after a killed-but-pushed ship would otherwise
  be refused as "main changed".
- A failed push becomes a separate `deployed_not_pushed` state. The shipper retries the push
  first on its next run and refuses other ships until it lands.

**Tests.**

- **Back-to-back ships.** Three `ready` builds on the same base, all approved. The first
  ships; the others end `stale` with a rebase build queued, not `failed`. None is left
  without an outcome. The ship approval warns about the others before you approve them.
- **Ship during a build.** Approve a ship while a build runs. The build finishes and reports;
  the ship runs after it. Neither is killed.
- **Restart mid-ship.** Kill the ship after `approvals-done/`, and again after deploy but
  before push. On the next run, reconcile produces `interrupted` or `shipped (found on main)`,
  and Mormo tells you once.
- **Timeout racing a finish.** A build that is `building` at 60 minutes and `ready` at 61.
  You get one timeout notice and one "finished late" with its ship approval. `code_changes`
  never says "building" after the timeout.
- **Where the tests go.** The Mormo side fits `test/` today, with temporary jobs folders like
  the existing self-edit tests. The script side needs the shipper's decision steps (base
  check, ancestor check, reconcile, queue order) split into a small script that tests can run
  against temporary git repos without root or systemd.

## 7. Fixes, in order

Sizes: XS under an hour, S a few hours, M a day or so. "By hand" means the path is protected
from self-edits.

1. **A builder start kills a ship in progress.**
   - **Cause:** `Conflicts=` is symmetric. `PathChanged=` fires on every queue change,
     including `tidyQueue` deletes and new requests.
   - **Effect:** approvals with no outcome; code live but not on main (#50).
   - **Fix:** drop `Conflicts=` from both units; builder `ExecCondition=` skips while the
     shipper is active; the shipper starts the builder at its end. Optional `flock`.
   - **Size:** S. By hand (`deploy/selfedit/`).
2. **A ship kills a build in progress, which then stays "building" forever** (#8, #26, #45,
   #54, #62, #64, #72, likely #28).
   - **Cause:** the shipper's `systemctl stop mormo-builder.service` (and `Conflicts=`), and
     the builder skipping existing result folders.
   - **Fix:** the shipper waits for the builder to go idle, up to a cap, instead of stopping
     it. At start, the builder marks any leftover `building` result `failed`, stage
     `interrupted`. Mormo tells you at once ("#64 was interrupted by #63's ship") and offers a
     rebuild, instead of a timeout an hour later.
   - **Size:** S. By hand.
3. **A ship leaves no record between taking the approval and the outcome, and there's no
   reconcile.**
   - **Cause:** the approval is moved first and the outcome written last; the outcome file is
     overwritten; nothing runs at startup.
   - **Fix:** a `shipping` marker plus an attempt history; reconcile at shipper start
     (ancestor check, `approvals-done/` with no outcome); Mormo records `approved_at` per build
     and flags a silent ship after 15 minutes.
   - **Size:** M. By hand (`shipper.sh`, `src/selfedit.ts` for the new status).
4. **Ships approved together from one base: one ships, the rest are refused and need a full
   rebuild** (#41/#42; #65/#66/#67).
   - **Cause:** the shipper checks each approval against main as it is, with no queue and no
     rebase; the only way back is a model rebuild; nothing warns when you approve several
     from one base.
   - **Fix:** the shipper writes `stale` (not `failed`) when main moved, and Mormo queues a
     no-model rebase build (cherry-pick, re-run checks, new approval marked "rebased, no
     conflicts"), like `code_revert`. The ship approval names the other builds on the same
     base. Optionally, later: ship under the same approval when the `git patch-id` matches
     (section 6).
   - **Size:** M. By hand (`shipper.sh`, `builder.sh`, `shipSummary`,
     `src/tools/selfedit.ts`).
5. **A failed push is still recorded as "shipped", and the next reset drops the change.**
   - **Cause:** `status … shipped` on push failure; `reset --hard origin/main` in the shipper
     and in `refresh-src.sh`.
   - **Fix:** a `deployed_not_pushed` state; retry the push first; block other ships until it
     lands.
   - **Size:** S. By hand.
6. **"Timed out, marked failed" isn't marked anywhere that lasts** (#54, six hours; #62,
   #64 and #72 since).
   - **Cause:** a kv-only flag that `jobs()` and `result()` ignore, and no component that
     closes a dead build.
   - **Fix:** apply the flag in `SelfEdit.jobs()` and `result()` (status `timed_out`) until
     the builds state machine replaces it; with fix 2, most of these become `interrupted`
     before the timeout fires. Word the notice "isn't responding", not "marked failed". The
     60-minute limit can stay.
   - **Size:** S. By hand (`src/selfedit.ts`); `src/changes.ts` is self-editable.
7. **Parallel builds from the same main go stale with no warning** (#40, #42, #50, #52, #56,
   #59, #66, #67).
   - **Cause:** the shipper requires base == main and the approval doesn't say main moved; the
     doc-coupled tests force tool-adding builds to touch the same two docs.
   - **Fix:** warn in the ship approval (main moved, other builds on this base, file
     overlap). Fix 4 carries the losers forward.
   - **Size:** S. By hand (`shipSummary`).
8. **Duplicate ship approvals for one build, and approvals left open after it ships or goes
   stale.**
   - **Cause:** the dedupe hash includes the pinned `__summary`, so the model's `code_ship`
     never matches the watcher's `{id, diff_hash}`; nothing closes a build's other
     approvals.
   - **Fix:** dedupe `code_ship` on `{id, diff_hash}` only, for example by leaving `__`-keys
     out of `askHash`, with a test through the real `needsApproval` path. When an outcome
     arrives, expire any open `code_ship` for that id, quietly.
   - **Size:** S. Self-editable (`src/agent/`).
9. **One build state machine with compare-and-set** (section 6).
   - **Cause:** state is spread across five files and kv keys, and each reader combines them
     differently.
   - **Fix:** a `builds` table, CAS transitions, every reader on it. This subsumes the reader
     part of fixes 3 and 6.
   - **Size:** M. Mostly self-editable; the `SelfEdit` class is by hand.
10. **Stale local `main` and branches in the builder clone** (symptom 4).
    - **Cause:** the builder never touches the local `main` or old `job-*` branches.
    - **Fix:** in `builder.sh`, delete the local `main` (`git branch -D main` after checking
      out the job branch). Prune `job-*` branches whose build is shipped, stale or over 30
      days old.
    - **Size:** XS. By hand.
11. **A build whose model run errors out is reported as "no change", with the error hidden**
    (#73, #74, #75; symptom 8).
    - **Cause:** `builder.sh` ignores `claude`'s exit status and `is_error` in `claude.json`,
      and writes `no_change` whenever there's no diff; `buildNotice` never shows the summary.
    - **Fix:** in `builder.sh`, when `claude` exits non-zero or `is_error` is true, write
      `failed` with stage `claude` and the error (first line of `.result`, or of `claude.err`)
      in an `error` field, and stop the run if it's a spend or rate limit, leaving the rest of
      the queue unbuilt so it builds once access is back. In `buildNotice`, a build failed at
      `claude` says "#73 … failed: API Error: 400 You have reached your specified API usage
      limits …" instead of "made no changes"; the review page shows the same line.
    - **Size:** S. By hand (`builder.sh`); `src/changes.ts` is self-editable, and the `error`
      field goes in `BuildResult` in `src/selfedit.ts`, by hand.
12. **Small ones:**
    - write the builder's first `result.json` with write-then-rename;
    - keep the queue file and kv record consistent (write kv first, or reconcile `queue/`
      against kv);
    - refuse a `next_id` whose `results/<id>` exists (it can follow a database restore);
    - send, then `markTold` (at-least-once, with the existing dedupe), and create the ship
      approval only once its message is out;
    - record an `interrupted` outcome for approvals left `done` with no result after a
      restart;
    - give the verify unit a per-attempt name and stop it if the shipper is stopped.
    - **Size:** XS–S each; mixed by hand and self-editable.

Until fixes 1, 2 and 4 are in, the cheapest workaround is yours: approve a ship only when
the builder is idle (the ops page shows it), and approve builds from one base one at a time,
asking for the rest to be rebuilt after each ship.
