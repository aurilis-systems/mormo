<p align="center"><img src="design/logo/mormo-logo-512.png" width="160" alt="Mormo"></p>

# Pasiphae Mormo

A private agent that lives on ganymede. Reachable over Signal, and over iMessage through a relay on a Mac mini ([docs/imessage.md](docs/imessage.md)).

It handles reminders, email, calendar and research, and it alerts when something matters. 

Claude does the thinking. Mormo holds the keys and decides what is allowed.

```text
you ⇄ Signal (E2E) ⇄ signal-cli (loopback) ⇄ mormo ⇄ Claude API
                                               ├─ Google Workspace (work mail + calendar)
                                               ├─ Proton Bridge IMAP (personal mail, loopback)
                                               ├─ Proton Calendar ICS (read-only)
                                               └─ pages on the tailnet (http://ganymede…:8787)
```

## What it does

- **Asks:** "remind me Friday 9am to call the bank", "what did I miss today?",
  "draft a reply to Alice saying Tuesday works", "find the Comcast bill from October".
- **Tells you unprompted:** reminders, urgent or important new mail (only urgent during quiet hours),
  and a morning brief at 08:00.
- **Asks before acting:** anything that reaches other people (sending mail, calendar invites)
  is sent to you with a code, and runs only after you reply `yes CODE`.
- **Standing tasks:** "every Monday, check flight prices to Lisbon" runs on a schedule in its own
  conversation and texts you only when there's news. On-chain watches ("tell me when this tx
  confirms", "alert me if my Aave health drops below 1.5") are checked in code every minute.
- **Money:** portfolio questions go to Jovitrack's read-only tools. Any other on-chain lookup
  (addresses, ENS, transactions, gas, Aave health) reads from ganymede's own Erigon node.
- **Voice notes:** they're transcribed on ganymede with whisper.cpp, so audio never leaves the
  host. Any container works: Signal's m4a, iMessage's CAF, Ogg, AMR, MP3. One-time setup:
  `ssh ganymede "sudo bash -s" < scripts/setup-whisper.sh`.
- **Files:** send it photos or PDFs. It reads email attachments and can forward them to you.
- **Links:** long answers become private pages on the tailnet.
- **Commands:** `/status`, `/pending`, `/new`, `/help`.

**What you can ask:** see [docs/GUIDE.md](docs/GUIDE.md), with example messages for every feature.

## Security model

Details are in [DESIGN.md](DESIGN.md). In short:

- Only messages from your Signal identity reach the agent. Messages from groups and unknown senders are
  dropped and recorded in the audit log, and signal-cli never auto-trusts a changed safety number.
- Email, calendar and web content are treated as hostile. They are fenced off as untrusted data, and the
  triage model that reads new mail has no tools.
- Approvals are matched in code, not by the model, so an injected email can't approve
  its own payload.
- No public ports. signal-cli and Proton Bridge bind to loopback, and pages bind to the tailnet
  address. Everything runs as a locked-down `mormo` user under systemd.
- Work and personal accounts have separate credentials and separate labels.

## Run it

```sh
npm ci
npm test
npm run console          # local REPL; needs ANTHROPIC_API_KEY and ~/.mormo/config.toml
scripts/deploy.sh        # build, ship to ganymede, restart
scripts/eval.sh          # behaviour tests: scripted conversations against the real model (~$1.20)
```

The behaviour tests (`src/eval/scenarios.ts`) each come from a real past failure: losing track
of an alert it just sent, obeying instructions in an email, calling an unapproved send "sent",
misreading time zones, and so on. Each check looks at what Mormo actually did (tool calls, codes
requested, side effects), with fake mail and calendar. Run them after prompt or model changes;
`scripts/eval.sh <name> --runs 3` repeats one to catch flakiness.

Setting up ganymede for the first time: run `sudo bash scripts/setup-ganymede.sh`, then follow
[docs/setup.md](docs/setup.md) to register Signal, connect accounts and add secrets.
