# Fix plan (2026-11-28)

One ordered list of small, independent builds. It merges three sources:

- the code audit, [AUDIT.md](AUDIT.md), with each finding re-checked on main at `0b1951b` (its section 6);
- the approvals audit's fix list, [approvals-audit.md](approvals-audit.md) section 5 (items AP1 to AP11 below);
- the self-edit concurrency audit's fix list, `docs/concurrency-audit.md` on branch `job-69`, not on main (items C1 to C11 below).

Nothing on these lists is fixed yet, except D2 and the audit's own cleanups. Line numbers are as of `0b1951b`.

**Order.** The self-edit pipeline comes first, because every other build goes through it. Today a ship can kill a build, and a killed build hangs at "building". Builds from one base also refuse each other, which costs a full rebuild each time. Safety fixes come next, then the approval experience, then cleanups. Builds within a group can go in any order unless a build says otherwise.

**Who applies it.** Self-edits can't change `deploy/`, `scripts/`, `.github/`, `src/selfedit.ts` or `src/tools/selfedit.ts`. Builds marked **by hand** need you to apply them, or to let a builder write the diff for you to review and apply. Builds 1 to 4 are by hand. Until build 1 is in, the workaround from the concurrency audit stands: approve a ship only when the builder is idle (the ops page shows it), and approve builds from one base one at a time.

**Each build** has a scope, the files it touches, the risk of getting it wrong, the tests it adds, and what "done" looks like. No build changes how approvals are matched: codes stay checked in code, untrusted text stays wrapped, and nothing private leaves the server.

## Self-edit pipeline

### 1. A ship waits for running builds instead of killing them

- **Scope:** C1 and the first half of C2. Drop `Conflicts=` from both units. The shipper waits for the builder to go idle (poll `systemctl is-active mormo-builder`, with a cap of about 70 minutes, then gives up with status `failed` "builder busy") instead of `systemctl stop`. The builder gets `ExecCondition=` so it doesn't start while the shipper is active. The shipper starts the builder when it ends, so requests queued meanwhile aren't lost.
- **Files:** `deploy/selfedit/mormo-builder.service:4`, `deploy/selfedit/mormo-shipper.service:3`, `deploy/selfedit/shipper.sh:112`. **By hand.**
- **Risk:** low to medium. A ship now waits up to an hour behind a long build. If the wait has no cap, a hung builder blocks every ship. The cap and the "builder busy" outcome cover that.
- **Tests:** a shell test with a stub `systemctl`: the shipper never calls `stop mormo-builder`, it waits while the stub says active, and it gives up after the cap. Check the unit files have no `Conflicts=`. On the server: queue a build, approve an older ready build while the first one runs, and see the build finish and the ship run after it.
- **Done when:** a ship approved mid-build ships after the build finishes, and the build ends `ready` or `failed` on its own. `grep -n Conflicts deploy/selfedit/*.service` finds nothing.

### 2. Killed builds get marked failed

- **Scope:** the second half of C2, plus C6. When the builder starts, before taking new work, it marks any result still at `building` with no builder running as `failed`, stage `interrupted`. That's safe because the builder runs one at a time. `SelfEdit.jobs()` and `result()` report a timed-out build as `failed` (stage `timed_out`), so `code_changes` agrees with the pages. Mormo tells you "#64 was interrupted" as soon as it sees the change, and the timeout notice says "isn't responding" instead of "marked failed". This also clears #62, #64 and #72 on the first builder run.
- **Files:** `deploy/selfedit/builder.sh:106-111`, `src/selfedit.ts:171-177` (by hand); `src/changes.ts:225-238`, `src/main.ts:781-784` (self-editable, but they ship together). **By hand.**
- **Risk:** low. A build that is really still running must not be marked failed. The sweep runs only inside the builder unit, which can't overlap itself.
- **Tests:** `test/selfedit.test.ts`: a `building` result plus a `selfedit.timed_out.<id>` key reads as failed in `jobs()` and `result()`. `test/changes.test.ts`: the stage is "failed (interrupted)", and the notice wording. A shell test for the builder sweep on a temp results folder.
- **Done when:** #62, #64 and #72 show failed (interrupted) on the review page and in `code_changes`, and a build killed on purpose shows the same within a minute of the next builder start.

### 3. Parallel ships aren't refused with "main changed"

- **Scope:** C4 and C7. When main has moved, the shipper writes `stale`, not `failed`. Mormo then queues a no-model rebase build: cherry-pick onto the new main, rerun typecheck and tests, and if there are no conflicts, a new ship approval marked "rebased, no conflicts". This works like `code_revert`. The ship approval names other ready builds on the same base and any file overlap. Shipping again under the same approval when `git patch-id` matches is left for later.
- **Files:** `deploy/selfedit/shipper.sh:55`, `deploy/selfedit/builder.sh`, `src/selfedit.ts:231` (`shipSummary`), `src/tools/selfedit.ts`. **By hand.** Needs builds 1 and 2 first.
- **Risk:** medium. The rebased diff is a new diff, so it must get its own diff hash and its own approval. An old approval must never ship it. A conflict ends in `failed` with "needs a rebuild", never in a guess.
- **Tests:** a shell test in a temp git repo: two commits on one base, ship one, and the other gets `stale`. The rebase build then produces a new hash. In `test/selfedit.test.ts`, `shipSummary` names the builds that share the base.
- **Done when:** approving three builds from one base ships the first, and the other two come back as rebased approvals with no model rebuild. A conflicting pair says so plainly.

### 4. Ships leave a record, and a failed push isn't "shipped"

- **Scope:** C3 and C5. The shipper writes a `shipping` marker when it takes an approval, and keeps an attempt history instead of overwriting the outcome. At shipper start it reconciles: an approval in `approvals-done/` with no outcome, or a deploy that isn't on `origin/main`. A failed push gets status `deployed_not_pushed`. It retries first, and other ships wait until the push lands. Mormo flags a ship with no outcome after 15 minutes.
- **Files:** `deploy/selfedit/shipper.sh:107-108`, `deploy/selfedit/shipper.sh:115-123`, `src/selfedit.ts:19` (new statuses), `src/changes.ts` (stage text). **By hand.**
- **Risk:** medium. Reconcile must never ship anything; it only records. `refresh-src.sh` resets to `origin/main`, so it must skip while a push is pending, or the deploy is lost.
- **Tests:** shell tests on a temp jobs folder: a leftover approval with no outcome gets `interrupted`, and a stubbed failing push gets `deployed_not_pushed`. `test/changes.test.ts` covers the new stages.
- **Done when:** killing the shipper mid-ship leaves a visible "interrupted" outcome, and a push failure shows as "deployed, not pushed" until it lands.

### 5. One ship approval per build

- **Scope:** C8. Leave `__`-prefixed keys out of `askHash`, so the model's `code_ship` (with `__summary`) and the watcher's `{id, diff_hash}` dedupe. When a ship outcome arrives, quietly expire any open `code_ship` for that id. The `__summary` the owner sees stays pinned as it is now.
- **Files:** `src/agent/actions.ts:137-151`, `src/main.ts:786-798`. Self-editable.
- **Risk:** low. `askHash` is used for dedupe only, never for matching a code or the action hash, so approvals stay code-checked. Check that no other tool relies on a `__` key to tell two asks apart.
- **Tests:** in `test/approval.test.ts`, through the real `needsApproval` path: `code_ship` with and without `__summary` is one pending action, and an outcome expires the open one.
- **Done when:** a build that finishes while you've already asked to ship it gives one approval, not two.

### 6. Small pipeline fixes

- **Scope:** C10 and C11. The builder deletes its local `main` after checking out the job branch and prunes old `job-*` branches. Its first `result.json` is written with write-then-rename. It refuses a `next_id` whose results folder exists. The watcher sends first and then calls `markTold` (`src/main.ts:787`). The verify unit gets a per-attempt name (`deploy/selfedit/shipper.sh:81`).
- **Files:** `deploy/selfedit/builder.sh:111`, `deploy/selfedit/shipper.sh:81`, `src/selfedit.ts:104-106` (by hand); `src/main.ts:787` (self-editable). Split it into a by-hand part and a self-edit part if that's easier.
- **Risk:** low. Send-then-mark can repeat a notice after a crash. The existing dedupe covers the ship approval.
- **Tests:** shell tests for the branch cleanup and the `next_id` refusal. In `test/selfedit.test.ts`, a crash between send and mark resends the notice once.
- **Done when:** the builder clone has no stale `main`, and no notice is lost across a restart.

### 7. One build state machine

- **Scope:** C9. A `builds` table with compare-and-set transitions (queued, building, ready, failed, shipping, shipped, stale, ...). Every reader uses it: the review page, ops, status, activity and `code_changes`. This also folds in D4 (one job reader) and R4 (a corrupt row can't break a page).
- **Files:** `src/selfedit.ts` (by hand), `src/changes.ts`, `src/activity.ts:149`, `src/status-page.ts:36-42`, `src/db.ts`. Mostly self-editable.
- **Risk:** medium. It is a migration of live state. Keep the kv records readable until every reader has moved over.
- **Tests:** transition tests (CAS refuses a stale transition), a migration from kv fixtures, and a corrupt row that yields "unknown" instead of throwing.
- **Done when:** every page and `code_changes` show the same stage for every build.

## Safety

### 8. Only the owner can kill the bot or touch tasks

- **Scope:** A1 and A8. `bot_control kill` either needs approval outside owner turns or becomes owner-only. `share_delete`, `task_cancel`, `task_memory` and `reminder_cancel` become owner-only. `task_memory` is limited to the running task.
- **Files:** `src/tools/bot.ts:42`, `src/tools/bot.ts:80-81`, `src/tools/index.ts:80-89`, `src/tools/tasks.ts:180-202`.
- **Risk:** low. The stop button must still work from your own message, without a code.
- **Tests:** in `test/bot.test.ts` and `test/tasks.test.ts`: from an event or task turn these tools refuse; from an owner turn they run.
- **Done when:** injected text in a task or event turn can't sell the bot's ETH or rewrite a task.

### 9. The public-only fetcher can't reach local addresses

- **Scope:** A2. Parse IPv4-mapped and hex-mapped IPv6, block NAT64 and 6to4 ranges, and connect to the address that was checked, so DNS rebinding can't swap it.
- **Files:** `src/net.ts:14-29`.
- **Risk:** low to medium. Too strict blocks real feeds; too loose leaves the hole. Pinning the IP must keep TLS checking the host name.
- **Tests:** `test/net.test.ts` (new) with a table: `[::ffff:127.0.0.1]`, `::ffff:7f00:1`, `64:ff9b::a00:1`, `2002:7f00:1::` are blocked, and a public v4/v6 address is allowed. A resolver stub that answers public then private gets refused.
- **Done when:** every address in the table is refused, and the news feeds still load.

### 10. Untrusted text is always wrapped, and the wrapper can't be escaped

- **Scope:** A3, A4 and L1. One `escapeUntrusted()` with `/<\s*\/?\s*untrusted/gi`, used by `untrusted()`, triage, follow-ups, the scheduler and the legal check's `<data>`. `record`/`recordEvent` wrap mail- and invite-derived fields. The legal reason is wrapped in the tool error.
- **Files:** `src/tools/types.ts:146`, `src/tools/index.ts:193`, `src/proactive/triage.ts:48`, `src/proactive/followups.ts:148`, `src/proactive/scheduler.ts:57`, `src/agent/legal.ts:139`, `src/alerts/alerts.ts:126`, `src/agent/agent.ts:254`, `src/agent/agent.ts:507`.
- **Risk:** low. Double-wrapping is harmless; a missed caller is the risk, so grep for every `replaceAll("</untrusted>"`.
- **Tests:** in `test/core.test.ts`, `</UNTRUSTED >`, `< /untrusted>` and `</data >` are all neutralised, and an alert built from crafted mail reaches the conversation wrapped.
- **Done when:** no exact-match escapes are left in `src/`, and every mail-derived event is wrapped.

### 11. The private-host check covers every private route

- **Scope:** R2, V1 and R11. Run `privateRequest` in `Pages.start` for every private route, the built-ins included, instead of route by route. `vault_share_link` gets a short-lived signature (minutes). `/status` goes behind the host check, or loses its private fields.
- **Files:** `src/pages.ts:161-266`, `src/ops.ts:39`, `src/vaultshare.ts:195-196`, `src/tools/portal.ts:44-54`, `src/main.ts:112-126`.
- **Risk:** medium. A route left out stays open, and a wrong check locks you out of your own pages. The public status site and `/healthz` must stay reachable for the shipper (`deploy/selfedit/shipper.sh:35` probes `/healthz`).
- **Tests:** in `test/app.test.ts` or a new `test/pages.test.ts`: every private route refuses a Cloudflare-forwarded request, `/healthz` still answers, and an expired vault share link is refused.
- **Done when:** a test lists every route `Pages` serves, and each one is either checked or named as public on purpose.

### 12. The status page can't overwrite or break on owner data

- **Scope:** R1, R4 and R7. Reserve the "status" site name, or refuse to replace an `index.html` without `MARKER`. Add one safe self-edit meta reader (until build 7 replaces it). Escape `state`, `status` and `mode`.
- **Files:** `src/status-page.ts:42`, `src/status-page.ts:83-131`, `src/sites.ts:29`, `src/activity.ts:149`.
- **Risk:** low.
- **Tests:** in `test/status-page.test.ts`: an owner site called "status" survives a write, a corrupt `selfedit.job.*` row doesn't throw, and a `<` in a state is escaped. These close three of the audit's test gaps.
- **Done when:** the three tests pass, and the status page renders with a corrupt row present.

### 13. The ops page shows no content, and approval previews don't pile up

- **Scope:** R3 and P1. `scrub` recent approvals, show only reminder times, and make the header comment true. Delete a `/p/` approval preview when its action is handled or expires.
- **Files:** `src/ops.ts:22-24`, `src/ops.ts:454-462`, `src/tools/types.ts:133-135`, `src/pages.ts:100-104`, `src/agent/agent.ts`.
- **Risk:** low. Don't delete the preview before the owner has decided; delete it only on outcome or expiry.
- **Tests:** in `test/ops.test.ts`, an email address in a recent approval isn't shown. In `test/approval.test.ts`, the preview page is gone after the action runs.
- **Done when:** the ops page shows no addresses or reminder text, and the pages folder holds no preview of a handled approval.

### 14. File modes, downloads and the link key

- **Scope:** R6, R8, R9 and V2. `chmod` existing secret folders. Write the link key with `{flag: "wx", mode: 0o600}`. Force downloads for dash uploads outside an allow-list and for SVG on `/f/`.
- **Files:** `src/pages.ts:86-88`, `src/pages.ts:21`, `src/pages.ts:238-240`, `src/dash.ts:121`, `src/dash.ts:237`, `src/vaultshare.ts:182-183`.
- **Risk:** low. An SVG download instead of a preview is a visible change; check that the chart links you use still look right.
- **Tests:** a temp folder at mode 755 ends at 700, a `text/html` upload is served as an attachment, and an SVG gets `Content-Disposition: attachment`.
- **Done when:** the four tests pass.

### 15. Approval and signer correctness

- **Scope:** A5, A6 and A9. `safe` uses the token address from `build()`, not a second ENS lookup. The signer decrypts before setting the one-time export flag. Actions get an `executing` status, so a failure is audited once, as failed.
- **Files:** `src/tools/safe.ts:101`, `src/bot/signer.ts:310-319`, `src/agent/actions.ts:329-340`, `src/agent/agent.ts:631-633`.
- **Risk:** medium. The signer is security-critical, so keep this diff to the order of two statements. `executing` must not let an action run twice.
- **Tests:** in `test/bot.test.ts`, a failed decrypt leaves export possible. In `test/approval.test.ts`, a throwing tool is audited once, as failed, and can't be re-run. A repointed ENS name doesn't change the token.
- **Done when:** the three tests pass, with no other change in `signer.ts`.

### 16. Alerts and channels don't fail silently

- **Scope:** A10, A11 and A15. Add a Signal RPC timeout and a `res.ok` check. Count failures in markets, flight day and invites, and raise a "stale" alert after N failures in a row. A missing systemd credential fails at start instead of making a new key.
- **Files:** `src/channels/signal.ts:138-147`, `src/alerts/markets.ts:132`, `src/proactive/flightday.ts:142`, `src/proactive/invites.ts:110`, `src/secrets.ts:77-81`.
- **Risk:** low to medium. Failing at start on a missing credential is right, but it needs a clear log line and a check that `deploy/mormo.service` passes the credential.
- **Tests:** a hung RPC stub times out; three failed market fetches raise one stale alert; no credential throws.
- **Done when:** the three tests pass.

## Approvals

### 17. Prompt and approval docs match the code

- **Scope:** AP9 and A12. Rule 2 gets the public-page and owner-calendar exceptions from `0b1951b`. The bare-yes sentence in `docs/approvals.md` is corrected. The prompt stops promising wrapped web results and the advisor, and stops naming `book_on_airline` as a tool. The "Standard = Sonnet" comments are made true, or `model` defaults to Sonnet. You decide the prompt wording; the build drafts it.
- **Files:** `src/agent/prompt.ts:24-76`, `docs/approvals.md:17`, `src/config.ts:87-94`, `src/agent/mode.ts:5`, `src/tools/mode.ts:15`.
- **Risk:** medium. Prompt changes shift behaviour, so run the eval suite.
- **Tests:** an offline check that every tool name the prompt mentions is registered (closes an audit test gap), and `test/approvals-doc.test.ts` updated.
- **Done when:** evals pass, and the prompt names no tool or behaviour the code doesn't have.

### 18. A bare "yes" gets "which one?", and replies say what happened

- **Scope:** AP1, AP3 and AP4. A code-less yes while approvals are open gets an immediate reply listing the open codes. The batch number appears in approval messages and code replies. An answered or expired code says so ("KPA3 (#14) was already approved at 14:02"). Events (without codes) tell the model what happened.
- **Files:** `src/main.ts:549-578`, `src/agent/actions.ts:91-121`, `src/agent/agent.ts:46`, `src/agent/agent.ts:644`.
- **Risk:** low. Nothing approves without a code, and the widened yes-words only trigger the question. The model still never sees a code.
- **Tests:** `test/approvals-audit.test.ts` pins the current behaviour; update it together with this build. "do it" gets the list, "ok xyjx" after "xjyx" worked says it was done, and the batch number is in the message.
- **Done when:** the approvals audit's traces 2.2, 2.3 and 2.4 behave as the fix list says.

### 19. Open approvals stay visible

- **Scope:** AP2 and AP11. Add a "Still open: N" line after answering one approval while others are open. The expiry notice reads "⌛ Expired" and names the batch. Remove the unused `Actions.resolve`. Tie the bare-yes rule to the last approval message, not `lastOutbound`.
- **Files:** `src/agent/agent.ts:619-627`, `src/agent/agent.ts:664-668`, `src/agent/actions.ts:316-317`, `src/main.ts:521-559`.
- **Risk:** low. The bare-yes rule must stay strict: one single-item batch, recent, and no other approval sent since.
- **Tests:** an alert sent between the approval and "yes" doesn't change what "yes" means, and the "Still open" line lists the rest.
- **Done when:** both tests pass.

### 20. Ready-to-ship list instead of unattended ship approvals

- **Scope:** AP5 and AP8. Ready builds go on a list in the app's work section, and the ship approval is made when you ask, with a 30-minute TTL. `code_change_request` gets a longer TTL. `code_changes` returns `stage`, not the raw status.
- **Files:** `src/main.ts:786-798`, `src/agent/actions.ts:19`, `src/app.ts`, `src/changes.ts:104`; `src/tools/selfedit.ts:50-53` **by hand**.
- **Risk:** medium. It changes how ships are asked for. Builds 1 to 5 should be in first, so the list is accurate.
- **Tests:** a finished build makes no approval but shows on the list, and `code_changes` returns "shipped" only when the stage is shipped.
- **Done when:** no ship approval expires while you're away, and the model stops misreporting ship status.

### 21. Shorter approval messages, full payload on a private page

- **Scope:** AP6 and P2. Cap each item at about 400 characters and 6 lines in Signal. Link the full stored action and its hash on a tailnet page, escaped. Send all three hand-built notices through `approvalMessage()`.
- **Files:** `src/agent/approval.ts:7`, `src/agent/approval.ts:119-122`, `src/agent/agent.ts:46`, `src/main.ts:355-359`, `src/main.ts:797`.
- **Risk:** medium. The page must show exactly the input the hash covers, so approving still means approving what was shown.
- **Tests:** a long self-edit brief is clipped in the message, the page shows the full input and the matching hash, and the withdrawal approval shows an "Action" line.
- **Done when:** no approval message is over the cap, and every approval has a hash line.

### 22. Unrelated eval failures don't force a rebuild

- **Scope:** AP7. Rerun failing eval scenarios once. Add a new `ready_evals_failed` status that can ship with a warning naming the failures.
- **Files:** `deploy/selfedit/builder.sh:89`, `deploy/selfedit/shipper.sh:47`, `src/selfedit.ts:183` (all **by hand**); `src/changes.ts`.
- **Risk:** medium. Typecheck and tests must still be required. Only evals can be overridden, and only by you.
- **Tests:** a shell test: a failing-then-passing eval gives `ready`, and a failing eval gives `ready_evals_failed`. The ship summary names the scenarios.
- **Done when:** a flaky eval no longer costs a rebuild.

### 23. Fewer separate codes

- **Scope:** AP10. Re-issue the open batch with new items instead of opening a second one. Do this last among the approval builds.
- **Files:** `src/agent/agent.ts:529-535`, `src/agent/actions.ts:197-215`.
- **Risk:** medium. A re-issued code must invalidate the old one atomically.
- **Tests:** two turns' approvals end in one open code, and the old code says "replaced by …".
- **Done when:** you rarely have more than one code open.

## Cleanups

These change no behaviour. Each is a separate small build, in this order, after the ones above.

### 24. One helper per job

- **Scope:** D3, D5, D6, D7, D8, D11, A13, plus the `json()`/`readBody()`, error-to-string and fetch-with-timeout copies. One helper at a time, each its own build if it touches more than four files.
- **Files:** `src/time.ts`, `src/pages.ts`, `src/render.ts:14`, `src/status-page.ts:32`, `src/status-page.ts:79`, `src/ops.ts:164`, `src/activity.ts:129`, `src/changes.ts:33`, `src/agent/session.ts:100`.
- **Risk:** low. D3's zero case changes behaviour if done carelessly; decide it explicitly.
- **Tests:** the existing page tests pass unchanged, plus a unit test per new helper.
- **Done when:** `grep` finds one copy of each.

### 25. One page shell

- **Scope:** the rest of D1. Reports and home move to the design-system `ui.page()` (done), then the status page, the secrets page, vault share and the bot pages.
- **Files:** `src/reports.ts:111`, `src/reports.ts:134`, `src/report-template.ts:245`, `src/status-page.ts:88`, `src/secrets.ts:104`, `src/vaultshare.ts:479`, `src/bot/web.ts:76`.
- **Risk:** low. Visible, so check each page by eye.
- **Tests:** `test/design-system.test.ts` lists every page and checks it uses the shared shell.
- **Done when:** no page builds its own `<html>`.

### 26. Names, dead code, comments and small bugs

- **Scope:** D9, D10, D12, N1 to N6, X5, X6 (without `listReports` and `summarize`), A14, the dead code and wrong comments in AUDIT.md section 4, `doc_create`'s "rewrite" message, and the shadowing in `charts.ts`.
- **Files:** `src/tools/docs.ts:33-36`, `src/charts.ts:62`, `src/apihealth.ts:34`, `src/fleet.ts:46`, `src/usage.ts:8-23`, `src/agent/agent.ts:97`, and others listed in AUDIT.md section 6.
- **Risk:** low.
- **Tests:** a `doc_create` commit-message test, and `__*` fields absent from the tool schemas the model sees.
- **Done when:** AUDIT.md section 6 has no open N or X rows.

### 27. Split the large files

- **Scope:** `src/tools/index.ts` by area, `src/main.ts` wiring, and `src/proactive/scheduler.ts` by job family. One file per build, with no renames.
- **Files:** `src/tools/index.ts` (1,124 lines), `src/main.ts` (859), `src/proactive/scheduler.ts` (691).
- **Risk:** low, but the diffs are large. Do them after everything else, so they don't make the other builds go stale.
- **Tests:** existing tests unchanged, and the tool list identical before and after.
- **Done when:** no file in `src/` is over 600 lines, except `src/bot/bot.ts`.

### 28. Reviews (report only)

- **Scope:** a security review of approvals, `src/bot/signer.ts`, `src/bot/passkey.ts`, backups (A7) and permissions. A prompt consistency review after build 17.
- **Files:** a new doc only.
- **Risk:** none.
- **Tests:** a docs test for its links.
- **Done when:** the report is in `docs/`, with its own ranked fix list.
