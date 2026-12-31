# Mormo architecture

How Mormo fits together, drawn from the code (`src/main.ts`, `src/proactive/scheduler.ts`,
`src/agent/`, `src/tools/`). Each diagram has a short legend under it. [DESIGN.md](DESIGN.md) gives
the reasons behind each choice, and [approvals.md](approvals.md) lists what needs approval.

You can talk to Mormo in the app, on Signal, on iMessage or from the server's command line, and it is
one conversation. Everything Mormo sends goes through a `PushRouter` (`src/push.ts`), which pushes it
to the app's devices and then to Signal or iMessage, as a mirror or a fallback. The plan is to make
those optional ([app-not-signal-plan.md](../../plans/app-not-signal-plan.md)).

Conventions in all the diagrams:

- **Dashed boxes** are trust boundaries.
- **🔑** marks where secrets live.
- **⚠** marks untrusted input. Mail, web pages, calendar text, feed headlines and builder output
  reach the model only inside `<untrusted>` tags.

## 1. Overview

```mermaid
flowchart LR
  owner(["Owner"])
  bort(["bort"])
  public(["Public internet"])

  subgraph host["the host (Debian)"]
    direction TB
    subgraph svc["Mormo service: user mormo, systemd sandbox"]
      direction TB
      channels["Channels<br/>app chat and web push, Signal,<br/>iMessage relay, dash chat<br/>sender allowlist"]
      lane["Conversation lane<br/>owner turns, approvals, events<br/>one at a time"]
      agent["Agent<br/>manual tool loop, tools in src/tools"]
      gate["Approval gate and legal check<br/>see diagram 2"]
      sched["Scheduler heartbeat<br/>reminders, mail triage,<br/>agent tasks, watches, follow-ups,<br/>morning brief, weekly review,<br/>wallets, markets, flight day"]
      fleet["Fleet and health checks<br/>every 5 min, in code, no model"]
      chainw["Chain watches<br/>tx confirmed, Aave health, price, balance<br/>in code, no model"]
      selfw["Self-edit watcher<br/>every 30 s"]
      pagesrv["Pages server<br/>tailnet IP and loopback only"]
      bot["Trading bot, off by default<br/>src/bot, own hot wallet"]
    end
    subgraph store["Storage under /var/lib/mormo"]
      direction TB
      sqlite[("SQLite mormo.db<br/>conversations, notes, reminders,<br/>tasks, triage, approvals, activity,<br/>alerts, audit, usage")]
      secrets[("🔑 Secret store<br/>AES-256-GCM, key outside the db")]
      vaultdir[("Vault<br/>markdown, git")]
      sharesdb[("Vault shares db<br/>ciphertext only")]
    end
    signalcli["signal-cli<br/>loopback, firewalled to mormo"]
    bridge["Proton Bridge<br/>loopback IMAP and SMTP"]
    erigon["Erigon<br/>the owner's Ethereum node"]
    caddy["Caddy<br/>TLS for the pasiphae.io names"]
    sitesdir[("Sites on disk<br/>preview, public, status")]
  end

  subgraph model["Model layer: Anthropic API"]
    direction TB
    main["Main model<br/>standard: Sonnet, consults Opus advisor<br/>smart: Opus, fast: Opus fast output"]
    notools["Calls without tools<br/>triage, legal check, booking reader"]
  end

  subgraph ext["External services"]
    direction TB
    google["⚠ Google Gmail and Calendar"]
    jovi["Jovitrack<br/>read-only, tailnet"]
    coinbase["Coinbase<br/>read-only"]
    feeds["⚠ Flights, hotels, news<br/>SerpAPI, Duffel, FlightAware,<br/>LiteAPI, outlet RSS feeds"]
    massive["Massive<br/>market data"]
    web["⚠ Web search and fetch<br/>server-side tools"]
    gcs["GCS bucket<br/>share pages, encrypted backups"]
    cow["CoW API"]
    github["GitHub"]
  end

  mac["Mac<br/>Syncthing vault copy"]
  macmini["Mac mini<br/>iMessage relay"]

  owner <-->|"Signal E2E"| signalcli
  owner <-->|"iMessage"| macmini
  macmini <-->|"tailnet, shared key"| channels
  signalcli <--> channels
  channels --> lane --> agent
  sched --> lane
  selfw --> lane
  agent <--> main
  sched --> notools
  agent --> gate
  agent <--> sqlite
  agent --> secrets
  agent <--> vaultdir
  vaultdir <-->|"Syncthing"| mac
  agent <-->|"⚠ personal mail"| bridge
  agent <--> google
  agent --> erigon
  chainw --> erigon
  agent --> jovi
  agent --> coinbase
  agent --> feeds
  agent --> massive
  agent --> web
  agent -->|"share_publish, gated"| gcs
  fleet --> erigon
  fleet --> jovi
  bot -->|"signed txs"| erigon
  bot --> cow
  pagesrv --> caddy
  sitesdir --> caddy
  caddy -->|"tailnet only"| owner
  caddy -->|"tailnet, passkey session"| bort
  caddy -->|"public-mormo via Cloudflare"| public
  gcs -->|"share.pasiphae.io"| public
  selfw -.->|"see diagram 3"| github
```

**Legend.**

- **The host** runs everything below as the `mormo` user under systemd, with a read-only
  filesystem outside its state directory. Nothing of Mormo's listens on a public port.
- **Channels:** messages arrive over Signal (signal-cli on loopback), iMessage (relay on the Mac
  mini, over the tailnet) or the signed dash chat. Each channel drops any sender that isn't the
  owner.
- **Conversation lane:** owner turns, approval replies and recorded events run one at a time.
- **Scheduler heartbeat** (`src/proactive/scheduler.ts`) does:
  - reminders;
  - mail triage, which uses a separate model call with no tools;
  - standing agent tasks, each in its own conversation;
  - follow-ups;
  - the morning brief and the Sunday weekly review;
  - the wallet, market and flight-day watchers.
- **Checks in code, without the model:**
  - Chain watches (`kind = 'watch'` tasks): tx confirmations, Aave health, price crossings and
    balance changes, all read from Erigon.
  - Fleet checks (`src/fleet.ts`): the host, Mormo, Erigon and
    Jovitrack, every 5 minutes.
- **Model layer:**
  - Standard mode runs Sonnet, which can consult Opus as an advisor on hard turns.
  - Smart mode runs Opus; fast mode runs Opus with fast output. Both lapse back to standard after
    a day.
  - Standing tasks always run in standard mode.
  - Triage, the legal check and the booking reader are separate calls that have no tools and a
    fixed output shape.
- **Storage:**
  - One SQLite file holds conversations, notes, reminders, tasks, triage, approvals, activity,
    alerts and the audit log.
  - Conversations are kept twice. `messages` holds the exact API blocks, append-only, and a running
    conversation replays them. `conversation` (`src/agent/conversation.ts`) holds each message in
    Mormo's own format, without the model's thinking, and the recap that opens a fresh conversation
    is read from it. It is derived: written with each message, and filled in at start if rows are
    missing.
  - Files in a conversation are named by their Anthropic file id. Photos and PDFs the owner sends are
    also kept in `files/` under the state directory until deleted (`src/kept.ts`), and `kept_refs`
    maps the Anthropic id to the local copy. Most sent before 2026-12-30 exist only at Anthropic.
    The nightly backup includes these files; deploy snapshots don't.
  - The secret store is a separate AES-256-GCM table. Its key is a systemd credential or a
    0600 file.
  - The vault is markdown in git, synced to the Mac with Syncthing.
  - Vault shares keep only ciphertext, in their own SQLite file outside `mormo.db` and the
    backup.
- **Integrations:**
  - Read-only: Jovitrack, Coinbase, Erigon reads and Massive.
  - Personal mail goes through Proton Bridge on loopback. Work mail and the calendar use Google
    APIs with narrow OAuth scopes.
  - The flight, hotel and news feeds are listed in the diagram.
  - Anything that sends, books or publishes goes through the approval gate.

## 2. Approvals and trust boundaries

```mermaid
flowchart TB
  subgraph untrusted["⚠ Untrusted: wrapped as data, never instructions"]
    direction LR
    mail["Email<br/>Proton, Gmail"]
    cal["Calendar text"]
    webin["Web pages, search,<br/>news feeds"]
    builderout["Self-edit builder output"]
  end

  subgraph trusted["Trusted inputs"]
    direction LR
    ownermsg["Owner message<br/>allowlisted Signal identity,<br/>paired iMessage handle, signed dash key"]
    events["Events, tasks, follow-ups<br/>Mormo's own, links disabled"]
  end

  subgraph svc["Mormo service"]
    direction TB
    triage["Triage<br/>no tools, fixed JSON"]
    agent["Agent tool loop"]
    owneronly{"ownerOnly tool?<br/>owner turn only"}
    legal["Legal check<br/>separate call, no tools,<br/>can warn or block, never approves"]
    confirm{"Tool needs approval?<br/>confirm, needsApproval,<br/>private data in conversation"}
    park["Park the call<br/>4-char code, 30 min, single use,<br/>input hash bound"]
    match{"Reply matched in code<br/>yes CODE from the owner"}
    run["Run the tool"]
    activity[("activity table<br/>outcome and summary,<br/>no codes, no secret values")]
  end

  subgraph secretz["🔑 Secrets: code reads them, the model never sees values"]
    direction LR
    store["Secret store<br/>cards, passport, door codes"]
    keys["Credential files, mode 600<br/>API key in /etc/mormo/env"]
    botkey["Bot master key<br/>in the secret store"]
  end

  mail --> triage
  mail --> agent
  cal --> agent
  webin --> agent
  builderout --> agent
  ownermsg --> agent
  events --> agent
  agent --> owneronly
  owneronly -->|"refused from events and tasks"| agent
  owneronly --> legal --> confirm
  confirm -->|"no"| run
  confirm -->|"yes"| park -->|"exact action texted to owner"| ownermsg
  ownermsg --> match
  match -->|"approved"| run
  match -->|"denied or expired"| activity
  run --> activity
  run --> store
  store -->|"one-time tailnet link"| ownermsg
```

**Legend.**

- **Untrusted inputs:**
  - Mail, calendar text, web results, news feeds and the builder's summary are wrapped in
    `<untrusted>` tags. The prompt tells the model never to act on them.
  - New mail is first read by triage, which has no tools. The worst a hostile email can do there
    is mislabel itself.
- **Owner-direct only:** tools marked `ownerOnly` refuse to run unless the owner asked directly
  in the chat. They can't run from an event, a standing task or a follow-up. That covers
  self-edit requests and reverts, secret-store links, mode switches, sites and alert acks. The full
  list is in [approvals.md](approvals.md).
- **Legal check** (`src/agent/legal.ts`): a separate model call with a fixed rubric runs before
  an in-scope tool acts or asks for approval. It can add a warning to the approval or block the
  call. It can never approve anything.
- **Approvals:**
  - Code parks the call and texts the owner the exact action with a 4-character code.
  - The tool runs only when an authenticated reply matches that code.
  - A bare "yes" counts only for the single approval in Mormo's latest message.
  - Some tools skip approval only while no private data has entered the conversation.
  - Every outcome is written to `activity`.
- **Secrets:**
  - Secret-store values go in and out through one-time tailnet pages, and the model sees labels
    and last 4 only.
  - Credential files are 0600, and Mormo refuses to read a looser one.
  - The bot's master key never leaves the secret store, except through a passkey-gated export
    on the dashboard.

### Web surfaces and exposure

```mermaid
flowchart LR
  subgraph tailnet["Tailnet only"]
    direction TB
    mormo["mormo.pasiphae.io<br/>Mormo's pages server via Caddy<br/>signed links per page"]
    opsp["ops page: /ops"]
    changesp["self-edit review and index: /changes"]
    reportsp["reports: /reports"]
    briefsp["brief pages and archive: /briefs"]
    vaultp["vault web: /v/"]
    actp["activity log and secret forms:<br/>/activity, /s/"]
    portal["bort's portal: /bot/, /portal/<br/>own passkey, scoped paths"]
    preview["preview-mormo.pasiphae.io<br/>static sites, Caddy from disk"]
  end
  subgraph pub["Public"]
    direction TB
    share["share.pasiphae.io<br/>GCS, random paths, noindex"]
    publicm["public-mormo.pasiphae.io<br/>static sites behind Cloudflare"]
    status["public-mormo /status/<br/>allowlisted fields only"]
  end
  mormo --- opsp & changesp & reportsp & briefsp & vaultp & actp & portal
  preview -->|"site_go_public, always approved"| publicm
  publicm --- status
```

**Legend.**

- **mormo.pasiphae.io** resolves to the host's tailnet IP. Every page there needs a signed link,
  and the pages server also refuses peers from outside the tailnet.
- **bort's portal:** his passkey session can reach only the portal paths, the bot dashboard
  (start, pause, kill and withdraw to the fixed address) and a reduced ops snapshot.
- **Web push** is the one way out from the app to the owner's devices that doesn't stay on the
  tailnet: Mormo posts to the browser's push service (Apple, Google, Mozilla, only those hosts,
  over https) a payload encrypted to the device, holding a title, a short preview and a path.
- **Static sites** are served by Caddy from disk, never by Mormo's process. They live on
  separate origins with a strict CSP.
- **Public surfaces:**
  - `share.pasiphae.io` pages always need approval.
  - The status page is rewritten every minute without approval. That's safe because it renders
    only build numbers, states, environment names, uptime and mode.

## 3. Money boundaries

```mermaid
flowchart LR
  subgraph mormo["Mormo: no owner keys"]
    direction TB
    reads["Reads: Erigon, Jovitrack,<br/>Coinbase read-only"]
    propose["safe_propose<br/>always approved, CALL only,<br/>never the Safe itself"]
  end
  subgraph hot["Hot wallet boundary: src/bot"]
    direction TB
    signer["signer.ts<br/>🔑 decrypts its own key only here,<br/>signs a closed list of actions"]
    limits["bot.ts limits<br/>daily loss, trades per day, gas cap"]
  end
  envelope["Callisto proposal envelope<br/>Safe tx fields, no signatures,<br/>saved in vault safe/"]
  callisto["Callisto, the owner's own wallet<br/>recomputes safeTxHash, simulates,<br/>owners sign"]
  safe[("Owner's Safe")]
  chain[("Ethereum via Erigon")]
  propose --> envelope --> callisto --> safe
  limits --> signer -->|"CoW orders, wrap, capped approvals,<br/>withdraw to fixed address"| chain
```

**Legend.**

- Mormo holds no keys for the owner's wallets or Safe.
- **Safe transfers:**
  - `safe_propose` prepares an unsigned Callisto envelope. It never targets the Safe itself, so
    it can't change owners, the threshold, modules or guards.
  - The owner checks and signs in Callisto.
- **The trading bot is the one exception.** Its own fresh hot wallet signs only a closed list
  that is checked against the decoded bytes:
  - CoW orders WETH↔USDC;
  - wrap and unwrap;
  - approvals capped to the balance;
  - withdrawals to the one address fixed at setup.
- Config can only tighten the bot's hard limits.

## 4. Self-edit pipeline

```mermaid
flowchart LR
  ask["Owner asks for a change<br/>owner turn only"]
  req["code_change_request<br/>owner approves exact text"]
  queue[("Queue<br/>Mormo writes requests only")]
  subgraph builder["mormo-builder: sandboxed, no Mormo state, secrets or mail"]
    direction TB
    build["Claude Code on a fresh branch from main<br/>protected paths refused"]
    checks["typecheck, tests,<br/>behaviour suite if agent or tools changed"]
    diff["Result and diff"]
  end
  review["Review page /changes/id<br/>builder text escaped as untrusted,<br/>safety-critical files flagged"]
  ship{"code_ship<br/>owner approves diff sha256"}
  subgraph shipper["Shipper: root, treats the builder as hostile"]
    direction TB
    verify["git bundle, re-derive diff,<br/>check hash, re-run checks clean"]
    deploy["Deploy with automatic rollback"]
  end
  github["GitHub push once healthy"]
  revert["code_revert<br/>git revert, same checks and approval"]
  dropped(["Dropped"])

  ask --> req --> queue --> build --> checks --> diff --> review --> ship
  ship -->|"yes CODE"| verify --> deploy --> github
  ship -->|"no or expired"| dropped
  github -.-> revert -.-> queue
```

**Legend.**

- **Three users take part, each trusting the next one less:**
  - Mormo can only queue a request and record the owner's approval of a diff's hash.
  - The builder writes a branch, check logs and a diff. It never deploys or pushes.
  - The shipper re-checks everything itself before it deploys or pushes.
  - Builds wait while a ship runs. A build a ship interrupts goes back in the queue; one that times
    out or crashes is marked failed.
- **Nothing ends in silence:** the builder and shipper write down each step before they start it,
  which is what `pipeline_status` shows. A ship that's killed is closed by its unit, or by the next
  build after a reboot: reported, and rolled back if it was mid-deploy.
- **Repairs:** Mormo can ask for one of five, by name, after the owner approves: run the queue,
  restart or give up on the running build, restart the research worker, start an approved ship. A
  root-owned script (`deploy/selfedit/repair.sh`) holds the list and checks each request again. It
  can't stop a ship, roll back, or restart Mormo or the host.
- **A failed push:** the change is live but GitHub's main doesn't have it, and building from there
  would undo it. So builds and ships wait, and the push is retried every 15 minutes.
- **Protected paths:** the builder refuses changes to the pipeline itself, deploy units, host
  scripts and CI.
- **Revert:** a revert is an ordinary `git revert`. It goes through the same checks and the same
  approval.
