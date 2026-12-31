# Mormo issues

The single list of open issues and backlog, kept in the repo so the owner and dev friends see the
same thing. One section per item: status (**open** or **parked**), the date it was added, what's
wanted, and the related self-edits and docs. Remove an item once it ships; what's built is
described in [docs/GUIDE.md](docs/GUIDE.md), and the longer-range plan is in
[docs/roadmap.md](docs/roadmap.md).

## Colliding builds

- **Status:** open
- **Added:** 2026-11-30
- **Problem:** a build started on an old `main` can't ship once anything else ships or is pushed, and has to be
  built again.
- **Wanted:** rebase automatically when there's no conflict, then re-run the checks.
- **Done 2026-12-31:** ships are offered one at a time and wait for a running build, and a build that a ship
  interrupts goes back in the queue.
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
    was, including when the check didn't answer, and add a lookup tool. The ops page already lists the last 20
    results that weren't "allow".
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
- **Web, done 2026-12-31:** `search_web` and `browse_page` are Mormo's own and used first. Anthropic's are
  the backup (`[web] anthropic`). Without them Mormo can't read a PDF on the web.
- **Still tied to Anthropic:** the running conversation's replay; code execution and the advisor, which run on
  Anthropic's side; files made by code execution, referenced by Anthropic
  file id; and direct SDK calls in the agent, triage, follow-ups, bookings,
  credits, legal and fact checks.
- **Order:** one model interface the callers go through, able to send the `conversation` format to
  another vendor; then the small jobs (triage, checks) on another model; the main chat last.

## Open findings from the audits

- **Status:** open
- **Added:** 2026-12-30, extended 2026-12-31 while rewriting the docs. Each was checked against the code then.
- **Wanted:** fix each, or decide it's acceptable and say so in [docs/security.md](docs/security.md).

**Security**

- Signed page links never expire.
- `bot_control` can sell the bot's position (`kill`) from a turn the owner didn't start.
- `task_memory` accepts any task's id, so one task's run can rewrite another's memory.
- Programs Mormo starts (ffmpeg, whisper, git) inherit its environment, API key included, and signal-cli's
  service can read `/etc/mormo`.
- Mail attachments uploaded to Anthropic are never deleted.
- The builder uses the same Anthropic key as Mormo unless it's changed by hand, so neither can be capped or
  revoked alone.

**Signal** ([deprecated](docs/signal.md), so only a security problem here is worth fixing)

- Calls to signal-cli have no timeout, so a hung one can stall a reply. A failed send isn't tried again.
- There's no limit on how many parts a long message is split into, and nothing stops raw page source or data
  going out as one.
- After a few dropped connections, every reconnect waits up to a minute.
- A message that arrives while Mormo restarts may be lost, and one delivered twice would be answered twice.
- "Signal is down" is an urgent alert, not a critical one, so it doesn't page.
- The default `rpc_url` uses port 8080, and the server install uses 7583.

**When Claude is down, and cost**

- Failures while sorting mail aren't counted, so an outage on a quiet night can go unnoticed.
- A brief that fails for a reason Mormo doesn't recognise as an API error isn't tried again, and a standing
  task's failures are reported only after three in a row.
- An outage longer than six hours loses the weekly review.
- Self-edit builds aren't in Mormo's spending totals or its daily alert.

**Legal check**

- The transcript of a voice note isn't screened as a message.
- `magnet_fetch` isn't checked, though it's the likeliest copyright problem.

- **Related:** [the audits](docs/archive/README.md). Their smaller findings haven't been re-checked.
