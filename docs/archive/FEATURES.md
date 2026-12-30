# Mormo feature list

Each item has a status: **done** means it's built, **next** means build soon, **later** means
planned, **idea** means it needs a decision first. What exists now is described in
[GUIDE.md](../GUIDE.md); this file is for what's left. Open issues and the backlog are in
[ISSUES.md](../../ISSUES.md).

## 1. Documents you can see and edit anywhere

The goal: text "draft a doc about X", see it on the Mac within seconds, edit it there, and have
Mormo pick up the edits.

**Design: a Mormo vault.** It's a folder of markdown files on the host at
`/var/lib/mormo/vault`, synced two ways to the Mac with Syncthing over the tailnet only, and opened
in Zed (or any editor). The vault is also a git repo that autocommits on every change from either
side, so you get full history and can undo either party's edits.

| Item | Status |
|---|---|
| **Doc tools.** `doc_create`, `doc_read`, `doc_edit` (targeted replace, not a full rewrite, so your edits survive), `doc_search` (full text), `doc_list`, `doc_history`. Folders: `drafts/`, `notes/`, `research/`, `briefs/`, `safe/`. | **done** |
| **Links that open the doc directly.** Mormo texts a `zed://file/…` link, which opens the file on the Mac, plus a tailnet web link for reading on the phone. | **done** |
| **Mormo notices your edits.** When you change a doc, Mormo sees the diff the next time it's mentioned: "I tightened the intro, finish section 3". | **done** |
| **Morning briefs and digests saved as files** in `briefs/YYYY-MM-DD.md`, so they're searchable later. The weekly review already is (`briefs/week-….md`). | next |
| **Notes, reminders, tasks and watches as live files** (`_mormo/reminders.md` and so on), regenerated on change and read-only, so you can see everything Mormo is tracking in one place. | later |
| **Vault web view on the tailnet.** The pages server renders the vault (browse and search) for when you're away from the Mac. | later |
| **Phone editing.** Obsidian on iOS needs a sync bridge (Möbius Sync for Syncthing, or Obsidian Sync). Alternatively, Mormo can send you a doc as a share sheet. | idea |
| **Google Docs export** for a doc you want to share with someone (the owner's Google account, Drive scope), behind approval because it leaves the tailnet. | later |
| **A Mormo tab in pasiphae-dash.** Recent docs, pending approvals, active tasks and watches, upcoming reminders, recent alerts, all fed by Mormo's `/status` endpoint. Plus a signed chat window. | **done** |

Syncthing listens on the tailnet interface only, with no relays and no global discovery, so the
vault never touches a third party.

## 2. Alerting: security, important mail, money, downtime

**Design: one alert pipeline.** Every source emits the same event shape (source, dedup key,
severity, title, detail). A policy layer decides what happens with each:

| Severity | What happens | Examples |
|---|---|---|
| info | Goes into the morning brief only | routine receipts, small balance changes |
| notify | One Signal message, respecting quiet hours | an important email, ETH −7% in 1h |
| urgent | Signal message that bypasses quiet hours and repeats every 10 min until you reply `ack` | Aave health < 1.3, a new Safe proposal, a service down 10 min |
| critical | Urgent, plus a phone call or emergency push if there's no ack in 5 min | Safe owner or threshold changed, an unexpected outgoing tx from mysafe.eth, login from a new device on a money account |

Alerts are deduplicated per key and rate-limited, every alert is logged, and you can set any rule
by text ("alert me if ETH drops 10% in a day", "treat anything from my accountant as urgent").

### Security

| Item | Status |
|---|---|
| Account security mail, raised from triage to urgent with a stricter rule set: new-device logins, password or 2FA changes, recovery-email changes on Google, Proton, GitHub, exchanges and the registrar. Phishing lookalikes get flagged rather than escalated. | **done** |
| **Your Safes.** Owner added or removed, threshold changed, module enabled, guard set. Read from the host's Erigon by watching events on mysafe.eth. These are critical. | **done** |
| **Token approvals** granted from any tracked wallet to an unknown spender (ERC-20 `Approval`, `setApprovalForAll`). These are urgent. | **done** |
| **Tailnet.** A new device joined, a key is about to expire, an exit node changed. Read from `tailscale status`/the API on the host. | later |
| **Hosts.** A new SSH login on the host or the Jovitrack VM, a fail2ban spike, a sudo command by an unexpected user. | later |
| **Signal.** Your safety number changed (a SIM swap or new phone) means critical. Messages from unknown senders already alert. | **done** |
| **Cloud.** GCP IAM changes or a new service-account key, a billing anomaly, TLS, domain or ENS expiry (pasiphae-dash already tracks expiry). | later |

### Important email

| Item | Status |
|---|---|
| A **VIP list** (people, domains, keywords), so their mail is never classified below important. You manage it by text. | next |
| **Re-nudge** when an urgent email has gone unanswered for N hours and its deadline is getting close. | next |
| Deadlines from mail go onto the calendar or into reminders automatically, with the approval rules unchanged. | later |
| Calendar invites from email are detected, conflict-checked, added without attendees on request, and cancellations and updates are tracked. RSVP replies to organizers are still to come. | **done** |
| Travel bookings from email (flights, hotels, cars, trains) go onto the calendar; unknown senders wait for the owner. Flight-day check-in reminders and live status. | **done** |

### Money: market and wallets

Everything here reads from your own node, so no third-party price API learns what you hold.

| Item | Status |
|---|---|
| **Price moves** for ETH, BTC and your largest holdings, with configurable windows (default ±7% in 1h, ±12% in 24h). Prices come from Chainlink and Uniswap on Erigon, like the dash. | **done** |
| **Safe queue.** A new transaction proposed to mysafe.eth (Safe Transaction Service), or one that's ready to execute. Someone proposing to your multisig is urgent. | **done** |
| **Wallet activity.** Any outgoing transaction from a tracked wallet (urgent if you didn't announce it to Mormo first), large incoming transfers, NFTs or ENS changing hands. | **done** (except ENS) |
| **Aave.** Health factor tiers (by default notify < 1.6, urgent < 1.3, critical < 1.15; configurable per wallet, mysafe.eth at 1.3 / 1.15 / 1.10) and liquidation distance in % of collateral price, from Jovitrack's numbers. | **done** |
| **Depegs.** stETH/ETH, USDC and other stables you hold below the thresholds. | **done** for USDC; others later |
| **Gas spikes** and a "good time to transact" alert, when you've said you're waiting for one. | later |

### Downtime

| Item | Status |
|---|---|
| Ingest pasiphae-watch and pasiphae-dash findings (Erigon or Lighthouse stalled, disk, Jovitrack down, butterbooties site, TLS) into the same pipeline, so there's one place for acks. | **done** for pasiphae-watch |
| Mormo watches its own pieces: Bridge, signal-cli, Whisper, the Google token, Jovitrack's API. | **done** |
| **Dead man's switch:** if Mormo itself is down, the existing ntfy and off-site GitHub check covers it (Mormo can't text about its own death). Add Mormo's `/healthz` to that check. | next |

### Phone calls and emergency push

| Option | Pros | Cons |
|---|---|---|
| **Pushover emergency priority** (**done**: critical alerts page through it) | $5 one-time. On iOS it uses Critical Alerts, which can bypass Do Not Disturb and the mute switch. It repeats until acknowledged and supports an ack callback. | A third party sees the push text, so keep it generic: "Mormo: critical alert, check Signal". |
| **Twilio voice call** | A real phone call that wakes you. A short spoken message plus "press 1 to acknowledge". | About $1/month for the number plus cents per call, and a third party carries the call. Keep it generic too. |
| Signal call | Fully end-to-end encrypted | signal-cli can't place calls. |

Either way the details stay in Signal. The call or push only says "look now", and acking any one
channel acks all of them.

## 3. Other ideas worth keeping

- **Contacts memory**: who's who, learned from mail you've confirmed. It improves triage and drafts.
- **Flight purchase** through Duffel once its account is live; for now Mormo searches and links.

Built since this list was written: the iMessage relay, the Safe proposer (via Callisto), Proton
sending, the weekly review, the secret store, sites, chat modes, Coinbase (read-only), hotel booking,
and self-edits (feature changes asked for in chat, built with git and Claude Code on the host; see
[DESIGN.md](../DESIGN.md)).
