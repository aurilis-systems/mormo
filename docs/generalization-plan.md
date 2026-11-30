# Generalization plan

Scoping only: this build changes no code. The goal is that anyone can run Mormo on their own
server with their own accounts, services and wallets, while the owner's install keeps working
exactly as it does today. His values stop being code defaults and become his config.

Counts are matching lines at the time of writing (ripgrep, `src/` unless stated). They are a
size guide, not a contract: each build below re-greps its own category.

## 1. Inventory

### Summary by category

| # | Category | Lines in `src/` | Where it sits today |
|---|---|---|---|
| A | Host name (ganymede) | 33 lines, 20 files | mostly comments; user-visible in the prompt, alerts, the secret form, tool text |
| B | Host-side helper services (pasiphae-watch, ganymede-update, pasiphae-dash) | 22 lines, 7 files | fixed file paths and alert text in Health and the fleet |
| C | Domains and hostnames (pasiphae.io subdomains, butterbooties.online) | 22 lines, 13 files | tool descriptions, prompt, fleet default, Jovitrack host check |
| D | Wallets and ENS names (mysafe.eth, mywallet.eth) | 11 lines, 5 files (7 in eval fixtures) | bot `never_link` default, bot dashboard text, tool examples |
| E | Second user (bort) | 13 lines, 6 files | `PORTAL_USERS` constant with name and email, vault-share recipients, tool text |
| F | Owner identity and personal paths | 3 lines, 2 files | the Mac vault path default, the vault's git identity |
| G | Font (Berkeley Mono) | 5 lines, 4 files | printout renderer, report CSS, prompt, tool text |
| H | Time zone, jurisdiction, nationality | 4 lines, 3 files (plus eval) | config defaults, the legal pre-filter's rubric |
| I | Mail provider (Proton Bridge) | 14 lines, 8 files | IMAP defaults, a health check label, the booking sender check |
| J | Personal apps (Callisto, Zed, Obsidian, the Mac relay, pasiphae-dash) | 38 lines, 14 files | Safe proposals, vault links, iMessage relay |
| K | Optional integrations wired in unconditionally | all tools in one list | `TOOLS` in `src/tools/index.ts` registers every tool; missing modules fail at call time |
| L | Hard-coded fleet targets | 6 targets | `FLEET_DEFAULT` in `src/config.ts` |
| M | Prompt and tool text naming his setup or preferences | 7 prompt lines, about 20 tool descriptions | `src/agent/prompt.ts`, `src/tools/*.ts` |
| N | Tailnet (Tailscale) as the private network | 128 lines, 47 files (with category A) | an architecture assumption, not a personal value |

Owner terms in one pattern (ganymede, pasiphae, butterbooties, the ENS names, bort, Berkeley
Mono, Jovitrack, the Mac user path, America/New_York, Proton, Callisto, zed://, Delta, United):
192 lines in 53 files of `src/`, 132 lines in 21 files of `test/`, 325 lines in 34 files of
docs, deploy, scripts, the README and `config.example.toml`.

Not owner-specific, and staying as they are: the ~40 public contract addresses (WETH, USDC,
CoW, Safe MultiSend, Chainlink and Aave feeds) in `src/bot/signer.ts:35`,
`src/alerts/markets.ts:26`, `src/alerts/wallets.ts:94`, `src/tools/safe.ts:53`; generic
Linux paths such as the magnet spool (`src/config.ts:180`), sites dir (`src/config.ts:190`)
and whisper paths (`src/config.ts:200`); the `/var/lib/mormo` home.

### A. Host name

- `src/agent/prompt.ts:20`: "a small service the owner built on their server "ganymede"".
- `src/secrets.ts:264`: the secret form says the value is "encrypted on ganymede".
- `src/proactive/scheduler.ts:327`: Signal identity alert tells him to re-verify "on ganymede".
- `src/alerts/health.ts:139`, `src/alerts/health.ts:144`, `src/alerts/health.ts:148`: update and reboot alert text.
- `src/tools/fleet.ts:10`: fleet_status description names ganymede.
- `src/tools/index.ts:1013`, `src/tools/types.ts:64`: comments naming the node's host.
- `src/vault.ts:115`: the vault's git commits use the host name in their committer address.
- `src/relay/main.ts:40`: relay config error names ganymede as the allowed peer.
- `src/config.ts:76`: the default fleet host target.
- Comments only (no behaviour): `src/agent/voice.ts:95`, `src/alerts/markets.ts:7`,
  `src/integrations/chain.ts:18`, `src/integrations/news.ts:19`, `src/backup.ts:17`,
  `src/fleet.ts:14`, `src/fleet.ts:126`, `src/secret-set.ts:5`, `src/sites.ts:9`, `src/relay/server.ts:13`.

### B. Host-side helper services

- `src/alerts/health.ts:50`, `src/alerts/health.ts:51`: `WATCH_FILE` (pasiphae-watch's problems file) and `UPDATES_FILE` (ganymede-update's report), fixed paths.
- `src/alerts/health.ts:181`: alert detail "Reported by pasiphae-watch on ganymede."
- `src/fleet.ts:127`: `readHost` reads the same two files for the host target.
- `src/fleet.ts:98`: the host summary names pasiphae-watch.
- `src/main.ts:521`, `src/main.ts:720`, `src/dash.ts:10`, `src/usage.ts:139`, `src/pages.ts:149`: pasiphae-dash's chat, token and spend API.

### C. Domains and hostnames

- `src/config.ts:79`: butterbooties.online as a default fleet target.
- `src/integrations/jovitrack.ts:26`: Jovitrack's base URL must end in the owner's private subdomain (a security check, see section 8).
- `src/agent/prompt.ts:25`: share, preview and public site hostnames spelled out.
- `src/tools/index.ts:235`, `src/tools/index.ts:260`, `src/tools/index.ts:848`, `src/tools/index.ts:862`, `src/tools/index.ts:917`: file and share tool text, and the fallback host in the public-publish approval.
- `src/tools/sites.ts:21`, `src/tools/sites.ts:69`: preview and public site hosts.
- `src/tools/magnet.ts:109`, `src/tools/magnet.ts:125`, `src/tools/magnet.ts:149`: public torrent copy host.
- `src/config.ts:289`: the default backup bucket name.
- Comments: `src/ops.ts:36`, `src/sites.ts:10`, `src/sites.ts:12`, `src/status-page.ts:12`, `src/share.ts:11`, `src/dash.ts:17`.
- Already config (no code change, just his values): `pages.base_url`, `share.base_url`, `sites.preview_url`, `sites.public_url`. `privateRequest` (`src/ops.ts:40`) already takes its host from `pages.base_url`.

### D. Wallets and ENS names

- `src/config.ts:276`: the bot's `never_link` default is his two ENS names.
- `src/bot/web.ts:117`: the funding warning names both.
- `src/tools/safe.ts:21`, `src/tools/alerts.ts:110`: examples in tool schemas.
- `src/eval/scenarios.ts:7`, `src/eval/scenarios.ts:193`: his Safe address and EOA as eval fixtures.
- Already config/DB: watched wallets (`wallets` in config, seeded into the DB, `src/main.ts:217`).

### E. Second user

Done: no portal user's id or name is in `src/` any more; they're rows in `portal_users`.

- `src/portal.ts:109`: `LEGACY_AREAS`, the code-era user's access, used once to migrate that
  user (id taken from the data) into the `portal_users` table.
- `src/vaultshare.ts:212`: share recipients are the active `portal_users` rows.
- `src/tools/portal.ts:21`, `src/tools/portal.ts:103`: tool text and examples, generic.
- `src/agent/prompt.ts:61`: the prompt says what the portal can do and points at portal_users.

### F. Owner identity and personal paths

- `src/config.ts:216`, `src/config.ts:219`: `vault.mac_path` defaults to his Mac home folder.
- `src/vault.ts:115`: vault git identity.
- No owner email or full name is in `src/`; the eval harness uses example.com addresses.

### G. Font

- `src/render.ts:9`, `src/render.ts:11`: `FONT` and its advance width.
- `src/report-template.ts:142`: first family in the report CSS stack (with system fallbacks).
- `src/agent/prompt.ts:25`, `src/tools/index.ts:294`: "the owner's Berkeley Mono font".

### H. Time zone, jurisdiction, nationality

- `src/config.ts:85`: `timezone` defaults to America/New_York.
- `src/agent/legal.ts:45`: the legal rubric assumes United States law and an owner in New York.
- `src/config.ts:236`, `src/integrations/liteapi.ts:110`: hotel guest nationality defaults to US.
- Eval: `src/eval/harness.ts:161`, `src/eval/scenarios.ts:6`.

### I. Mail provider

- `src/config.ts:29`, `src/config.ts:36`: IMAP defaults shaped for Proton Bridge (fine as defaults, labelled as such).
- `src/main.ts:686`: health check label says "Proton Bridge" for every IMAP account.
- `src/proactive/bookings.ts:85`: automatic booking import trusts only Proton's own Authentication-Results line (a security check, see section 8).
- Comments: `src/integrations/imap.ts:14`, `src/integrations/mail.ts:3`, `src/integrations/calendar.ts:58`, `src/proactive/triage.ts:83`.

### J. Personal apps

- `src/integrations/safe.ts:4`, `src/tools/safe.ts:26`, `src/tools/safe.ts:113`, `src/tools/safe.ts:127`: Safe proposals are built for and named after Callisto.
- `src/vault.ts:52`, `src/tools/docs.ts:28`, `src/agent/prompt.ts:83`: the vault's "mac" link opens Zed.
- `src/channels/imessage.ts:64`, `src/relay/main.ts:39`: the iMessage relay on his Mac.
- `src/travel/profile.ts:46`: setup text names his repo.

### K. Optional integrations

Already enabled by config presence: Jovitrack (`src/main.ts:150`), the Ethereum node
(`src/main.ts:158`), sites (`src/main.ts:134`), share (`src/main.ts:142`), torrents
(`src/main.ts:402`), backup, Pushover, iMessage, Signal. Enabled by a key file being present:
Nuitee/LiteAPI hotels (`src/main.ts:227`), Coinbase (`src/main.ts:256`), Massive, SerpApi,
Duffel, FlightAware, Guardian. The trading bot needs the node. But every tool is registered
regardless (`src/tools/index.ts:1065`), the prompt describes all of them, and Health adds a
Jovitrack and an Erigon check by hand (`src/main.ts:688`, `src/main.ts:691`).

### L. Fleet targets

`src/config.ts:75` to `src/config.ts:82`: ganymede (host), Mormo, the Ethereum node,
butterbooties.online (https), Jovitrack, the Anthropic API. `covered_by` defaults name
`health:erigon` and `health:jovitrack` (`src/config.ts:61`, `src/config.ts:71`).

### M. Prompt and tool text

- `src/agent/prompt.ts:20`: host name.
- `src/agent/prompt.ts:25`: font and public hostnames.
- `src/agent/prompt.ts:53`: "The owner flies Delta and United by choice".
- `src/agent/prompt.ts:55`: Nuitee booking flow.
- `src/agent/prompt.ts:58`: "their own node's prices", Massive.
- `src/agent/prompt.ts:61`: Callisto, Coinbase deposits, bort's portal.
- `src/agent/prompt.ts:83`: vault synced to the Mac, Zed.
- Tool descriptions: `src/tools/fleet.ts:10`, `src/tools/travel.ts:26`, `src/tools/travel.ts:93`, plus those listed under A, C, E, G, J.
- Already config: `owner_context` (`src/config.ts:112`), appended as "About the owner" (`src/agent/prompt.ts:99`).

### N. Tailnet

Private pages, the ops page, secrets, the bot dashboard and the relay all assume a WireGuard
tailnet (`tailnetPeer`, `src/pages.ts:79`). This is a requirement of the design, not a
personal value: it stays, and setup documents it.

### Outside `src/`

`config.example.toml` (22 lines: his tailnet address, private host, share bucket, fleet,
ENS names, site hosts), `README.md` (26), `docs/GUIDE.md` (42), `docs/ganymede.md`,
`docs/setup.md`, `deploy/ganymede/*`, `scripts/setup-*.sh`, `package.json` (name and
description). Builds can't edit `deploy/` or `scripts/`; see section 7.

## 2. Where each category should live

| Category | Destination | Default for a new install |
|---|---|---|
| A. Host name | config: `[host] name` | the machine's hostname (`os.hostname()`) |
| B. Helper services | config: `[host] watch_file`, `updates_file` (both optional) | unset: Health and the host target skip them |
| C. Domains | config: existing `pages.base_url`, `share.base_url`, `sites.*`; text derives hosts from them | no share or sites module until configured |
| C. Jovitrack private names | config: `jovitrack.private_suffixes` | empty: tailnet IPs only |
| C. Backup bucket | config: `backup.bucket` required when `[backup]` is present | none |
| D. Wallets | DB (already, seeded from config) | none |
| D. `never_link` | config, default empty; the bot also refuses every watched wallet | `[]` |
| E. Portal users | config `[[portal.users]]` (id, name, email), mirrored into a DB table at boot | none: no portal |
| F. Mac path | config: `vault.mac_path`, `vault.editor` (`zed`, `obsidian`, none) | unset: no "mac" link |
| F. Vault git identity | derived from `[host] name` | |
| G. Font | config: `render.font`, `render.advance` | a free monospace font installed by setup |
| H. Time zone | config: `timezone`, asked by setup | UTC if never set |
| H. Jurisdiction | config: `owner.jurisdiction` (free text for the legal rubric) | "United States law" with no state |
| H. Nationality | config: `hotels.guest_nationality` (exists) | asked by setup |
| I. Mail provider | config per IMAP account: `provider` label and `trusted_authserv` | unset: no automatic booking import from that account |
| J. Personal apps | config: `safe.wallet_app` (label), `vault.editor`; iMessage stays its own module | generic wording ("your Safe wallet app") |
| K. Integrations | optional modules (section 4) | off unless configured |
| L. Fleet | config `[[fleet.targets]]` (section 3) | this host, Mormo, the Anthropic API |
| M. Preferences | config `owner_context` and `[preferences]`; live ones in notes | none |
| N. Tailnet | generic requirement | |

Rule of thumb: values the owner sets once go in config.toml (mode 600, read at boot). Values
that change while running (wallets, portal users' passkeys, notes, fleet history) live in the
DB. Secrets stay in files under `secrets/`, referenced by path. Nothing new goes in env except
what is there today (`ANTHROPIC_API_KEY`, `MORMO_HOME`, `MORMO_CONFIG`).

Optional modules: Jovitrack, Ethereum node (and with it wallet alerts, market alerts, the
trading bot, Safe proposals), Coinbase, trading bot, torrent worker, Nuitee hotels, flights
(SerpApi, Duffel, FlightAware), news (Guardian), Massive price charts, sites, share, portal,
pasiphae-dash pairing, iMessage, backup, Pushover.

## 3. The fleet

`fleet.targets` is already a config list; the hard-coding is that his six targets are the
schema default (`FLEET_DEFAULT`) and that two kinds (`eth`, `jovitrack`) reach into modules.

Target kinds after the change. Every kind keeps `name`, `label`, `alert`, `covered_by`.

| Kind | Checks | New fields |
|---|---|---|
| `host` | this machine: load, memory, disks, uptime, reboot pending, plus `[host]` report files when set | `disks` (exists) |
| `mormo` | Mormo itself | |
| `anthropic` | Mormo's own record of API calls | |
| `https` | status, latency, certificate expiry (exists) | `url`, `cert_warn_days` (exist) |
| `http` | status and latency; plain http only to loopback or tailnet addresses | `url`, `expect_status` |
| `tcp` | connect; with `expect = "ssh"`, also reads an `SSH-` banner | `host`, `port`, `expect` |
| `systemd` | `systemctl is-active <unit>` on this machine only | `unit` |
| `eth` | block age, peers, syncing (exists) | `rpc_url` (optional; defaults to `[chain]`) |
| `jovitrack` | provided by the Jovitrack module; refused at load if the module is off | |
| `command` | runs an argv array with no shell, a timeout and the mormo user's rights; exit 0 up, 1 degraded, other down; first 200 characters of output as detail | `argv`, `timeout_s` |

`command` covers anything custom without code changes; it can only come from config.toml,
never from a tool, because config is owner-written and mode 600 (section 8).

Health's hand-built checks for Erigon and Jovitrack (`src/main.ts:688`) become what those
modules contribute, so `covered_by = ["health:erigon"]` keeps working by name.

New-install default: `host` (labelled with `[host] name`), `mormo`, `anthropic`. The owner's
current targets become his config, exactly as the schema default produces them today:

```toml
[[fleet.targets]]
kind = "host"
name = "ganymede"
label = "ganymede"

[[fleet.targets]]
kind = "mormo"
name = "mormo"
label = "Mormo"

[[fleet.targets]]
kind = "eth"
name = "eth-node"
label = "Ethereum node"

[[fleet.targets]]
kind = "https"
name = "butterbooties"
label = "butterbooties.online"
url = "https://butterbooties.online/"

[[fleet.targets]]
kind = "jovitrack"
name = "jovitrack"
label = "Jovitrack"

[[fleet.targets]]
kind = "anthropic"
name = "anthropic-api"
label = "anthropic api"
```

With `[host] watch_file` and `updates_file` set to the pasiphae-watch and ganymede-update
paths in `src/alerts/health.ts:50`, the host target and Health read the same files as now.
fleet_status's description is built from the configured targets' labels, so it names
butterbooties.online for him and nothing for a new install.

## 4. Prompt and system text

The system prompt becomes three parts, assembled in a fixed order so the owner's text stays
byte-identical (section 6):

1. Core, generic: who Mormo is, approvals, safety rules, time, research, news, writing,
   standing tasks, follow-ups, calendar, invites, inbox cleanup, triage. The host is
   `[host] name`; public and private hosts come from config.
2. Module sections, each owned by its module and included only when it is enabled: travel
   (flights), hotels (Nuitee), alerts and money (node, wallets, Safe, Coinbase, trading bot),
   portal (named from `[[portal.users]]`), sites and share, vault (with the editor link
   wording), documents. Tool descriptions move with their module the same way, and a
   module that is off contributes no tools, so the model never sees a tool that can only fail.
3. Owner: `owner_context` (exists) plus `[preferences]`, a short table rendered as plain lines.
   His go there: `preferred_airlines = ["DL", "UA"]`, `printout_font_note`, the Safe wallet
   app's name, the vault editor.

What stays generic and in code: the safety rules, the approval description, the untrusted-data
rule, the legal-check description. Config can add text, never remove these: they are not
module sections and have no switch.

Notes vs config for preferences: config for stable ones (they go in the frozen system prompt,
which keeps caching intact); notes (`note_save`) for ones he states in chat, as today.

The legal pre-filter's rubric (`src/agent/legal.ts:45`) takes `owner.jurisdiction`; his
config says "United States law and an owner in New York".

## 5. Setup for a new user

What a first run needs, in order:

1. A Linux server with Node 22.13+, on a tailnet. Mormo's pages bind to the tailnet address.
2. A `mormo` user and home (`/var/lib/mormo`), the systemd unit, the firewall unit.
3. `config.toml` from a generic example: owner time zone, channel (Signal or iMessage or
   console), `pages.base_url`, and nothing else required. Every module section is commented out.
4. Secrets: the Anthropic API key in the service's env file; Signal account; then per module a
   key file under `secrets/` (mode 600, `readSecret` refuses anything wider).
5. A check: load the config, list enabled modules and their missing pieces, run each fleet
   target once, send a test message to the owner.

Proposed pieces:

- `src/setup.ts`, run as `npm run setup`: an interactive wizard that writes `config.toml`
  (asks time zone, channel, owner handle, base URL, which modules to enable), creates
  `secrets/` at mode 700, and prints the commands for secrets it won't handle itself.
  It never asks for a secret value on screen without hiding input, and never writes one into
  config.toml.
- `npm run check-config`: the check in step 5, without starting Mormo.
- `config.example.toml` split: a generic example (no hosts, addresses or names) and the owner's
  own config kept only on his server.
- `docs/setup.md` rewritten generic; `docs/ganymede.md` stays as his host notes.
- `deploy/` and `scripts/` (systemd units, `scripts/setup-*.sh`, `deploy/ganymede/*`) need
  the matching generic versions, but builds can't change them: the owner does those by hand,
  following a checklist the setup build writes into `docs/setup.md`.

## 6. Migration and parity

Principle: no build changes a default until the owner's live config sets that value
explicitly. His values become his config; the code's defaults become generic only after that.

Steps:

1. Build 1 adds a boot check, `legacyDefaults(cfg)`: for every key whose default will change
   (timezone, fleet targets, `never_link`, `vault.mac_path`, font, backup bucket, nationality,
   jurisdiction, portal users, helper file paths, preferences), it reports which ones the
   live config leaves to the default. If any, Mormo texts the owner once with the exact TOML
   to add (values only, no secrets) and keeps running on today's defaults. The ops page shows
   the same list.
2. The owner pastes the snippet into `/var/lib/mormo/config.toml` and restarts. The check goes
   quiet.
3. Only then does the "flip defaults" build ship (Build 7). Its ship approval summary includes
   the check's result from the live server; a non-empty list means don't ship.

Test plan proving parity:

- `test/fixtures/owner-config.toml`: his config as it will be after step 2, minus anything
  secret or private (no tailnet addresses, phone numbers, emails, key paths beyond names). It
  is the only place his hostnames and ENS names stay in the repo.
- Golden snapshots captured in Build 1 against today's code, before anything moves:
  - the full system prompt for the fixture (mail and calendar lists stubbed), byte for byte;
    a session is tied to the prompt's hash, so identical text also means no session reset;
  - every tool's name, description, input schema and approval flag, in order;
  - the resolved config object from the fixture;
  - `buildChecks` output (name, label, kind) and the Health check list;
  - `PORTAL_PATHS`, the vault-share recipients, the bot's `never_link`.
- Every later build must pass these unchanged for the fixture. A build that has to change a
  snapshot isn't a parity build and needs the owner's say-so.
- A second fixture, `test/fixtures/minimal-config.toml` (channel, time zone, base URL only),
  proves the generic side: no tool from a disabled module, and the prompt and tool text
  contain none of the owner terms listed in section 1.
- The existing security tests (approvals, `privateRequest`, portal paths, untrusted wrapping,
  `readSecret`) run unchanged against both fixtures.
- After shipping each build: compare `/ops` and a `fleet_status` call on the live server with
  the previous day's.

## 7. Build plan

Each build is small enough for one builder run, keeps the parity snapshots green, and moves
its own tests from his hard-coded values to the fixture.

### Build 1. Parity harness and the defaults check

Add `test/fixtures/owner-config.toml`, the golden snapshots of section 6, and
`legacyDefaults(cfg)` with its one-time text and ops-page line. No behaviour change.
Done when: snapshots pass on unchanged code; a config missing `timezone` produces the snippet;
the owner's fixture produces none.

### Build 2. Owner, host and people into config

Add `[host]` (name, report files), `owner.jurisdiction`, `render.font`, `vault.editor`,
`[[portal.users]]` (mirrored into a `portal_users` table; `VAULT_RECIPIENTS` derived from it),
`safe.wallet_app`. Text in the prompt, alerts, the secret form, the legal rubric, the bot
dashboard and tool descriptions reads them. Defaults still equal his values, except bort's
email, which leaves the code and must be in config.
Done when: snapshots identical; `ganymede`, `Berkeley Mono`, `bort` and `New York` appear in
`src/` only as config defaults; bort's email appears nowhere in `src/`.

### Build 3. Domains and host names derived from config

Tool descriptions and approval text take share, preview, public and private hosts from
`share.base_url`, `sites.*` and `pages.base_url`. Jovitrack's host check uses
`jovitrack.private_suffixes`, still refusing `*.ts.net`. Backup bucket becomes required.
Done when: snapshots identical; no `pasiphae.io` in `src/`; Jovitrack's host-check tests pass
with the suffix from config and with none.

### Build 4. Module registry

`src/modules.ts`: each optional module declares `enabled(cfg)`, its tools, its prompt section
(empty for now), its Health checks and fleet kinds. `TOOLS` is filtered by enabled modules.
Approval flags stay on the tool definitions, not in the registry.
Done when: owner snapshots identical (all his modules enabled); the minimal fixture lists no
Jovitrack, chain, bot, Coinbase, hotels, torrent, sites, share or portal tools; each module has
an on/off test.

### Build 5. Prompt split and owner preferences

Split `systemPrompt` into core, module sections and the owner part (section 4). Move "Delta and
United by choice", the font note, Callisto and the editor wording into `[preferences]` and the
modules; his fixture sets them.
Done when: owner prompt byte-identical; the minimal prompt contains no owner term from
section 1; the safety rules and approval text are present in both.

### Build 6. Generic fleet

Add `http`, `tcp` (with `ssh`), `systemd`, `command` and `eth.rpc_url`; Health's Erigon and
Jovitrack checks come from their modules; fleet_status's description is built from labels.
Done when: owner `buildChecks` snapshot identical; each new kind has tests (up, degraded, down,
timeout); `command` runs without a shell and is rejected if it arrives anywhere but config.

### Build 7. Flip the defaults

Ship only when the live defaults check is empty (section 6). Defaults become generic:
timezone UTC, fleet = host, Mormo, Anthropic API; `never_link = []`; no `mac_path`; free font;
no portal users; no helper files; jurisdiction without a state.
Done when: owner snapshots identical from the fixture; minimal fixture tests pass; the
defaults check has nothing left to report and is removed or kept as a warning.

### Build 8. Setup for a new user

`src/setup.ts` (`npm run setup`), `npm run check-config`, a generic `config.example.toml`,
`docs/setup.md` rewritten generic with the manual `deploy/` and `scripts/` checklist.
Done when: setup in a temp `MORMO_HOME` writes a config that `loadConfig` accepts and boots in
console mode; the example config contains none of the owner terms; secret files it creates are
mode 600.

## 8. Risks

Security, and what keeps it intact:

- Approvals stay code-checked. Which tools need approval stays on the tool definitions; no
  config key, module flag or preference can mark a tool as approval-free. The snapshot of
  approval flags (section 6) fails any build that changes one.
- Owner-only gates stay in code. `PORTAL_PATHS`, the private-host check, the owner-only
  withdrawal address and key export, and the rule that only the owner's channel can manage
  portal users do not move to config. Portal users come from config.toml only: no tool adds
  one, and `portal_invite` still needs an approval.
- Security checks tied to his setup must stay strict when generalized. Jovitrack's host check
  defaults to tailnet IPs only. Booking import trusts a sender's DMARC only from the account's
  configured `trusted_authserv`; unset means no automatic import, never "trust any header".
- The `command` fleet kind runs only argv from config.toml, with no shell and a timeout, as the
  mormo user. Its output reaches the model as fleet detail, so it is length-capped and wrapped
  as untrusted like other external text.
- Untrusted content stays wrapped. Module prompt sections are code; `owner_context` and
  `[preferences]` are owner-written config. Nothing from mail, web or tools goes into them.
- Nothing private leaves the server. The owner's values leave the repo rather than enter it;
  the fixture holds only names already public, no addresses, numbers, emails or keys. Setup
  never sends anything off the machine except the test message to the owner.
- A misconfigured `pages.base_url` pointing at a public name would weaken `privateRequest`.
  `check-config` refuses a base URL whose host doesn't resolve to a tailnet or loopback address.

Multi-user vs one owner per install: recommend one owner per install. Everything assumes one
owner: one channel identity, one approval queue, one conversation, one set of notes, wallets
and secrets, one legal rubric. Making that multi-user would touch every table and every
approval path, which is where the risk is. Others run their own install with their own config.
Portal users stay what they are now: scoped guests of one owner, not owners.

Other risks: a default flips before his config sets it (prevented by the defaults check and
the ship gate); the prompt changes by a byte and resets his session (caught by the snapshot);
tests that pin his values (132 lines in 21 files) get rewritten loosely (each build moves them
to the fixture, not deletes them); `deploy/` and `scripts/` drift from the code because builds
can't touch them (the setup build leaves a checklist).
