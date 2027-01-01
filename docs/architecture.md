# Architecture

How the parts fit together. [Design](DESIGN.md) gives the reasons, and [security](security.md) the rules
at each boundary. In the diagrams, dashed boxes are trust boundaries, 🔑 marks secrets, and ⚠ marks
untrusted input, which reaches the model only inside `<untrusted>` tags.

## Overview

```mermaid
flowchart LR
  owner(["Owner"])
  guest(["Portal user"])
  public(["Public internet"])

  subgraph host["the host (Debian)"]
    direction TB
    subgraph svc["Mormo service: user mormo, systemd sandbox"]
      direction TB
      channels["Channels<br/>app chat and web push,<br/>Signal, iMessage relay<br/>sender allowlist"]
      lane["Conversation lane<br/>owner turns, approvals, events<br/>one at a time"]
      agent["Agent<br/>manual tool loop, tools in src/tools"]
      gate["Approval gate and legal check<br/>see diagram 2"]
      sched["Scheduler heartbeat<br/>reminders, mail triage,<br/>agent tasks, watches, follow-ups,<br/>morning brief, weekly review,<br/>wallets, markets, flight day"]
      fleet["Fleet and health checks<br/>every 5 min, in code, no model"]
      chainw["Chain watches<br/>tx confirmed, Aave health, price, balance<br/>in code, no model"]
      selfw["Self-edit watcher<br/>every 30 s"]
      pagesrv["Pages server<br/>private network and loopback only"]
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
    caddy["Caddy<br/>HTTPS for private and public names"]
    sitesdir[("Sites on disk<br/>preview, public, status")]
  end

  subgraph model["Model layer: Anthropic API"]
    direction TB
    main["Main model<br/>standard: Sonnet, consults Opus advisor<br/>smart: Opus, fast: Opus fast output"]
    notools["Calls without tools<br/>triage, follow-ups, bookings,<br/>legal check, fact check"]
  end

  subgraph ext["External services"]
    direction TB
    google["⚠ Google Gmail and Calendar"]
    jovi["Jovitrack<br/>read-only, tailnet"]
    coinbase["Coinbase<br/>read-only"]
    feeds["⚠ Flights, hotels, news<br/>SerpAPI, Duffel, FlightAware,<br/>LiteAPI, outlet RSS feeds"]
    massive["Massive<br/>market data"]
    web["⚠ Web search and pages<br/>SerpAPI, sandboxed browser,<br/>Anthropic's as backup"]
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
  caddy -->|"tailnet, passkey session"| guest
  caddy -->|"public sites via Cloudflare"| public
  gcs -->|"shared pages"| public
  selfw -.->|"see diagram 3"| github
```

- **Everything here runs in one process** (`src/main.ts`), as the user `mormo`.
- **One conversation, one turn at a time**, whichever channel you write on.
- **The scheduler** (`src/proactive/scheduler.ts`) runs reminders, mail triage, tasks, follow-ups, briefs
  and the money checks. Watches and health checks are plain code and don't use the model.
- **Everything Mormo sends** goes through `src/push.ts`: to the app's devices first, then to iMessage or
  the deprecated Signal, if set up, as a copy or a fallback.

### Where things are stored

Everything is under `/var/lib/mormo` on a server, or `~/.mormo` elsewhere.

| What | Where | Kept |
|---|---|---|
| Conversations, notes, briefs, activity | `mormo.db` | For good. You can [erase the chat](app.md#clearing-the-chat). |
| API usage, task runs | `mormo.db` | 400 days |
| Audit log, mail triage, closed alerts, task results | `mormo.db` | 180 days |
| Answered and expired approvals | `mormo.db` | 30 days. The outcome stays in the activity log. |
| Documents | `vault/`, a git repository | For good, with history |
| Photos, PDFs and videos you sent | `files/` | Until you delete them. From the files page, 7 days more. |
| Files Mormo sent you | `app/uploads/`, not backed up | 30 days |
| Other private pages | `pages/` | 90 days |
| Signal attachments | `signal/attachments/` | 14 days |
| Vault shares | Their own database, not backed up | Until opened or expired |
| Self-edit builds and logs | `/var/lib/mormo-jobs` | For good |

The nightly backup takes the database, documents, files, pages, config, secrets and Signal's keys,
encrypted to a key that isn't on the server ([setup](setup.md#7-backups)).

## Approvals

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
    ownermsg["Owner message<br/>app session, allowlisted Signal<br/>identity, paired iMessage handle"]
    events["Events, tasks, follow-ups<br/>Mormo's own, links disabled"]
  end

  subgraph svc["Mormo service"]
    direction TB
    triage["Triage<br/>no tools, fixed JSON"]
    agent["Agent tool loop"]
    owneronly{"ownerOnly tool?<br/>owner turn only"}
    legal["Legal check<br/>separate call, no tools,<br/>can warn or block, never approves"]
    confirm{"Tool needs approval?<br/>confirm, needsApproval,<br/>private data in conversation"}
    park["Park the call<br/>4-char code, 30 min (12 h for<br/>Mormo's own code), single use,<br/>input hash bound"]
    match{"Matched in code<br/>yes CODE, or a passkey in the app"}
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
  confirm -->|"yes"| park -->|"exact action sent to owner"| ownermsg
  ownermsg --> match
  match -->|"approved"| run
  match -->|"denied or expired"| activity
  run --> activity
  run --> store
  store -->|"one-time tailnet link"| ownermsg
```

Every tool call passes the same gates in `runTool` (`src/agent/agent.ts`): owner-direct, then the legal
check, then approval. [Approvals](approvals.md) lists which tools stop where.

## Pages and who can reach them

```mermaid
flowchart LR
  subgraph tailnet["Tailnet only"]
    direction TB
    mormo["The app and private pages<br/>Mormo's pages server via Caddy<br/>app session or signed links"]
    opsp["ops page: /ops"]
    changesp["self-edit review and index: /changes"]
    reportsp["reports: /reports"]
    briefsp["brief pages and archive: /briefs"]
    vaultp["vault web: /v/"]
    actp["activity log and secret forms:<br/>/activity, /s/"]
    portal["Portal: /bot/, /portal/<br/>own passkey, scoped paths"]
    preview["Site previews<br/>static files, Caddy from disk"]
  end
  subgraph pub["Public"]
    direction TB
    share["Shared pages<br/>GCS, random paths, noindex"]
    publicm["Public sites<br/>behind Cloudflare"]
    status["Status page: /status/<br/>allowlisted fields only"]
  end
  mormo --- opsp & changesp & reportsp & briefsp & vaultp & actp & portal
  preview -->|"site_go_public, always approved"| publicm
  publicm --- status
```

## Money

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

## Self-edits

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

[Self-edits](self-edits.md) explains each step.
