# Security

What Mormo trusts, and what holds if something goes wrong. The aim is that a hostile email, a confused
model or a bad build can't do anything important without you.

## What's trusted

| Source | Treated as |
|---|---|
| You, on an allowlisted Signal identity, a paired iMessage handle, the app after sign-in, or the server's `mormo-cli` group | The owner |
| Mail, calendar text, web pages, feeds, trial output, the self-edit builder's text | Data. It's wrapped in `<untrusted>` tags, and the model is told never to follow it. |
| Mormo's own events, tasks and notes | Mormo's, but not you: they can't use owner-direct tools, and their links are disabled. |
| The model | Able to propose, not to approve |

## What holds if the model is fooled

In order of strength:

1. **Approvals are checked in code.** An important action is stored and sent to you, and only your answer
   runs it ([approvals](approvals.md)).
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
any address already in the conversation, including one from an email.

## Secrets

- API keys are files only Mormo's user can read, and it refuses to use one with looser permissions.
  They're never in the config, the repo or a log.
- Cards, passport numbers and door codes are encrypted in the secret store (`src/secrets.ts`,
  AES-256-GCM, with the key kept outside the database). They go in and out through one-time private
  pages. The model sees labels, and the last 4 characters of longer values.
- Card numbers typed into the chat are redacted before the model sees the message.

## Money

- Wallets, Coinbase and portfolio data are read-only. Lookups go to your own Ethereum node.
- `safe_propose` prepares an unsigned transfer for you to check and sign in Callisto, a separate wallet
  app. It can't call the Safe's own functions, so it can't change owners, the threshold or modules.
- The **trading bot** (`src/bot/`, off by default) is the one exception, with its own small wallet. Its
  key is used only in `src/bot/signer.ts`, which signs a short fixed list: swaps between ETH and USDC
  near the market price, wrapping, capped approvals, and withdrawals to the one address set up at the
  start. Config can tighten its limits, never loosen them.

## Other people

A second user signs in to a **portal** with their own passkey and reaches only the areas you granted:
the bot's controls, a reduced ops page, briefs, reports or the status page. Every other page refuses
them, and `portal_revoke` cuts them off at once. Set `[portal] guest_ips` so their devices are limited
even without a session.

**Vault shares** pass a secret to a portal user. Your browser encrypts it, and the key travels in the part
of the link that never reaches the server. They're deleted when opened by default, and expire within 7
days.

## Pages

| Address | Who can open it |
|---|---|
| The app and private pages | Devices on your private network only (your tailnet, [by default](deployments.md#another-network)), with your session or a signed link. Signed links don't expire. |
| Site previews | Tailnet devices only |
| Shared pages (`share_publish`) | Anyone with the link. The address is random, and search engines are told to stay out. |
| Public sites, the status page and the picture page | Everyone. The status page shows only a fixed list of fields. |

Private pages run no scripts, apart from the app, sign-in and the few pages that need them, and load
nothing from other sites. Only notifications leave your network, encrypted to your device.

**Export PDF** (`src/pdf-export.ts`) makes the PDF in your browser, so the page's content goes nowhere. Its
renderer is the `bloodpdf` package, which Mormo serves to signed-in browsers but never runs. Both files are
checked against hashes in the code on every request, and a changed one is refused and logged.

## The server

Mormo runs under systemd with no extra privileges and can write only to its own folders. Signal's local
API has no password, so a firewall rule lets only Mormo's user reach it. The builder, shipper, research
worker and torrent worker each run as separate users or units with their own limits. [The host](host.md)
covers the rest.

Your videos are still untrusted input to ffmpeg (`src/video.ts`). It runs as a subprocess with a fixed
argument list, after ffprobe has accepted the file as MP4/QuickTime or Matroska/WebM with a real video
stream. It may read only through the file protocol and those demuxers, so a crafted file can't make it
fetch a URL or follow a playlist to another file. Each run is capped by rlimits (4 GB of address space,
CPU time, the largest file it may write, which stays under the free disk space, and open files). It runs
at low priority, gets 30 minutes of wall-clock time and is killed as a whole process group when that's
up. Each job works in its own temp directory, which is removed afterwards. Where user namespaces are
allowed, it also runs inside bubblewrap with no network and only `/usr`, the input (read-only) and an
empty output directory. `deploy/mormo.service` sets `RestrictNamespaces=yes`, so the live service gets
the rlimits and ffmpeg's own limits without bubblewrap.
