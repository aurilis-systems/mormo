# Mormo code audit, phase 1 (2026-11-27, re-checked after #36 to #38 and on 2026-11-28)

## Summary for the owner (one page)

**Overall:** Mormo works, and all 240 tests pass. I found no security hole that can be exploited directly. The fast self-edits (#18 to #34) left behind three kinds of mess. The three changes since (#36 short approval summaries, #37 the legal check, #38 vault shares for bort) fixed none of the findings below and broke none; they add a few small ones, in section 5.

- **The same thing built several times.** There are eight separate page layouts, each with its own copy of the colours and styles. There are four copies of the helper that converts timestamps, three copies of the HTML-escaping helper, and three copies of the archive paging logic. When one copy gets fixed, the others don't.
- **Leftovers.** The briefs archive still uses its own older layout, even though "one consistent report page layout" moved the reports pages onto a shared one. One backup helper was never called by anything.
- **Four issues to fix first.** These carry real risk:
  1. `bot_control kill` sells the bot's ETH to USDC. It needs no approval and is not restricted to the owner, so injected text in a task or event turn could trigger it.
  2. The public-only web fetcher, used for news feeds, can be tricked into reaching local or tailnet addresses with an address like `[::ffff:127.0.0.1]`.
  3. Some mail and invite text reaches the model without its "untrusted" wrapper. This text arrives through alerts, invites, follow-ups and bookings.
  4. The wrapper itself can be escaped with `</UNTRUSTED>`.
- **Smaller risky spots.** None of them is urgent.
  1. The public status page can silently overwrite an owner site named "status".
  2. The extra "is this request really private" check protects only the ops page, not the other private pages (reports, briefs, activity, changes).
  3. The ops page shows recent approval summaries, which can contain email addresses, even though its own comment says it never shows content.
  4. Signed private links never expire. The `/home` link opens every report and brief.
  5. One damaged self-edit record would make the status page fail every minute.
  6. New with #38: the vault share page's link never expires either, and the private-host check doesn't cover it. Whoever holds the link can't read a share, but can send bort a share that looks like yours, revoke yours and read the log.
  7. New with #36: an email approval now leaves a private "full text" page whenever the body is over 300 characters. Those pages are never deleted, so full email texts pile up on the server.
  8. New with #37: the legal check's one-line reason comes from a model that read the email or web text. It is shown to you and given back to Mormo without the "untrusted" wrapper, so crafted mail could put a line of its own there.

**What this change did:** it made only cleanups that cannot change behaviour:

- removed one unused function and some unused imports;
- removed one unused local variable;
- merged two imports from the same file into one.

It did not touch any prompt, tool name, approval, signer, self-edit or deploy code.

**Status on 2026-11-28:** every finding was checked again against main at `0b1951b` (section 6). Apart from the four cleanups above, only D2 is fixed (the briefs archive moved to the new design system). D1, D6, A12 and N6 are partly fixed. Nothing is obsolete, and everything else is still open, including the four issues to fix first. Some duplicates have grown since.

**What comes next:** [fix-plan.md](fix-plan.md). It replaces the refactor plan in section 3 and merges in the fix lists from the approvals audit ([approvals-audit.md](approvals-audit.md)) and the self-edit concurrency audit (branch `job-69`, not on main). Self-edit pipeline and safety fixes come first.

**How complete this is:** every module was read. Every "unused" claim was checked against `src/` and `test/`, again after #36 to #38. Two exceptions: `liteapi.ts` and `serpapi.ts` were only partly read, and the full #31 rebuild diff was not reviewed. The #36, #37 and #38 diffs were read in full. Section 4 lists the high-risk findings from the agent, tools, bot and scheduler; section 5 the re-check. The Signal side has its own write-up in `docs/SIGNAL.md`.

---

## 1. Module map and data flow

**Core loop.** `src/main.ts` wires everything up. Messages come in from a channel (`src/channels/signal.ts`, `imessage.ts` via `src/relay/*`, `console.ts`, combined by `multi.ts`). They go to the agent (`src/agent/agent.ts`), which has a system prompt (`prompt.ts`), session history (`session.ts`), a model mode (`mode.ts`), voice notes (`voice.ts`) and attachments (`attachments.ts`). The agent calls tools that are registered in `src/tools/index.ts`, with types and approval metadata in `src/tools/types.ts`. Approvals are handled and recorded through `src/agent/actions.ts` and `src/activity.ts` (table `activity`). The text the owner reads in an approval is shortened by `src/agent/approval.ts`, which also stores a hash of the action and shows its first 12 characters (#36). Before a tool that acts in the world runs or asks, and before an owner message that trips a keyword screen reaches the model, `src/agent/legal.ts` makes its own model call with a fixed rubric (table `legal_checks`, #37). Replies go back to the same channel.

**Storage.** `src/db.ts` holds SQLite (`mormo.db`): the `kv` table plus schemas owned by individual modules, with columns added by `addColumn`. `src/vault.ts` is a git-backed notes vault. `src/secrets.ts` and `src/secret-set.ts` hold owner-only values the model never sees. Vault shares keep only ciphertext, in their own `vaultshare/shares.db`, outside `mormo.db` and the backup. `src/config.ts` reads `config.toml` (example in `config.example.toml`).

**Scheduler.** `src/proactive/scheduler.ts` runs the timed jobs:

- briefs, triage (`triage.ts`), follow-ups, invites, bookings, flight day, standing tasks (`tasks.ts`);
- alerts (`src/alerts/*`: wallets, markets, health);
- fleet probes (`src/fleet.ts`, table `fleet_checks`);
- backups (`src/backup.ts`: tar + age to GCS);
- share sweeps (`src/share.ts`);
- Anthropic outage recovery (`src/apihealth.ts`, table `api_queue`).

**Bot.** The `src/bot/*` modules:

- `bot.ts`, `strategy.ts` and `runtime.ts`: trading logic;
- `signer.ts`: key handling, security-critical;
- `passkey.ts` and `web.ts`: owner passkey approval pages;
- `live.ts`: the live view;
- `qr.ts`: QR codes.

**Private web (tailnet).** `src/pages.ts` is the one HTTP server. It runs a tailnet peer check, then the portal guard (`src/portal.ts`), then routes:

| Route | Served by | Access |
|---|---|---|
| `/reports`, `/home` | `src/reports.ts` with `src/report-template.ts` | signed link |
| `/briefs` | `src/briefs.ts` | signed link |
| `/ops` | `src/ops.ts` | signed link or portal session, plus `privateRequest` |
| `/activity` | `src/activity.ts` | signed link |
| `/changes` | `src/changes.ts` (self-edit review) | signed link |
| `/vault-share/` | `src/vaultshare.ts` (owner page) | signed link |
| `/portal/vault/` | `src/vaultshare.ts` (bort's side) | portal passkey session |
| `/dash/*` | `src/dash.ts` | ECDSA-signed requests |
| `/v/` | vault view | signed link |
| `/f/`, `/p/` | files and pages | unguessable slugs |
| `/status` | JSON status | none (tailnet only) |

**Public web.**

- `src/share.ts` publishes pages to GCS.
- `src/sites.ts` manages static sites, on preview (tailnet) and public (Cloudflare).
- `src/status-page.ts` writes the public `status` site every minute from `kv selfedit.job.*` and `fleet_checks`.

**Helpers.**

- `src/charts.ts` and `src/render.ts`: ASCII and SVG printouts (rendered to PNG with `rsvg-convert`);
- `src/icons.ts`: logo files;
- `src/live.ts`: in-memory job board;
- `src/usage.ts`: Claude cost, table `usage`;
- `src/time.ts`, `src/log.ts`, `src/net.ts`.

**Self-edit.** `src/selfedit.ts` and `src/tools/selfedit.ts`. These are out of scope for changes. They are listed here only because `changes.ts`, `activity.ts` and `status-page.ts` read their `kv` records.

## 2. Findings

Severity: **H** = fix soon, **M** = fix in the refactor, **L** = tidy-up.

### Risky spots

| # | Sev | Where | Finding | Proposed fix |
|---|---|---|---|---|
| R1 | M | `src/status-page.ts` (`writeStatusPage`), `src/sites.ts` (`SITE_NAME`) | The status job swaps over `<sites>/public/status` without checking `MARKER`; only removal checks it. An owner site called "status" is replaced within a minute, and `site_list`/`site_delete` treat the status site as an owner site. | Reserve the name "status" in `Sites.name()`, or refuse to overwrite an `index.html` that lacks `MARKER`. Add a test. |
| R2 | M | `src/ops.ts` (`privateRequest`), `src/pages.ts` (`Pages.start`) | The Host/Cloudflare-header check guards only `/ops`. `/reports`, `/briefs`, `/activity`, `/changes`, `/vault-share/`, `/portal/vault/`, `/v/`, `/p/`, `/f/` and `/status` have only the peer check. | Run `privateRequest` in `Pages.start` for every private route. |
| R3 | M | `src/ops.ts` (recent approvals, reminders) | The header comment says "never content", but recent approval summaries are shown unscrubbed and can contain email addresses. Reminder text is also shown. Pending approvals are scrubbed. | Apply `scrub` to recent approvals. Either show only reminder times, or correct the comment. |
| R4 | M | `src/status-page.ts`, `src/activity.ts` (self-edit meta parsing) | `JSON.parse` of `selfedit.job.*` has no try. One corrupt row makes the status page throw every minute, and makes the activity backfill fail on every start. `Changes.meta` already catches this. | Add one shared safe `meta()` reader and use it in all three places. |
| R5 | L/M | `src/pages.ts` (link signing) | Signed links never expire, and the `/home` link embeds links to every report and brief. Since #38 that includes the `/vault-share/` owner page (see V1). The only way to revoke them is to rotate `secrets/link-key`, which breaks every link. | Document this. Consider adding expiry to the archive and home signatures. |
| R6 | L | `src/pages.ts` (link-key setup) | `mkdirSync({mode:0o700})` doesn't fix the mode of a directory that already exists. The key is written with an exists-then-write race. | `writeFileSync(..., {flag:"wx", mode:0o600})`, plus `chmodSync` on the directory. |
| R7 | L | `src/status-page.ts` | `b.state`, `e.status` and `d.mode` are put into the public page unescaped. They are enums today. | Escape them anyway. |
| R8 | L | `src/dash.ts` (`/dash/file`) | The MIME type comes from the uploader, so `text/html` is possible. Only the CSP protects against scripts. | Force `Content-Disposition: attachment` for types not on the allow-list. |
| R9 | L | `src/pages.ts` (`/f/` SVG) | SVG is served inline on the private origin, which relies on the CSP. | Serve SVG as a download. |
| R10 | L | `src/portal.ts` | A third party's name and email are hard-coded in source. | Move them to config. |
| R11 | L | `src/pages.ts` (`/status`) | The JSON is open to any tailnet peer (portal guests are blocked). | Confirm it has no private fields, or put it behind the dash token. |

**Checked and fine:**

- path traversal: `/f/` slug regex plus `safeFileName`, the dash id regex, digit-only `/changes` ids, `SITE_PATH`, signed vault paths;
- HTML escaping in the report, activity, changes and ops pages;
- brief HTML: CSP plus `stripActiveTags`;
- site permissions: `swapIn` sets 750/640;
- backup: 0700 temp directory, age-encrypted before upload.

Approvals, the signer and the self-edit pipeline were not changed and need their own review step (plan step 17).

### Duplicated code

| # | Sev | Where | Proposed fix |
|---|---|---|---|
| D1 | M | Eight page shells, each with its own CSS: `pages.ts` `renderPage`, `report-template.ts`, `briefs.ts`, `activity.ts`, `changes.ts`, `ops.ts` (twice), `status-page.ts`. The activity, changes and ops pages repeat the same palette and pill colours. | One `htmlShell({title, css, head})` and one shared tool-page CSS. |
| D2 | M | The briefs archive still uses its own older "warm paper" layout, a leftover from the move to one consistent layout. Reports and home already use `renderTemplate`. | Render the briefs archive with `renderTemplate`. |
| D3 | M | Seconds-or-milliseconds helpers: `ops.ts` `msOf`, `status-page.ts` `ms` (treats 0 as missing), `activity.ts` `ms`, `changes.ts` `ms`. | One `toMs()` in `time.ts`. Decide the zero case explicitly. |
| D4 | M | The self-edit job listing query and `.slice(13)` is repeated in `status-page.ts`, `activity.ts` and `changes.ts`. | `SelfEdit.jobIds()` / `meta(id)`, or a read-only helper next to `changes.ts` so `selfedit.ts` stays untouched. |
| D5 | M | Archive paging is repeated in `briefs.ts`, `reports.ts` and `activity.ts`: the page parse, pager markup, `viewHref` and `KIND_LABEL`. | `parsePage()` and `pager()` helpers. |
| D6 | L | HTML escaping: `pages.ts` `escapeHtml`, `status-page.ts` `esc`, `render.ts` `esc`, plus wrappers in `ops.ts` and `report-template.ts`. | Import `escapeHtml` everywhere. |
| D7 | L | `briefsRoute` and `reportsRoute` are near copies. | One `signedHtmlRoute()` helper. |
| D8 | L | `type Signer = Pick<Pages,…>` is declared three times (`reports.ts`, `briefs.ts`, `activity.ts`). | Export it once from `pages.ts`. |
| D9 | L | `share.ts` re-implements `safeFileName`, and keeps its own MIME table next to `pages.ts` `FILE_TYPES` and `dash.ts` `MIME`. | Use `safeFileName` and `FILE_TYPES` minus a denylist. |
| D10 | L | Base URL trimming and `randomBytes(16)` slugs are repeated in `pages.ts`, `portal.ts` and `share.ts`. | `joinUrl()` and `newSlug()`. |
| D11 | L | `pages.ts` `sign` and `signPath` differ only in prefix. The constant-time compare is repeated three times. | `hmac(prefix, s)` and `safeEq()`. |
| D12 | L | Forwarded-IP parsing is in both `ops.ts` and `portal.ts`. The GCS client is in both `share.ts` and `backup.ts`. Staging directories are in both `status-page.ts` and `Sites.stage`. One-line clipping is in `reports.ts`, `activity.ts`, `ops.ts`, `briefs.ts` and, since #36, `agent/approval.ts` (`clip`). | Shared helpers, one at a time. |

### Dead or unused code

| # | Sev | Where | Status |
|---|---|---|---|
| X1 | L | `backup.ts` `dbBytes`: never called | **Removed in this change** |
| X2 | L | `backup.ts`: unused `readFileSync`/`statSync` imports | **Removed** |
| X3 | L | `usage.ts` `costSummary`: unused local `pad` | **Removed** |
| X4 | L | `status-page.ts`: two imports from `./fleet.js` | **Merged** |
| X5 | L | `Portal.history()`: used only by a test | Keep as a test helper, or expose it through a tool. |
| X6 | L | Exports used only inside their own file. `ops.ts`: `OPS_REFRESH_S`, `renderOps`, `renderGuestOps`. `reports.ts`: `listReports`, `countReports`, `reportPage`, `reportsArchivePage`, `homePage`, `REPORTS_PAGE_SIZE`. `briefs.ts`: `briefPage`, `parseArchiveView`, `archivePage`. `report-template.ts`: `chartSvg`. `activity.ts`: `summarize`, `linksFor`, `activityTypes`, `OUTCOMES`, `PAGE_SIZE`, `parseView`, `viewQuery`, `activityPage`. `changes.ts`: `stageOf`, `testsText`, `evalsText`. `portal.ts`: `portalUser`, `SESSION_COOKIE`, `PORTAL_PATHS`. `status-page.ts`: `buildRows`, `envRows`, `STATUS_SITE`. `pages.ts`: `FILE_TYPES`, `safeFileName`. `fleet.ts`: `httpsProbe`, `LIMITS`. | Drop `export` when each file is next touched. Left as they are now, to keep this diff small. |

### Small bugs found (not fixed: they would change behaviour)

- `tools/docs.ts` `doc_create` checks `exists && overwrite` after the write, so the commit message says "rewrite" for a brand-new file whenever `overwrite` is true. Fix: compute `existed` before writing.
- `charts.ts`: a loop variable `y` shadows the function `y()`. It works, but it is fragile. Rename the function.

### Naming and error handling

| # | Sev | Where | Proposed fix |
|---|---|---|---|
| N1 | M | `Outage` is `{from,to}` in `apihealth.ts` but `{start,end}` in `fleet.ts`. Both files export `LIMITS`. | `ApiOutage`/`FleetOutage`, `API_LIMITS`/`FLEET_LIMITS`. |
| N2 | L | `briefs.archiveLink` is imported as `briefsArchiveLink`. Page-size constants have three different names. `status-page.ts` exports generic `render`/`collect`. | Rename consistently. |
| N3 | L | `details` vs `detail`, `dur` vs `span`, and `Section` (report) vs `Section<T>` (ops). | Pick one name per concept. |
| N4 | L | `Share.sweep` swallows errors without logging. `fleet.ts` `readHost` has empty catches. | `log.warn`. |
| N5 | L | `usage.task_id` is added by `db.ts` `addColumn` but missing from `USAGE_SCHEMA`. | Add it to the schema. |
| N6 | L | Tool helper naming is mixed: `portal(ctx)` vs `sitesOf`/`vaultOf`; `SITE_TOOLS` has no `ToolDef[]` type. | Align the names. |

### Oversized files and functions

| Where | Size | Split |
|---|---|---|
| `src/tools/index.ts` | 960 lines | Move the remaining inline tools into `src/tools/<area>.ts`, as was already done for sites, briefs and others. |
| `src/main.ts` | 789 lines | Move route wiring, scheduler wiring and channel setup into their own modules. |
| `src/proactive/scheduler.ts` | 691 lines | One file per job family. |
| `src/bot/bot.ts` | 638 lines | Separate the strategy loop from order handling. Needs its own careful review first. |
| `Pages.start` | about 105 lines | Built-in paths as route entries. |
| `renderOps` | about 113 lines | One function per section. |
| `costSummary` | about 90 lines | Split bucketing, projection and history. |

### Prompts (`src/agent/prompt.ts`)

This change did not modify the prompts. A focused read to compare the prompts against the tool list and the approval rules is plan step 18. That step only reports contradictions; the owner decides any prompt change.

### Test gaps

- There is no test that the status job leaves a non-Mormo "status" site alone (R1).
- There is no test of `privateRequest` on routes other than `/ops` (R2).
- There is no test with a corrupt `selfedit.job.*` row (R4).
- The `doc_create` commit message for a new file is untested.
- Evals make real Claude calls, so they run only in the build pipeline. There is no offline check that the prompt mentions only registered tool names.

### Leftovers from the failed builds #23 to #31

- The briefs archive layout was left on the old style when reports moved to the shared template (D2).
- The ops page has two document shells (D1). This is likely from the #31 rebuild, which redid bot, ops and portal together.
- The status-page rebuild (#29) brought its own `esc`, `ms` and staging copies (D3, D6, D12) instead of reusing the existing helpers.

## 3. Refactor plan (small, independent steps)

Superseded by [fix-plan.md](fix-plan.md), which keeps these steps but orders them after the self-edit pipeline and approval fixes. Kept here as written on 2026-11-27.

Each step is one self-edit, with tests added first. Do A1–A4 before everything else; then A5–A11, A13–A15 and P1. A12 is for the owner to decide. Findings from sections 4 and 5 are folded into the steps where they fit.

1. R1: reserve the "status" site name / check `MARKER` before overwriting.
2. R4 + D4: one safe self-edit-meta reader used by the status, activity and changes pages.
3. R3: scrub recent approvals on ops; fix the ops header comment.
4. R2 + V1: apply `privateRequest` to every private route, the vault share routes included; a short-lived link from `vault_share_link`.
5. R6–R9 + V2: link-key and vault share file modes, escaping on the public status page, dash/SVG downloads.
6. D6: one `escapeHtml`.
7. D3: one `toMs()`.
8. D8 + D7: shared `Signer` type and `signedHtmlRoute()`.
9. D5: `parsePage()`/`pager()`.
10. D2: briefs archive on `renderTemplate`.
11. D1: shared tool-page shell and CSS for activity, changes and ops.
12. D9–D12, N1–N6, X6, P2: helper merges, renames, dropping exports, one approval notice helper.
13. Fix `doc_create` "rewrite" message and the `charts.ts` shadowing.
14. Split `src/tools/index.ts` by area (no tool renames).
15. Split `src/main.ts` wiring.
16. Split `src/proactive/scheduler.ts` by job family.
17. A dedicated security review of approvals, `bot/signer.ts`, `bot/passkey.ts` and umask/permission handling. Report only.
18. A prompt consistency review of `src/agent/prompt.ts` against tools and code. Report only; the owner decides on changes.

A4 and L1 go together (one `escapeUntrusted()` for both wrappers, and the legal reason wrapped). The Signal fix list in `docs/SIGNAL.md` is separate and ranked on its own.

## 4. Agent, tools, bot and scheduler findings

| # | Sev | Where | Finding | Proposed fix |
|---|---|---|---|---|
| A1 | H | `src/tools/bot.ts` (`bot_control`), `src/agent/agent.ts` `runTool` | `kill` (cancel orders, sell to USDC) skips approval and is not `ownerOnly`, so it can run from event or task turns. | Owner-only, or require approval outside owner turns. |
| A2 | H | `src/net.ts` `privateV6` | `[::ffff:127.0.0.1]` normalises to `::ffff:7f00:1` and is treated as public. NAT64/6to4 are not blocked. There is a DNS-rebinding window between the check and the fetch. | Parse mapped-hex addresses, block those ranges, and connect to the IP that was checked. |
| A3 | H | `src/alerts/alerts.ts` `record`, `src/proactive/invites.ts`, `followups.ts`, `bookings.ts`, `flightday.ts`, `scheduler.ts` (security mail, task replies, weekly review) | Mail- and invite-derived text is recorded into the conversation with only `defang`, not wrapped. | Wrap the untrusted fields in `record`. |
| A4 | M | `src/tools/types.ts` `untrusted`, `tools/index.ts`, `triage.ts`, `followups.ts`, `scheduler.ts` | The wrapper escape is an exact match, so `</UNTRUSTED>` gets through. `main.ts` and `bookings.ts` use the robust regex. | One `escapeUntrusted()` with `/<\s*\/?\s*untrusted/gi`. |
| A5 | M | `src/tools/safe.ts` `resolvedToken` | Re-resolves the token's ENS name after the approval summary was built, so a repointed name pins a different token. | Return the token address from `build()`. |
| A6 | M | `src/bot/signer.ts` key export | The "exported" flag is committed before decryption, so a failed decrypt burns the one-time export. | Decrypt first, then set the flag. |
| A7 | M | `src/backup.ts`, `src/secrets.ts` | One backup plus the backup key can recover the bot hot-wallet key. | Document this, or exclude the bot ciphertext and master key from backups. |
| A8 | M | `src/tools/index.ts` `share_delete`, `tasks.ts` `task_cancel`/`task_memory`, `reminder_cancel` | No approval and not owner-only. `task_memory` can rewrite any task's memory. | Make them owner-only; limit `task_memory` to the running task. |
| A9 | M | `src/agent/actions.ts` `claim`, `agent.ts` `executeApproved` | An action is marked done before it runs. A failure is audited as both done and failed. | Use an "executing" status and audit only real changes. |
| A10 | M | `src/channels/signal.ts` RPC | No timeout and no `res.ok` check, so a hung signal-cli stalls replies. | `AbortSignal.timeout`, check `res.ok`. |
| A11 | M | `src/alerts/markets.ts`, `flightday.ts`, `invites.ts` | Failures are silent, so depeg and health-factor alerts can stop unnoticed. | Count failures; raise a "stale" alert. |
| A12 | M | `src/agent/prompt.ts` vs code | (a) It says web results arrive in `<untrusted>` tags, but `web_search`/`web_fetch` are server tools and are not wrapped. (b) It promises an advisor that the default config doesn't have (`model` and `advisor_model` are both Opus). (c) "Standard = Sonnet" in `mode.ts`/`tools/mode.ts`/`config.ts` comments, but `model` defaults to Opus. (d) The approval rule is stated three ways and contradicts the `share_publish` exception. (e) `book_on_airline` is a result field, not a tool. | Owner decides the prompt wording. Code-side: default `model` to Sonnet, and have the eval harness read the real config. |
| A13 | M | `src/agent/session.ts` | Repeats the `"[contains private data]"` literal instead of importing `PRIVATE_MARK`. | Import the constant. |
| A14 | L | Hidden `__pinned`, `__cutoff`, `__summary` fields | These are visible in the tool schemas the model sees. | Strip `__*` from schemas and model input. |
| A15 | L | `src/secrets.ts` | A missing systemd credential silently generates a new key, which makes existing secrets undecryptable. | Fail instead. |

**More duplicates:**

- the SSE parser and the reconnect loop (`signal.ts`, `imessage.ts`);
- about 14 fetch-with-timeout copies (proposed: one `fetchJson` in `net.ts`);
- the approval notice text, built in three places (`main.ts` twice, `agent.ts`);
- `json()`/`readBody()` (`bot/web.ts`, `relay/server.ts`);
- the tailnet IP check (three copies);
- the scheduler `running`/`last` guard (11 times) and the HH:MM→today block (4 times);
- error-to-string (about 10 copies).

**More dead code:**

| Item | Status |
|---|---|
| `scheduler.ts` unused `defang` import | **Removed** |
| `strategy.ts` `STRATEGIES` | Unused |
| `multi.ts` `current`/`find()` | Unused |
| `tasks.ts` `WatchDeps \| Chain` branch | Unreachable |
| `flightlinks.ts` `_flights` parameter | Always `[]` |
| `signer.ts` `unwrap` path | Only tests use it; dropping it would shrink the signer allowlist. Needs a signer review. |
| `bookings.ts` `promotePending` | Never called, though its comment says "run at startup". This is a missing feature; decide whether to wire it or delete it. |

**Oversized:** `main.ts` `handle()` (122 lines), `bot/web.ts` `handleBot` (110), `bookings.ts` `processBookings` (96), `scheduler.ts` `maybeTriage` (82), and the `Bot` class (about 450).

**Wrong comments:**

- `bot.ts`: "the scheduler calls this every minute". It is actually `main.ts`.
- `bookings.ts`: "→ ISO with offset". It actually returns epoch ms.
- `config.ts`: a `model` comment with stray backslashes.
- `agent.ts`: stacked or orphaned JSDoc blocks.

## 5. Re-check after #36, #37 and #38

Each earlier finding was checked against current code. None was fixed by these changes, and none got worse, except where noted here.

**What still holds, with what changed around it:**

- A1: `bot_control kill` still skips approval. The legal check covers `bot_control` only for `start` and `withdraw`, which is right for a stop button, but it means nothing else stands in front of `kill`.
- A4: the legal check (#37) has its own wrapper, `<data>`, with the same exact-match escape (`inert()` replaces only `</data>`). By its design the worst a crafted escape can do is talk the check into "allow", which is where things would be without it. Fix it in the same step as A4.
- A9: #36 added `Actions.intact()`, run after `claim(code, "done")`. An action whose stored input no longer matches its hash is recorded as done, then failed. Same fix as A9.
- R3: the new legal section on the ops page is scrubbed; the recent approvals still are not.
- R2 and R5: now also cover the vault share routes (V1).
- "Approval notice text built in three places": still three. Only the one in `agent.ts` goes through `approvalText`, so the bot withdrawal-address approval (`main.ts`) shows no "Action" hash line, although its hash is stored. The self-edit ship approval is the third and stays with the self-edit code.
- D12: `approval.ts` adds another clipping helper (`clip`).

**New findings:**

| # | Sev | Where | Finding | Proposed fix |
|---|---|---|---|---|
| V1 | M | `src/vaultshare.ts` (owner page), `src/pages.ts` | The owner page at `/vault-share/` is a signed link that never expires, and `privateRequest` doesn't cover it. The link reaches the Signal chat and the conversation history through `vault_share_link`. Whoever has it can't read a share, but can create one addressed to bort that looks like the owner's, revoke shares and read the log. | Include it in plan step 4. Give `vault_share_link` a short-lived signature (minutes), since the owner opens it right away. |
| V2 | L | `src/vaultshare.ts` (constructor) | `mkdirSync({mode:0o700})` doesn't fix an existing directory's mode, and `shares.db` gets whatever the process umask gives. Only ciphertext is in it. | `chmodSync` the directory and file, as in R6. |
| P1 | M | `src/tools/types.ts` `fullTextLink`, `src/pages.ts` `publish` | Since #36, every `mail_send` approval with a body over 300 characters writes the full email to a private `/p/` page (before, only over 1,500). `/p/` pages are never deleted, so private mail texts pile up in the pages folder, which the nightly backup also takes. | Delete approval previews when their action is handled or expires, or sweep `/p/` pages older than a few days. |
| P2 | L | `src/main.ts` (withdrawal-address approval) | Built by hand, so it skips `approvalText` and shows no "Action" hash, unlike every other approval. | Use `approvalText` there, through one shared notice helper (plan step 12). |
| L1 | L | `src/agent/agent.ts` `runTool`, `src/agent/legal.ts` `blockNote`/`approvalNote` | The legal check's `reason` is written by a model that read mail or web text inside the tool input. It goes to the owner (up to 240 characters, with the disclaimer) and back to the main model in the tool error, without the untrusted wrapper. Crafted mail could make it say something of its own. | Wrap the reason with `untrusted()` in the tool error; keep it on one line in the owner's note, as now. |
| L2 | L | `src/agent/agent.ts` `handleMessage` | An owner message that trips the keyword screen waits for the legal model, up to `legal_check.timeout_ms` (15 s). A check that fails passes silently. This is by design; it is listed so a slow reply has a known cause. | None needed. Log the wait on the ops page if it shows up in practice. |

**Checked and fine:** approvals are still matched by code in `actions.ts`, and the hash only adds a check; the legal check can refuse or add a note but never approve; vault shares never see a key or plaintext, the store is outside the backup, view-once is atomic, and fetching a share needs a POST, so a link preview can't spend it; the portal guest ops view shows no legal or approval data.

## 6. Status on current main (2026-11-28)

Every finding in sections 2, 4 and 5 was checked against main at `0b1951b`. Line numbers are as of that commit. **Fixed** means the problem is gone. **Partly fixed** means some copies or parts remain. **Obsolete** means the code it described no longer exists. **Open** means it still holds as written. The fix lists from the approvals audit and the concurrency audit follow at the end of this section. The order to fix things in is in [fix-plan.md](fix-plan.md).

Since #38, main gained the approvals batching (#57), the app shell with passkey login (#56), the design system and the rebuilt briefs archive (#67), and owner-requested calendar events without a code (`0b1951b`). None of these touched the risky spots. Approvals are still matched by code before the model sees a reply (`src/main.ts:549-576`), and the model still never sees a code.

### Risky spots and #36 to #38 findings

| # | Status | Where now | Note |
|---|---|---|---|
| R1 | Open | `src/status-page.ts:122-131`, `src/sites.ts:29` | `writeStatusPage` still swaps in without checking `MARKER`; "status" isn't reserved. |
| R2 | Open | `src/pages.ts:161-266`, `src/ops.ts:39` | `privateRequest` runs only for `/ops`, `/m/` and the new app routes (`src/app.ts:107`, `src/app.ts:123`). Not covered: `/changes`, `/activity`, `/briefs`, `/reports`, `/home`, `/s/`, `/bot/`, `/vault-share/`, `/portal/vault/`, `/dash/` (`src/main.ts:234-513`) and the built-ins `/status`, `/status/detail`, `/v/`, `/f/`, `/p/`. The app links to these signed pages (`src/main.ts:440-450`), so they are now the main way in. |
| R3 | Open | `src/ops.ts:22-24`, `src/ops.ts:454`, `src/ops.ts:462` | Recent approvals use `cut(r.summary)` with no `scrub`; reminder text is shown; the header still says "never content". |
| R4 | Open | `src/status-page.ts:42`, `src/activity.ts:149` | Still an unguarded `JSON.parse`. Only `Changes.meta` (`src/changes.ts:187-192`) catches. |
| R5 | Open | `src/pages.ts:119-132` | Signed links still have no expiry. |
| R6 | Open | `src/pages.ts:86-88` | No `chmod` of an existing folder; exists-then-write for the key. |
| R7 | Open | `src/status-page.ts:83`, `src/status-page.ts:86`, `src/status-page.ts:103` | `b.state`, `e.status`, `d.mode` unescaped. |
| R8 | Open | `src/dash.ts:121`, `src/dash.ts:237` | Uploader's MIME served as is, no `Content-Disposition`. |
| R9 | Open | `src/pages.ts:21`, `src/pages.ts:238-240` | SVG still served inline. |
| R10 | Open | `src/portal.ts:31` | Third party's name and email still in source. |
| R11 | Open | `src/pages.ts:205-207`, `src/main.ts:112-126` | `/status` is open to any tailnet peer and includes mail account and calendar names, mode, model and where the last error was. It does have private fields, so the fix is the dash token or the host check. |
| V1 | Open | `src/vaultshare.ts:195-196`, `src/tools/portal.ts:44-54` | Owner link has no expiry and no `privateRequest`. |
| V2 | Open | `src/vaultshare.ts:182-183` | No `chmod` on the folder or `shares.db`. |
| P1 | Open | `src/tools/types.ts:133-135`, `src/pages.ts:100-104`, `src/proactive/scheduler.ts:532` | Correction: `/p/` pages are deleted by the 90-day prune of the pages folder, so "never deleted" overstated it. They still stay for 90 days and go into backups. |
| P2 | Open | `src/main.ts:355-359` | Withdrawal-address approval is still hand-built. |
| L1 | Open | `src/agent/agent.ts:507`, `src/agent/legal.ts:196`, `src/agent/legal.ts:203` | Legal reason goes back to the model unwrapped. |
| L2 | Open | `src/agent/agent.ts:192`, `src/agent/agent.ts:221` | By design; no change needed. |

### Duplicates, dead code, naming

| # | Status | Where now | Note |
|---|---|---|---|
| D1 | Partly fixed | `src/ui/index.ts:126` | Ops, activity, changes, briefs and the app now share `ui.page()` and one stylesheet. Six documents still build their own: `src/pages.ts:53`, `src/report-template.ts:258`, `src/status-page.ts:88`, `src/secrets.ts:104`, `src/vaultshare.ts:479`, `src/bot/web.ts:76`. |
| D2 | Fixed | `src/briefs.ts:217`, `src/briefs.ts:245` | The briefs archive is on the design-system shell, not `renderTemplate`. Reports and home (`src/reports.ts:115`, `src/reports.ts:139`) are now the ones on the older layout; that's part of D1. |
| D3 | Open | `src/ops.ts:164`, `src/status-page.ts:32`, `src/activity.ts:129`, `src/changes.ts:33` | Four copies, no `toMs()`. |
| D4 | Open | `src/status-page.ts:36`, `src/activity.ts:149`, `src/changes.ts:197`, `src/selfedit.ts:172` | Now four copies of the job-listing query (one new in `changes.ts`). |
| D5 | Open | `src/briefs.ts:134`, `src/activity.ts:315`, `src/reports.ts:82` | Each archive still has its own view parsing and pager. |
| D6 | Partly fixed | `src/render.ts:14`, `src/status-page.ts:79`, `src/secrets.ts:89` | New code imports `escapeHtml`; three hand-written copies remain, plus wrappers at `src/ops.ts:346` and `src/report-template.ts:127`. |
| D7 | Open | `src/briefs.ts:255`, `src/reports.ts:143` | Still near copies. |
| D8 | Open | `src/activity.ts:273`, `src/briefs.ts:95`, `src/reports.ts:59` | Three `Signer` types. |
| D9 | Open | `src/share.ts:188-189` | Own file-name check and MIME table. |
| D10 | Open | `src/pages.ts:94`, `src/share.ts:121` | The `portal.ts` copies are gone; `pages.ts` and `share.ts` remain. |
| D11 | Open | `src/pages.ts:106`, `src/pages.ts:130` | No `hmac()`/`safeEq()`. |
| D12 | Open | `src/ops.ts:44`, `src/portal.ts:157`, `src/share.ts:75`, `src/backup.ts:110` | All remain; one more clipping copy in `src/share.ts:52`. |
| X1 | Fixed | | Removed in the original audit change. |
| X2 | Fixed | | Removed in the original audit change. |
| X3 | Fixed | | Removed in the original audit change. |
| X4 | Fixed | | Merged in the original audit change. |
| X5 | Open | `src/portal.ts:179` | Only `test/portal.test.ts` calls it. |
| X6 | Open | | All still exported. Two are no longer file-local: `listReports` (used by `src/app.ts:10`) and `summarize` (used by `src/agent/actions.ts:3`); drop those two from the list. |
| N1 | Open | `src/apihealth.ts:34`, `src/fleet.ts:46` | |
| N2 | Open | `src/reports.ts:4`, `src/status-page.ts:75` | |
| N3 | Open | `src/fleet.ts:37`, `src/ops.ts:152` | |
| N4 | Open | `src/share.ts:281-283`, `src/fleet.ts:133` | |
| N5 | Open | `src/usage.ts:8-23` | `USAGE_SCHEMA` still lacks `task_id`. |
| N6 | Partly fixed | `src/tools/portal.ts:9`, `src/tools/sites.ts:6` | `SITE_TOOLS` is cast `as ToolDef[]` but not typed; helper names still mixed. |

Small bugs: `doc_create` still checks `exists` after writing (`src/tools/docs.ts:33`, `src/tools/docs.ts:36`); `charts.ts` still shadows `y()` (`src/charts.ts:62`). Both open.

Oversized, at `0b1951b`: `src/tools/index.ts` 1,124 lines (was 960), `src/main.ts` 859 (was 789), `src/proactive/scheduler.ts` 691, `src/bot/bot.ts` 638. `Pages.start` 106 lines, `renderOps` 139 (was about 113), `costSummary` 89, `handle()` 124. All open.

Test gaps: all five are still gaps. For R2, only `privateRequest` itself and the app's `/` are tested (`test/ops.test.ts:56-69`, `test/app.test.ts:239-245`).

### Agent, tools, bot and scheduler

| # | Status | Where now | Note |
|---|---|---|---|
| A1 | Open | `src/tools/bot.ts:42`, `src/tools/bot.ts:80-81` | `kill` is in `SAFE_ACTIONS`; no `ownerOnly`. |
| A2 | Open | `src/net.ts:14-19`, `src/net.ts:25-29` | Mapped addresses, NAT64/6to4 and the rebinding window all remain. |
| A3 | Open | `src/alerts/alerts.ts:126`, `src/agent/agent.ts:254`, `src/proactive/scheduler.ts:200` | `record`/`recordEvent` only `defang`. |
| A4 | Open | `src/tools/types.ts:146`, `src/proactive/triage.ts:48`, `src/agent/legal.ts:139` | Exact-match escapes remain; only `src/main.ts:800` and `src/proactive/bookings.ts:177` use the regex. |
| A5 | Open | `src/tools/safe.ts:101` | ENS name resolved again after the summary. |
| A6 | Open | `src/bot/signer.ts:310-319` | Export flag committed before decrypting. |
| A7 | Open | `src/backup.ts:93-94` | DB and secrets in the same backup; not documented. |
| A8 | Open | `src/tools/index.ts:80-89`, `src/tools/tasks.ts:180-202` | No `ownerOnly`; `task_memory` takes any task id. |
| A9 | Open | `src/agent/actions.ts:329-340`, `src/agent/agent.ts:631-633` | Claimed "done" before running. |
| A10 | Open | `src/channels/signal.ts:138-147` | No timeout, no `res.ok`. |
| A11 | Open | `src/alerts/markets.ts:132`, `src/proactive/flightday.ts:142`, `src/proactive/invites.ts:110` | Silent `catch`. |
| A12 | Partly fixed | `src/agent/prompt.ts:27`, `src/agent/prompt.ts:76` | (d) is partly fixed: line 26 states the public-page exception, but rule 2 (line 75) still doesn't, nor the new calendar exception. (a), (b), (c), (e) are open: `src/agent/prompt.ts:75`, `src/config.ts:87`, `src/agent/mode.ts:5`, `src/agent/prompt.ts:54`. |
| A13 | Open | `src/agent/session.ts:100` | |
| A14 | Open | `src/agent/agent.ts:105-109` | Worse: the calendar update and delete tools added two more `__summary` fields (`src/tools/index.ts:737`, `src/tools/index.ts:783`). |
| A15 | Open | `src/secrets.ts:77-81` | |

Dead code, wrong comments and the "more duplicates" list in section 4: all still open. Three duplicates grew. `json()`/`readBody()` now has about five copies (new in `src/app.ts:185` and `src/vaultshare.ts:446`). The tailnet IP check has four or five copies. Error-to-string has about 16. The scheduler's running guards went from 11 to 8.

### New since the audit

- `0b1951b` adds the first tool that used to always ask and now sometimes doesn't. `calendar_create` runs without a code when the owner's own message started the turn, there are no attendees, and the calendar is one of the owner's own (`src/tools/index.ts:642`, `src/tools/index.ts:654`). A legal-check warning still forces an approval (`src/agent/agent.ts:513`). Matching is unchanged. `docs/approvals.md` and the prompt's rule 2 need to say so (fix-plan build 17).
- The two hand-built approval texts in `src/main.ts:358` and `src/main.ts:797` don't use the batch-era `approvalMessage()` (`src/agent/agent.ts:46`), so they will drift (with P2).

### Approvals audit fix list (`docs/approvals-audit.md` section 5)

| Item | Status | Where now |
|---|---|---|
| AP1 Bare yes gets "which one?" | Open | `src/main.ts:555-578` |
| AP2 "Still open" line, clearer expiry | Open | `src/agent/agent.ts:619-627`, `src/agent/agent.ts:664-668` |
| AP3 Batch number shown; events for code-handled replies | Open | `src/agent/agent.ts:46`, `src/main.ts:553-554` |
| AP4 Answered or expired code says so | Open | `src/agent/actions.ts:91-121` |
| AP5 Ready-to-ship list, longer TTL for change requests | Open | `src/agent/actions.ts:19`, `src/main.ts:797` |
| AP6 Cap approval messages, link the full payload | Open | `src/agent/approval.ts:7`, `src/agent/approval.ts:119-122` |
| AP7 Unrelated eval failures don't force a rebuild | Open | `deploy/selfedit/builder.sh:89`, `src/selfedit.ts:183` |
| AP8 Ship status the model can't misread | Open | `src/tools/selfedit.ts:50-53` |
| AP9 Prompt and docs match the code | Open | `src/agent/prompt.ts:76`, `docs/approvals.md:17` |
| AP10 Re-issue the open batch | Open | `src/agent/agent.ts:529-535` |
| AP11 `Actions.resolve` unused; `lastOutbound` | Open | `src/agent/actions.ts:316-317`, `src/main.ts:521` |

### Concurrency audit fix list (`docs/concurrency-audit.md` on branch `job-69`)

The three symptoms the owner listed are all still live on main:

- **Ships kill running builds.** Both units declare `Conflicts=` with each other (`deploy/selfedit/mormo-builder.service:4`, `deploy/selfedit/mormo-shipper.service:3`). On top of that, the shipper stops the builder before it starts (`deploy/selfedit/shipper.sh:112`). The builder path unit fires on every queue change (`deploy/selfedit/mormo-builder.path:7`), so a build finishing during a ship also kills the ship.
- **Killed builds stay "building" forever.** The builder writes `building` first (`deploy/selfedit/builder.sh:111`) and skips any result folder that exists (`deploy/selfedit/builder.sh:106-107`), so a killed build is never looked at again. Mormo's timeout is only a kv flag (`src/changes.ts:26`, `src/changes.ts:225-233`); `SelfEdit.jobs()` and `result()` ignore it (`src/selfedit.ts:171-177`), so `code_changes` still says "building". The notice says "marked failed" (`src/changes.ts:238`). #62, #64 and #72 are in this state.
- **Parallel ships get refused with "main changed".** The shipper requires the build's base to be main as it is at that second (`deploy/selfedit/shipper.sh:55`). There is no queue and no rebase.

| Item | Status | Where now |
|---|---|---|
| C1 Builder start kills a ship | Open | `deploy/selfedit/mormo-builder.service:4`, `deploy/selfedit/mormo-builder.path:7` |
| C2 Ship kills a build, which stays "building" | Open | `deploy/selfedit/shipper.sh:112`, `deploy/selfedit/builder.sh:106-111` |
| C3 No ship record or reconcile | Open | `deploy/selfedit/shipper.sh:115-123` |
| C4 Ships from one base: one ships, the rest refused | Open | `deploy/selfedit/shipper.sh:55` |
| C5 Failed push recorded as "shipped" | Open | `deploy/selfedit/shipper.sh:107-108` |
| C6 "Timed out, marked failed" doesn't last | Open | `src/selfedit.ts:171-177`, `src/changes.ts:238` |
| C7 No warning for builds from a stale base | Open | `src/selfedit.ts:231` |
| C8 Duplicate ship approvals | Open | `src/agent/actions.ts:137-146` (`__summary` is hashed), `src/tools/selfedit.ts:71` |
| C9 One build state machine | Open | `src/selfedit.ts:19` |
| C10 Stale local `main` in the builder clone | Open | `deploy/selfedit/builder.sh` (no branch cleanup) |
| C11 Small ones (atomic first result, told-then-send, per-attempt verify unit, ...) | Open | `deploy/selfedit/builder.sh:111`, `src/main.ts:787`, `deploy/selfedit/shipper.sh:81` |