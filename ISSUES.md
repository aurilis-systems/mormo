# Mormo issues

The single list of open issues and backlog, kept in the repo so the owner and dev friends see the
same thing. One section per item: status (**open** or **parked**), the date it was added, what's
wanted, and the related self-edits and docs. Remove an item once it ships; what's built is
described in [docs/GUIDE.md](docs/GUIDE.md), and the longer-range plan is in
[docs/roadmap.md](docs/roadmap.md).

## Colliding builds

- **Status:** open
- **Added:** 2026-11-30
- **Problem:** a build started on an old main can't ship once anything else ships ("main
  changed"), and a ship's restart kills builds that are still running.
- **Wanted:** rebase or merge automatically when it's conflict-free, then re-run the checks; a
  ship queue that ships one at a time; restarts that wait for running builds, or resume them.
- **Related:** self-edits #111 and #115.

## Tailscale flaky on the host

- **Status:** open
- **Added:** 2026-11-30
- **Problem:** Tailscale drops out on the host. Suspect the torrent worker's Mullvad WireGuard
  tunnel (`mormo-vpn`) taking over the host's routing; it needs `Table = off` or its own network
  namespace.
- **Wanted:** diagnose with `tailscale status`, `tailscale netcheck`, `wg show`, `ip rule` and
  `ip route`, and the tailscaled journal, then fix. The fleet checks don't watch Tailscale;
  consider adding one.
- **Related:** [docs/magnet-fetch.md](docs/magnet-fetch.md), [docs/host.md](docs/host.md).

## Legal check

- **Status:** parked (the owner isn't sure yet how the jurisdiction part would work)
- **Added:** 2026-11-30
- **Wanted:**
  - (a) Visibility: tell the owner when a message or action was screened and what the verdict
    was, including fail-open timeouts; log it on the ops page; add a lookup tool.
  - (b) Jurisdiction: drop the hardcoded US/NY, use the owner's real location, name the
    jurisdiction it assumed, and cite statutes.
- **Related:** self-edit #115 (visibility), [docs/legal-check.md](docs/legal-check.md).

## Automatic time zone

- **Status:** open
- **Added:** 2026-11-30
- **Wanted:** infer the owner's time zone from flights, bookings, whereabouts and email instead of
  the hand-set config. Tell the owner when it switches, and let them override it.
- **Related:** self-edit #116 (`formatTime`, the `[owner]` timezone setting).

## Chat history record

- **Status:** open
- **Added:** 2026-11-30
- **Wanted:** confirm nothing prunes old conversations from the SQLite database, and add an
  off-box backup of them. Later, maybe a read-only, searchable history page.
- **Related:** the nightly encrypted backup already includes the database, but backups expire
  after 90 days, so it isn't a lasting record ([docs/setup.md](docs/setup.md), "Backups").

## Drop-in models

- **Status:** open
- **Added:** 2026-12-30
- **Wanted:** any model, from any vendor or local, can take over a job without losing data or
  changing how Mormo behaves.
- **Already independent:** notes, chat log, reminders, tasks, mail records, the vault, tools' code,
  approvals, the system prompt text and the reply rules (`src/agent/reply-style.ts`). The suite runs
  on any Claude model (`MORMO_EVAL_MODEL`).
- **Done 2026-12-30:** every message is also kept in Mormo's own format (`conversation` table,
  `src/agent/conversation.ts`), and the recap that opens a fresh conversation is read from it.
  `messages` still holds the originals, which a running conversation replays.
- **Files, done 2026-12-30:** photos and PDFs the owner sends are kept in `<home>/files`, found by
  the id the conversation names them with (`src/kept.ts`). Most sent before then exist only at
  Anthropic, which doesn't give uploads back.
- **Still tied to Anthropic:** the running conversation's replay; web search, web fetch, code execution and
  the advisor, which run on Anthropic's side; files made by code execution, referenced by Anthropic
  file id; and direct SDK calls in the agent, triage, follow-ups, bookings,
  credits, legal and fact checks.
- **Order:** one model interface the callers go through, able to send the `conversation` format to
  another vendor; then the small jobs (triage, checks) on another model; the main chat last.

## Self-edit pipeline records the wrong outcome

- **Status:** open
- **Added:** 2026-12-30
- **Problem:** a build whose model run fails (a spend limit, say) is reported as "no change", and a
  ship whose push to GitHub fails is still recorded as "shipped".
- **Wanted:** both reported as failures, with the reason, and the push retried before the next ship.
- **Related:** `deploy/selfedit/builder.sh`, `deploy/selfedit/shipper.sh`,
  [docs/archive/concurrency-audit.md](docs/archive/concurrency-audit.md) (fixes 5 and 11).

## Open findings from the audits

- **Status:** open
- **Added:** 2026-12-30
- **Problem:** checked against the code on 2026-12-30, these still hold:
  - signed page links never expire;
  - calls to signal-cli have no timeout, so a hung one can stall a reply;
  - `bot_control` can sell the bot's position (`kill`) from a turn the owner didn't start;
  - `task_memory` accepts any task's id, so one task's run can rewrite another's memory;
  - mail attachments uploaded to Anthropic are never deleted; photos and PDFs the owner sends are,
    once the owner deletes them.
- **Wanted:** fix each, or decide it's acceptable and say so in [docs/DESIGN.md](docs/DESIGN.md).
- **Related:** [docs/archive/AUDIT.md](docs/archive/AUDIT.md), and the other audits beside it. Their
  smaller findings haven't been re-checked.
