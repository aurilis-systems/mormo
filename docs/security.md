# Security

What Mormo trusts, and what holds if something goes wrong. The aim is that a hostile email, a confused
model or a bad build can't do anything important without you. That's an aim, not a promise: Mormo comes as is
([LICENSE](../LICENSE), sections 7 and 8).

## What's trusted

| Source | Treated as |
|---|---|
| You, on an allowlisted Signal identity, a paired iMessage handle, the app after sign-in, the server's `mormo-cli` group, or a Mac paired with the deprecated desktop client | The owner |
| Mail, calendar text, web pages, feeds, trial output, the self-edit builder's text | Data. It's wrapped in `<untrusted>` tags, and the model is told never to follow it. |
| Mormo's own events, tasks and notes | Mormo's, but not you: they can't use owner-direct tools, and their links are disabled. |
| The model | Able to propose, not to approve |

## What holds if the model is fooled

In order of strength:

1. **Approvals are checked in code.** An important action is stored and sent to you, and only your answer
   runs it ([approvals](approvals.md)). One kind of code change doesn't ask, unless you turn that off: a
   [routine package update](host.md#updates) that passed every check.
2. **Owner-direct tools** refuse to run unless your own message started the turn.
3. **Private data is tracked.** Once mail, calendar or similar has been read, publishing asks first. A
   leak needs both private data and a way out, so this closes the second.
4. **Readers are separated.** New mail is first read by a call with no tools and a fixed answer format.
   The worst a hostile email can do there is mislabel itself.
5. **Anything Mormo builds is boxed in.** Its own builder can't read your data, mail or keys, and can't ship. Another
   [app](apps.md#kept-apart) has no way to reach Mormo at all, while it's built or while it runs.
6. **The legal check** can refuse an action or add a warning ([legal check](legal-check.md)).
7. **The prompt's own rules** come last, because they depend on the model following them.

Known limits: keeping private data out of web searches rests on the prompt alone. Once private data is in the
conversation, `browse_page` opens only addresses you or the web gave it, and asks about the rest. A hostile
page could still learn a little from which of its own links gets opened. `web_fetch` is looser: it opens
any address already in the conversation, including one from an email. `[web] anthropic = false` turns it off.
Other known weaknesses are in the [open findings](../ISSUES.md#open-findings-from-the-audits).

## Signing in

- **The app** takes a passkey, and your device checks it's you each time. A session lasts 30 days, and settings can
  end all the others.
- **Approving** in the app needs the passkey again. Being signed in isn't enough, and neither is the password.
- **A password** is an optional fallback, of at least 12 characters, stored only as a salted scrypt hash. Five wrong
  tries from one address within 15 minutes block it for a while, and you get an alert for every password sign-in.
  `[app] password_login = false` turns it off.
- **The links** that add a passkey or set a password work once, within 15 minutes. Asking Mormo for one needs your
  approval. Anyone with root on the server can make a passkey link.

## Secrets

- Keys and tokens for what you connect are files only Mormo's user can read, and it refuses to use one with
  looser permissions. The config holds only their paths.
- The Anthropic key is different: Mormo gets it as an environment variable, from `/etc/mormo/env` on the server,
  and some programs it starts inherit it.
- Cards, door codes and other values you give it to keep are encrypted in the secret store (`src/secrets.ts`,
  AES-256-GCM, with the key kept outside the database). They go in and out through one-time private
  pages. The model sees labels, and the last 4 characters of longer values.
- Traveller details for bookings, passport number included, are in `secrets/traveller.json`. Only Mormo's user can
  read it, but it isn't encrypted. The model sees names, seat preference and what's on file, not the numbers.
- Card numbers typed into the chat are redacted before the model sees the message.

## Money

- Wallets, Coinbase and portfolio data are read-only. For Coinbase that rests on the key you make: give it
  View permission only.
- Wallet lookups go to the Ethereum node you set in `[chain]`. Two things ask elsewhere. Watching a Safe's queue
  asks Safe's public service, which learns the address (`[alerts] safe_queue = false` stops it). Trades on other
  chains use the servers you list in `[trades]`.
- Booking a hotel charges the card on your LiteAPI account. It always asks, and `[hotels] max_booking_usd` caps it.
- `safe_propose` prepares an unsigned transfer for you to check and sign in Callisto, a separate wallet
  app. It can't call the Safe's own functions, so it can't change owners, the threshold or modules.
- The **trading bot** (`src/bot/`, off by default) is the one part that can sign, with its own small wallet. Its
  key is used only in `src/bot/signer.ts`, which signs a short fixed list: swaps between ETH and USDC
  near the market price, wrapping, capped approvals, and withdrawals to the one address set up at the
  start. Config can tighten its limits, never loosen them.

## Other people

A second user signs in to a **portal** with their own passkey and reaches only the areas you granted:
the bot's controls, a reduced ops page, briefs, reports or the status page. Every other page refuses
them, and `portal_revoke` cuts them off at once. Set `[portal] guest_ips` so their devices are limited
even without a session.

**Vault shares** pass a secret to a portal user. Your browser encrypts it, and the key travels in the part
of the link that never reaches the server, or comes from a passphrase you pass on yourself. They're deleted when
opened by default, and expire within 7 days.

## Pages

| Address | Who can open it |
|---|---|
| The app and private pages | Devices on your private network only (your tailnet, [by default](deployments.md#another-network)), with your session or a signed link. Signed links don't expire. |
| Generated pages and files | The same devices, with the address, which is random |
| Site previews | Tailnet devices only |
| Shared pages (`share_publish`), and files or torrents you approved as public | Anyone with the link. Pages and files get a random address, and pages tell search engines to stay out. |
| Public sites, the status page and the picture page | Everyone. The status page shows only a fixed list of fields. |

Private pages run no scripts, apart from the app, sign-in and the few pages that need them, and load
nothing from other sites. Notifications go through Apple, Google or Mozilla, encrypted to your device.
[Models](models.md) says what goes to Anthropic.

**Export PDF** (`src/pdf-export.ts`) makes the PDF in your browser, so the page's content goes nowhere. Its
renderer is the `bloodpdf` package, which Mormo serves to signed-in browsers but never runs. Both files are
checked against hashes in the code on every request, and a changed one is refused and logged.

## The server

Mormo runs under systemd with no extra privileges. It can write only to its own folders and the few where it
leaves work for the services below. Signal's local
API has no password, so a firewall rule lets only Mormo's user reach it. The builder, research
worker and torrent worker each run as their own user with their own limits. The shipper runs as root, because it
installs the new version, and [checks what the builder hands it](self-edits.md#who-can-do-what).
[The host](host.md) covers the rest.

Your videos are still untrusted input to ffmpeg (`src/video.ts`). It runs as a subprocess with a fixed
argument list, after ffprobe has accepted the file as MP4/QuickTime or Matroska/WebM with a real video
stream. It may read only through the file protocol and those demuxers, so a crafted file can't make it
fetch a URL or follow a playlist to another file. Each run is capped by rlimits (4 GB of address space,
CPU time, the largest file it may write, which stays under the free disk space, and open files). It runs
at low priority, gets 30 minutes of wall-clock time and is killed as a whole process group when that's
up. Each job works in its own temp directory, which is removed afterwards. Where user namespaces are
allowed, it also runs inside bubblewrap with no network and only `/usr`, the input (read-only) and an
empty output directory. `deploy/mormo.service` sets `RestrictNamespaces=yes`, so the live service gets
the rlimits and ffmpeg's own limits without bubblewrap. Voice notes go through ffmpeg too (`src/agent/voice.ts`),
without the rlimits.

## Versions and reporting a problem

Fixes go into the newest version only. Older ones aren't patched, so stay current.

There's no private address for reporting a security problem yet. Until there is, please don't put the details of
an unfixed one in a public issue.
