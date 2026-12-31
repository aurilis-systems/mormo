# Chat app: scoping plan

> **Status, 2026-12-31: paused after a first build,** which isn't in use ([what it has](../chat-app-run.md)).
> Left: MLS encryption, notifications, small groups, images, message requests and blocking.

A plan only; no code changes yet. The owner wants a small, public messaging app on the host for
themselves and friends, separate from Mormo. It has no name yet: this doc calls it "the chat app"
and the owner will supply the name.

What the owner asked for:

1. Public on the internet, usable from a normal browser or as a phone PWA.
2. The owner sends enroll links to friends. An invitee picks any username; first come, unique.
3. Security in the spirit of the Mac → Mormo tunnel ([imessage.md](../imessage.md)): closed by
   default, every peer authenticated, nothing listening that doesn't have to.
4. The owner, who runs the server, must not be able to read anyone's messages, and messages and
   logs evaporate: minimal retention, automatic deletion.
5. Cheap to run.

Related: [host.md](../host.md) (the host's network and hardening),
[app-not-signal-plan.md](app-not-signal-plan.md) (Mormo's own private app, which is a different
thing: that one is the owner talking to Mormo over the tailnet; this one is people talking to each
other over the public internet, and Mormo can't read it).

## 1. Goals and non-goals

Goals:

- End-to-end encryption with a vetted protocol and library. The server relays and briefly queues
  ciphertext; it never has a key that opens a message.
- Keys are generated and kept on the client. The server stores public keys only.
- Messages are deleted from the server as soon as every recipient device has them, and after a
  hard TTL even if they don't.
- No message content in any log, no IP addresses on disk, no analytics, no third-party scripts.
- Invite-only accounts, passkey login, usernames chosen by the invitee.
- 1:1 first, then small groups; text first, then small images and files.
- Fully isolated from Mormo: its own OS user, process, database and keys.

Non-goals (for now):

- Federation, a public directory, phone numbers or email addresses.
- Voice or video calls.
- Server-side history, search or multi-device sync of old messages.
- Hiding metadata from the operator (who talks to whom and when). Section 2 says what is visible.

## 2. Threat model

### Who we defend against

| Adversary | What they can do | What protects users |
|---|---|---|
| Someone on the network (café Wi-Fi, ISP) | Watch and tamper with traffic | TLS 1.3 with HSTS, then E2EE inside it |
| Someone who steals the server's disk or a backup | Read the database | Only ciphertext and public keys are stored; queued messages live in RAM (section 9); message data is never backed up (section 10) |
| An attacker who breaks into the chat app process | Read memory and the database, change responses | No message keys on the server. They can see metadata in flight and could serve a malicious client (below) |
| An attacker who breaks into Mormo | Use Mormo's access | Mormo can only reach a narrow admin socket: mint or revoke invites, list accounts, ban. It can't read the chat app's database or messages |
| The owner, as operator | Everything the process can do | E2EE: the owner can't read messages. Honest limits are listed below |
| A friend with an account | Spam, harass, flood | Rate limits, message requests, block, owner ban (section 11) |

### What remains visible to the operator

Being honest about this matters more than any feature:

- **Metadata in flight.** The server must know where to deliver a message, so while a message is
  queued it knows the sender's account, the recipient's account (or group), the time and the
  ciphertext size. It deletes this with the message, but a malicious or compromised server could
  record it. Sealed-sender style hiding is a possible later step, not v1.
- **Accounts.** Usernames, when each account was created, its public keys, its passkey public
  keys, its web push endpoint, and the day it was last seen.
- **Group membership.** The server knows which accounts are in which group, because it fans out
  messages. Group names and content are encrypted.
- **IP addresses** reach the process with every request. They are held only in memory, in
  hashed form, for rate limiting (section 9). A malicious operator could change that; users who
  care can use Tor or a VPN.
- **Operator-served JavaScript could be malicious.** This is the weakest point of any E2EE web
  app: the server that relays ciphertext also serves the code that holds the keys. An operator who
  wanted to read messages could ship a client that leaks keys. Mitigations (build 7): a pinned,
  versioned static client; the release's SHA-256 hashes published in a public git repo; a strict
  Content-Security-Policy and Subresource Integrity on every script; a service worker that keeps
  the installed version and refuses an update whose hashes don't match the published manifest,
  telling the user instead. This turns a silent attack into a visible one for anyone who checks;
  it does not make it impossible. Native app-store clients would be the next step and are out of
  scope.
- **Push services** (Apple, Google, Mozilla) see that a notification was sent and when. Payloads
  are encrypted to the subscription (RFC 8291) and say only "New message".

### What users must accept

- **Lost device means lost history.** History lives only on the device. A new device, or a wiped
  browser, starts empty. Passkeys may sync through iCloud Keychain or Google Password Manager, so
  logging in again works, but the message keys don't come along.
- **iPhone needs the PWA installed.** Safari may clear a website's storage after seven days
  without a visit; a PWA added to the home screen is exempt. The client tells iPhone users to
  install it before they rely on it.
- **Key verification is on the user.** Each conversation has a safety number. Comparing it in
  person (or scanning a QR code) proves no one, including the operator, is in the middle. Unverified
  conversations are still encrypted but trust the server's key directory.
- **The operator could re-enroll a username.** The owner mints links, so the owner could mint a
  re-enroll link for someone else's username and take it over. Contacts would see the safety
  number change and a warning before their next send (build 6). This is the same trade-off as any
  server-run directory; verification is the defence.

## 3. Stack options and recommendation

### Protocol and library

Never hand-rolled crypto. The options:

| Option | What it is | For | Against |
|---|---|---|---|
| A. MLS via OpenMLS (Rust, compiled to WASM) | IETF Messaging Layer Security, RFC 9420 | One protocol for 1:1 and groups; forward secrecy and post-compromise security; the server's role (delivery service) is well defined | WASM build adds a few hundred KB; the server must order each group's handshake messages |
| B. Olm and Megolm via vodozemac (Rust, WASM) | Matrix's Double Ratchet (Olm) and group ratchet (Megolm); independently audited | Mature, used by millions in Element | Two protocols to wire up; Megolm has weaker post-compromise security; bindings are geared to the Matrix SDK |
| C. ts-mls (pure TypeScript MLS) | MLS without WASM | Small, no build step | Newer and less reviewed |
| D. libsignal | Signal's X3DH/PQXDH and Double Ratchet | The reference implementation | No supported browser build; the npm package is Node-only |

**Recommendation: A**, MLS with OpenMLS in WASM, ciphersuite
`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`. A 1:1 chat is a two-member group, so groups
later are the same code. Build 4 starts with a spike: if the WASM build is missing something the
client needs (persistent storage, bundle size under 1 MB gzipped, Safari support), switch to B
before anything depends on it.

### Whole-product options

| Option | Cost | Verdict |
|---|---|---|
| Small custom server (Node 24, TypeScript, SQLite, WebSocket) plus a static PWA, on the host | No extra hosting; Node is already installed and auto-updated there | **Recommended.** Small enough to read in an afternoon; retention and logging are ours to control |
| The same, on a separate small VPS | About 5 USD a month | Stronger isolation from Mormo and the Ethereum nodes; see open questions |
| Run a Matrix homeserver with Element Web | No extra hosting, more RAM | Vetted E2EE, but large; keeps room state and membership indefinitely by design; enrollment doesn't match passkey invites; hard to make evaporate |
| SimpleX or Signal-Server | Varies | SimpleX has no browser client and no usernames; Signal-Server needs phone numbers and is heavy |

Rough cost of the recommendation: nothing beyond what the host already costs, plus a domain if
the owner wants a new one (about 10 to 20 USD a year); a subdomain of an existing domain is free.
Traffic from a few dozen friends sending text and small images is negligible.

Server choices and why:

- **Node 24 and TypeScript**, the same toolchain as Mormo, so the same reviewer and the same
  update path (`mormo-host-update` already handles Node). No shared code at runtime: the chat app
  copies what it needs (for example the passkey verification approach in Mormo's
  `src/bot/passkey.ts`) into its own repo.
- **SQLite** through `node:sqlite`, one file for accounts, a second on tmpfs for the queue
  (section 9). No database server to run or expose.
- **WebSocket** for delivery while the app is open; **web push** to wake it when it isn't.
- **Caddy** (already on the host) as the public reverse proxy with automatic TLS.

## 4. Architecture and isolation

```
browser / PWA ──TLS──▶ Caddy :443 (chat host only) ──▶ chat app on 127.0.0.1 ──▶ accounts.db (disk)
                                                              │                  queue.db (tmpfs)
Mormo ──(approval, then code)──▶ admin socket (Unix, mode 0660, group chat-admin)
```

- **Own OS user** `chat`, no login shell, no home beyond `/var/lib/chat`. Mormo's user is not in
  group `chat`; only the admin socket is shared, through group `chat-admin`, which Mormo's user
  joins.
- **Own process**, a systemd unit listening on loopback only. Hardening in the unit:
  `DynamicUser=no` with the fixed user above, `ProtectSystem=strict`, `ProtectHome=yes`,
  `PrivateTmp=yes`, `PrivateDevices=yes`, `NoNewPrivileges=yes`, `ReadWritePaths=/var/lib/chat
  /run/chat`, `InaccessiblePaths=` Mormo's state directory and `/etc/mormo`,
  `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `SystemCallFilter=@system-service`,
  `CapabilityBoundingSet=` empty, `LockPersonality=yes`, `LogNamespace=chat`. Not
  `MemoryDenyWriteExecute`: Node's JIT needs writable code pages. Outbound traffic can't be
  narrowed with `IPAddressAllow`, because web push services sit on changing addresses; the app
  makes no other outbound connections, and a test checks it. Target: `systemd-analyze security`
  exposure 3.0 or lower (the other services on the host sit at 3.1 to 3.4).
- **Own database and keys.** The chat app's VAPID key and session secret are generated on first
  start, stored in `/var/lib/chat`, readable only by `chat`. It holds none of Mormo's secrets, and
  Mormo holds none of its keys: Mormo authenticates to the admin socket by file permission, not by
  a shared secret.
- **Public reverse proxy.** Caddy serves the chat host name, and only the chat app's paths, with
  TLS 1.2+ (1.3 preferred), HSTS with preload, and its own ACME certificate. Every other site on
  the host stays as it is. Today public 443 is open only to Cloudflare's ranges (for rpcgate).
  Going through Cloudflare's proxy would let Cloudflare see IP addresses and, worse, change the
  JavaScript it relays, so the recommendation is a DNS-only name served directly by Caddy. That
  means opening 443 to everyone in ufw and making the rpcgate site check Cloudflare's ranges in
  Caddy instead. This is the owner's change by hand (`deploy/` is theirs); see open questions.
- **Headers.** `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval';
  connect-src 'self'; img-src 'self' blob:; style-src 'self'; manifest-src 'self';
  worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`,
  `Permissions-Policy` denying everything unused. No CDN, no fonts or scripts from anywhere else.

## 5. End-to-end encryption design

- Each device is one MLS client. On enrollment the browser generates its MLS signature key
  (Ed25519) and uploads a batch of KeyPackages (public, single-use, like prekeys). Private keys
  never leave the browser. They are stored in IndexedDB, wrapped with a non-extractable WebCrypto
  AES-GCM key; where the browser supports the WebAuthn PRF extension, that wrapping key is
  derived from the passkey instead, so a copied browser profile alone doesn't open the store.
- **Starting a 1:1 chat:** Alice's client claims one of Bob's KeyPackages from the server,
  creates a two-member group and sends Bob a Welcome. From then on both send MLS application
  messages. The server sees an opaque group id, the sender and the recipients.
- **Groups (build 10):** up to 16 members. Adding or removing a member is an MLS Commit, which
  rotates the group's keys, so a removed member can't read later messages. The server keeps a
  per-group sequence number and accepts one Commit per epoch, which is all MLS needs from it.
- **Safety numbers:** for each contact, a number derived from both members' signature keys,
  shown as digit groups and a QR code. The client remembers verified keys and warns, before
  sending, when a contact's key changes.
- **KeyPackages run out:** clients top up when the server reports fewer than 10 left. A last-resort
  KeyPackage (reusable, per RFC 9420) means a new conversation can still start.
- **Images and files (build 11):** the client strips metadata (re-encodes images through a
  canvas, which drops EXIF and location), encrypts the bytes with a fresh AES-256-GCM key, uploads
  the ciphertext as a blob, and sends the blob id, key and SHA-256 inside an MLS message. Limit
  10 MB per file.

## 6. Accounts, enrollment and usernames

### Enrollment flow

1. The owner asks Mormo: "invite a friend to the chat app". Mormo proposes a `chat_invite`
   action; it needs the owner's approval, checked by code as today.
2. On approval, Mormo's code (not the model) asks the admin socket for an invite. The chat app
   generates 32 random bytes, stores only their SHA-256 with an expiry (48 hours), and returns the
   token. Mormo texts the owner the link `https://<chat host>/join#<token>` to forward, the same
   way portal invites work (`src/portal.ts`); the link is never shown to the model.
3. The token is in the URL fragment, so the browser never sends it in a request line or a
   Referer, and Caddy never sees it. The page reads it and sends it in a POST body.
4. The invitee picks a username. The page checks availability (rate-limited) as they type.
5. The invitee creates a passkey (user verification required, resident key preferred, bound to
   the chat host). The browser generates its MLS keys and KeyPackages.
6. One POST redeems the invite: token, username, passkey public key, MLS public material. In a
   single transaction the server checks the token's hash exists, is unused and unexpired,
   inserts the account (the unique constraint decides "first come"), stores the keys and marks the
   invite used. If the username was taken in the meantime, nothing is stored and the invite stays
   valid, so they can pick again.

Invites are single-use and expire. The owner can revoke an unused invite (`chat_revoke`). The
chat app stores no label for an invite; if the owner wants to remember who it was for, Mormo's own
activity log has the approval.

**Re-enroll** (lost device): the owner mints a link bound to an existing username. Redeeming it
replaces the account's passkeys and MLS keys; contacts see the safety number change.

### Login

Passkey only: no passwords, no email, no SMS. A challenge is single-use and expires in 2 minutes.
A successful assertion gives an HttpOnly, Secure, `SameSite=Strict` session cookie, host-only
(`__Host-` prefix), valid 30 days and stored hashed. State-changing requests also need an `Origin`
of exactly the chat host.

### Username rules

- 3 to 20 characters: lowercase `a-z`, `0-9` and `_`, starting with a letter. Input is
  lowercased; anything else is refused, so there are no look-alike Unicode names.
- Reserved, never available: `admin`, `administrator`, `owner`, `operator`, `root`, `system`,
  `support`, `help`, `security`, `abuse`, `mod`, `moderator`, `staff`, `official`, `mormo`, `chat`,
  `api`, `www`, `null`, `undefined`, `everyone`, `here`, plus anything the owner adds. The owner
  can claim one of them for themselves at their own enrollment.
- No renames in v1. A banned or deleted account's username stays taken forever, so nobody can
  pick it up to impersonate the old owner.
- There is no directory: you reach someone by typing their exact username.

## 7. Data model

`accounts.db` (disk, `/var/lib/chat`):

```sql
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  created_day TEXT NOT NULL,          -- a day, not a timestamp
  last_seen_day TEXT,                 -- a day, for "inactive accounts" only
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned', 'deleted'))
);
CREATE TABLE passkeys (id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, spki BLOB NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL);
CREATE TABLE devices (id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, signature_key BLOB NOT NULL, push_endpoint TEXT, push_keys BLOB);
CREATE TABLE key_packages (id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, data BLOB NOT NULL, last_resort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE invites (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, rebind_account_id INTEGER, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE sessions (hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE challenges (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE groups (id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);       -- opaque id, no name
CREATE TABLE group_members (group_id TEXT NOT NULL, account_id INTEGER NOT NULL, PRIMARY KEY (group_id, account_id));
CREATE TABLE blocks (blocker INTEGER NOT NULL, blocked INTEGER NOT NULL, PRIMARY KEY (blocker, blocked));
CREATE TABLE contacts (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));  -- accepted message requests
```

`queue.db` (tmpfs, `/run/chat`, mounted `noswap`):

```sql
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  group_id TEXT NOT NULL,
  sender_device TEXT NOT NULL,
  ciphertext BLOB NOT NULL,           -- MLS message, opaque
  expires_at INTEGER NOT NULL
);
CREATE TABLE deliveries (message_id INTEGER NOT NULL, device_id TEXT NOT NULL, PRIMARY KEY (message_id, device_id));
CREATE TABLE blobs (id TEXT PRIMARY KEY, ciphertext BLOB NOT NULL, expires_at INTEGER NOT NULL, remaining INTEGER NOT NULL);
```

What is deliberately absent: message content in plaintext, timestamps of individual logins, IP
addresses, user agents, display names, contact lists beyond accepted message requests, and any
invite label.

## 8. API sketch

All JSON over HTTPS, except the WebSocket. Every state-changing request checks the session cookie
and `Origin`.

| Method and path | What it does |
|---|---|
| `GET /` and static files | The versioned client: HTML, JS, WASM, manifest, service worker |
| `GET /release.json` | The current release's version and the SHA-256 of every file |
| `POST /api/username-available` | `{username}` → `{available}`; rate-limited |
| `POST /api/enroll/options` | `{token}` → a WebAuthn registration challenge, if the invite is live |
| `POST /api/enroll` | Token, username, passkey public key, signature key, KeyPackages → session |
| `POST /api/login/options`, `POST /api/login` | Passkey assertion → session |
| `POST /api/logout` | Ends this session |
| `GET /api/users/:username/key-package` | Claims one KeyPackage per device of that user (refused if they blocked you) |
| `POST /api/key-packages` | Uploads more KeyPackages |
| `POST /api/groups` | Creates an opaque group with the given members |
| `POST /api/groups/:id/messages` | `{ciphertext, epoch?}` → queued for every other member's devices |
| `WS /api/stream` | Pushes queued messages to this device; the client acks each id, which deletes its delivery row |
| `POST /api/blobs`, `GET /api/blobs/:id` | Uploads or fetches an encrypted file |
| `POST /api/push-subscription` | Stores this device's web push endpoint |
| `POST /api/requests/:username/accept`, `POST /api/block/:username` | Message requests and blocking |
| `POST /api/account/delete` | Deletes your account, keys and queued messages now |

Admin socket (`/run/chat/admin.sock`, line-delimited JSON, no HTTP, reachable only by group
`chat-admin`): `invite {rebind?: username}` → `{token, expires_at}`, `revoke {token_hash}`,
`accounts` → usernames, status, created and last-seen days, `ban {username}`, `unban {username}`,
`reserve {username}`. There is no command that returns messages, keys, or anything from
`queue.db`; the server has nothing readable to return anyway.

## 9. Deletion, retention and logging

Proposed defaults:

| What | Kept until |
|---|---|
| A queued message | Every recipient device has acked it, or 24 hours, whichever is first |
| An encrypted file | Every recipient has fetched it, or 24 hours |
| Messages on the device | The conversation's disappearing timer: off, 1 hour, 1 day (default), 1 week. Set by either member, carried inside the encrypted messages, enforced by the clients |
| An unused invite | 48 hours |
| A login challenge | 2 minutes |
| A session | 30 days, or logout, or ban |
| KeyPackages of a device unseen for 90 days | Deleted; the account stays |
| Rate-limit counters | 10 minutes, memory only |
| journald lines from the chat app | 2 days, in its own namespace |

How deletion is made real:

- **The queue is in RAM.** `queue.db` lives on a tmpfs mounted with `noswap`, so ciphertext and
  delivery metadata never touch the disk. A reboot empties it: messages still queued are lost, and
  the sender's client shows them as sent but not delivered, so the sender can resend. The
  automatic reboot window on the host is 04:30 New York, only when an update needs it.
- **Delete on delivery.** The ack deletes the delivery row; when the last one goes, the message
  row goes in the same transaction. A sweeper runs every minute for the TTLs.
- **`PRAGMA secure_delete = ON`** on both databases, so freed pages are zeroed, and the WAL is
  checkpointed and truncated after each sweep.
- **No message content in logs, ever.** The app logs start, stop, errors with a reason code, and
  counts (messages queued per hour). It never logs request bodies, usernames next to times, IP
  addresses or user agents. Tests assert this (build 4).
- **No IP logging.** Caddy's access log is off for the chat host, and its error log runs at a
  level and with a filter that drops `remote_ip`. Rate limits key on HMAC-SHA256 of the IP under a
  random key that lives only in memory and changes every day; counters expire after 10 minutes.
- **journald** gets the app's own namespace (`LogNamespace=chat`) with `MaxRetentionSec=2day` and
  `Storage=volatile`, so its lines are in RAM and gone within two days.
- **No analytics**, no error reporting service, no telemetry, nothing loaded from another origin.
- **Account deletion** removes the account's keys, sessions, push endpoint and queued messages at
  once. The username stays reserved as a tombstone with no other data.

## 10. Backup policy

- **Never backed up:** `queue.db`, blobs, sessions, challenges, invites, rate-limit state, logs.
  The queue is on tmpfs, so a disk backup can't catch it by accident.
- **Optional:** `accounts.db` (usernames, public keys, group membership), so a disk loss doesn't
  force everyone to re-enroll. Recommendation: don't back it up either. If the disk dies, the owner
  sends everyone a re-enroll link and contacts re-verify safety numbers; that keeps the promise
  "there is nothing to restore" simple and true. Mormo's own backups must exclude `/var/lib/chat`
  and `/run/chat` explicitly.
- Users who want to keep a conversation keep it on their own device; the client may later offer
  an encrypted export to a file the user holds.

## 11. Abuse controls

- **Invites are the front door.** Only the owner mints them, each works once and expires. The
  owner can revoke unused ones.
- **Rate limits** (in memory, per hashed IP and per account): enroll and login 10 a minute,
  username checks 30 a minute, messages 60 a minute per account, new conversations 20 a day,
  KeyPackage claims 30 an hour, blob uploads 50 MB an hour. The queue has a global size cap; past
  it the server refuses new messages rather than growing.
- **Message requests.** A first message from someone you haven't talked to arrives as a request;
  nothing more is delivered from them until you accept. **Block** stops delivery and KeyPackage
  claims from that account.
- **Ban without reading content.** The owner asks Mormo to ban a username (`chat_ban`, approval
  needed). The server marks the account banned, ends its sessions, deletes its keys, KeyPackages
  and queued messages, and refuses anything it sends. Group members' clients get a notice and
  commit an MLS Remove. The owner acts on what a friend reports (they can forward a screenshot),
  never on content the server holds.
- **Inactive accounts** show in `accounts` by last-seen day, so the owner can prune.

## 12. Build plan

Each build is small and reviewable on its own. Builds 1, 2 and 4 to 11 are in a new repository
for the chat app (see open questions); build 3 is the only one in Mormo's repo. Friends are
invited after build 8.

### Build 1. Isolated skeleton

New repo, `chat` user, systemd unit with the hardening in section 4, Caddy site for the chat host
serving a static placeholder page, logging set up as in section 9. The owner installs the unit,
Caddy site, DNS and firewall change by hand.

Acceptance test: from outside, `curl -I https://<chat host>/` returns 200 with the HSTS and CSP
headers; `systemd-analyze security chat-app` is 3.0 or lower; `sudo -u chat ls` on Mormo's state
directory fails; after ten requests, neither Caddy's logs nor the journal contain an IP address.

### Build 2. Invites, enrollment and passkey login

Accounts database, admin socket (`invite`, `revoke`, `accounts`, `reserve`), the join page, the
username rules, passkey registration and login, sessions.

Acceptance test: an integration test mints an invite over the socket, redeems it once (succeeds),
redeems it again (fails), redeems an expired one (fails), tries a reserved and a taken username
(both fail, invite still valid), and checks only token hashes are stored.

### Build 3. Mormo tools (this repo)

`chat_invite`, `chat_revoke`, `chat_ban` tools that talk to the admin socket. Each needs the
owner's approval; the invite link is texted to the owner by code and never returned to the model.

Acceptance test: Mormo's tests show each tool requires approval, the tool result never contains
the token, a missing socket gives a clear error, and the docs list the tools in `docs/approvals.md`.

### Build 4. 1:1 text, end to end

Start with the OpenMLS WASM spike from section 3. Then KeyPackages, two-member groups, the queue
on tmpfs, the WebSocket stream with acks, delete on delivery.

Acceptance test: two headless browsers (Chromium and WebKit) enroll and exchange a message;
during delivery `queue.db` holds only ciphertext that doesn't contain the plaintext; after the
ack the rows are gone; the server's log output for the whole run contains neither the message
nor either username.

### Build 5. Retention

The sweeper and TTLs from section 9, `secure_delete`, WAL truncation, disappearing timers in the
client.

Acceptance test: with a fake clock, an undelivered message is gone at 24 hours and an expired
invite can't be redeemed; restarting the process with the tmpfs remounted leaves an empty queue;
a client with a 1-hour timer has deleted the message from IndexedDB an hour later.

### Build 6. Safety numbers and key change warnings

Safety number and QR code per contact, verified flag, re-enroll links (`invite {rebind}`), and a
blocking warning when a contact's key changes.

Acceptance test: after a contact is re-enrolled, the other client shows the warning and won't
send until the user confirms; two clients show the same safety number for each other.

### Build 7. Client integrity

Versioned, reproducible static build; `release.json` with the SHA-256 of every file, published in
the public repo; SRI on every script; the service worker pins the installed release and checks
updates against the published manifest.

Acceptance test: a script compares the published hashes with the files the live server serves
and they match; serving a modified bundle makes an installed client refuse it and show a warning
instead of loading it.

### Build 8. Abuse controls

Rate limits, message requests, block, `ban` and `unban` on the socket, the group-removal notice.

Acceptance test: going over each limit gets 429 and nothing on disk; a message from a stranger
arrives as a request; a blocked account can't claim a KeyPackage; a banned account's sessions
stop working at once and its queued messages are gone.

### Build 9. PWA and push

Manifest, install prompt with iPhone guidance, web push with VAPID and generic payloads.

Acceptance test: the push payload sent for a new message decrypts to exactly "New message"; the
app installs on iOS and Android and opens offline to the last state.

### Build 10. Small groups

Groups of up to 16, invite and remove by Commit, per-group epoch ordering on the server.

Acceptance test: three clients chat in a group; after one is removed, it can't decrypt the next
message; two simultaneous Commits result in one accepted and the other client retrying.

### Build 11. Images and files

Encrypted blobs, metadata stripping, 10 MB limit, delete after every recipient fetched.

Acceptance test: the stored blob doesn't start with any image magic bytes and has no EXIF; it is
deleted after the last recipient fetches it, or at 24 hours.

## 13. Open questions for the owner

1. **The name.** This doc says "chat app" until you pick one.
2. **Host name.** A subdomain of a domain you already have, or a new domain?
3. **The existing host or a small VPS?** The existing host costs nothing extra but puts a public app beside Mormo
   and the Ethereum nodes; a VPS (about 5 USD a month) isolates it completely.
4. **Firewall.** Are you happy to open 443 to everyone (with Caddy, not ufw, keeping rpcgate
   Cloudflare-only), rather than putting the chat app behind Cloudflare, which could see IPs and
   alter the client?
5. **Undelivered TTL.** 24 hours as proposed, or longer (up to 7 days) so a friend whose phone is
   off over a weekend still gets messages?
6. **Default disappearing timer.** 1 day as proposed, or off by default?
7. **Reboots.** Is losing queued (undelivered) messages on a reboot acceptable, in exchange for the
   queue never touching disk?
8. **Repository.** A new repo for the chat app (recommended), public so the client hashes can be
   checked, or a folder in Mormo's repo?
9. **Discovery.** Exact username only (proposed), or a list of everyone enrolled?
10. **More than one device per person** in v1, or one device each and re-enroll to move?
11. **accounts.db backups.** None (proposed), or back it up so a disk loss doesn't mean re-enrolling
    everyone?
12. **Group size.** Is 16 enough?
