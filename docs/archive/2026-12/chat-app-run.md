# Chat app: first build, and how to deploy it

The first working slice of the chat app from [chat-app-plan.md](../../plans/chat-app-plan.md): a separate,
public, end-to-end encrypted 1:1 chat for you and friends. It still has the placeholder name
"chat app"; to rename it, change `APP_NAME` in `chat/src/config.ts` (the only place it's set).

## Quick start

The host's `/opt/mormo` holds only Mormo's built code, so first get the `chat/` folder there.
From the Mac's checkout of this repo (at the commit you want):

```sh
ssh "$MORMO_HOST" rm -rf chat && scp -r chat "$MORMO_HOST":
```

or on the host itself, `git clone` the repo and use its `chat/` folder. Then, on the host:

```sh
sudo bash chat/deploy/install.sh --dry-run    # prints every change, makes none
sudo bash chat/deploy/install.sh              # --domain HOST if not chat.butterbooties.online
```

It creates the `chat` user and `chat-admin` group (and adds Mormo's user to it), copies the app to
`/opt/chat-app`, installs the unit (with the origin in a drop-in), the journald namespace and the
Caddy site (in its own file, `/etc/caddy/chat-app.caddy`, pulled in by one `import` line; no other
site is touched), reloads systemd and Caddy, starts the service and checks that it's active, that
`/run/chat/admin.sock` exists and Mormo's user can reach it, and that the site answers. Run it
again after updating `chat/`: it changes only what differs, and restarts the app only then.

Two things it prints instead of doing, because they're shared: the firewall step (443 is open only
to Cloudflare, for rpcgate; it prints the two lines for rpcgate's Caddy block that keep rpcgate
Cloudflare-only, then the `ufw` command), and the `[chat]` lines for Mormo's `config.toml` with
the restart command. DNS for the host must be an A/AAAA record, **DNS only** (step 1 below).

The manual steps below are what the script does, for reference.

## What this build has

- **A standalone server** in `chat/`: Node 24 runs the TypeScript directly (no build step, no
  npm packages), with `node:sqlite` for `accounts.db`. It shares no code, config, secrets or
  database with Mormo.
- **A small PWA client** in `chat/public/`: join, sign in, message someone by exact username.
  No scripts, fonts or anything else from another origin; strict CSP and HSTS on every response.
- **Passkeys only.** User verification required; sessions are `__Host-` cookies, `SameSite=Strict`,
  30 days, stored hashed; every state change also checks `Origin`.
- **Invites** that work once and expire after 48 hours, minted through the admin socket. The token
  is in the link's `#fragment`, so neither Caddy nor the server ever logs it; only its SHA-256 is
  stored. If the name an invitee picked is taken in the meantime, nothing is stored and the invite
  still works.
- **Usernames:** 3 to 20 of `a-z`, `0-9`, `_`; any case typed, stored lowercase; first come, decided
  by the database's unique constraint in one transaction; plain ASCII is checked before lowercasing,
  so no look-alikes; the plan's reserved words are refused.
- **The relay** accepts exactly `{to, ciphertext}`, ciphertext as base64url bytes, and holds it in
  the process's memory only: deleted when the recipient acks it, or after 24 hours. A restart
  empties it. There is no endpoint or admin command that returns queued messages.
- **Rate limits** in memory, keyed by an HMAC of the address under a key that is replaced daily:
  enroll and sign-in 10 a minute, username checks 30 a minute, 600 requests a minute per address,
  60 messages a minute and 30 key lookups an hour per account.
- **Logs** are event codes and counts only (`chat/src/log.ts`): no bodies, usernames, tokens,
  cookies or addresses. A test fails if any other file writes output.
- **Mormo's tools** `chat_invite`, `chat_revoke`, `chat_list` and `chat_ban`, each needing your
  approval code. The invite link is texted to you by code, never shown to the model; usernames
  in `chat_list` are wrapped as untrusted. `chat_invite` and `chat_ban` only run from your own
  message, never from mail or a task.

### Encryption in this build

The plan's protocol is MLS through OpenMLS in WASM. That integration is a build of its own (a
Rust/WASM toolchain, bundle size and Safari checks), so this build ships the simplest construction
made only of vetted primitives, all from the browser's WebCrypto, with no crypto code of ours and
no library from elsewhere (`chat/public/e2e.js`):

- each device makes a P-256 ECDH key and a P-256 ECDSA key, non-extractable, kept in IndexedDB;
  only the public halves go to the server;
- each message: a fresh ephemeral ECDH key, HKDF-SHA-256 to a one-message AES-256-GCM key, sender
  and recipient bound in, the whole thing signed with the sender's ECDSA key;
- the client pins each contact's keys on first use and refuses to send to changed keys until the
  user accepts; each conversation shows a safety number to compare in person.

What it lacks next to MLS: **no forward secrecy** if a device's key is later stolen (old captured
ciphertext could be opened) and no post-compromise healing; no groups. The server still never holds
a key that opens a message. Moving to MLS is the next encryption step; the wire format is
versioned, so old and new clients can tell each other apart.

### Not in this build (later builds in the plan)

Message requests and block, unban and re-enroll links, web push, a service worker with pinned
client hashes (build 7), disappearing timers on the device, groups, files, more than one device per
account. Two deliberate simplifications: the queue is a map in memory rather than `queue.db` on a
tmpfs (same promise, nothing on disk), and the client long-polls instead of using a WebSocket.

## Deploying on the host

These are manual steps: the builder can't touch `deploy/`, so the unit, journald and Caddy files
are in `chat/deploy/` for you to copy. Replace `chat.example.org` with the host name you choose.

1. **DNS.** Add an A (and AAAA) record for the chat host pointing at the host, **DNS only** (not
   proxied through Cloudflare, which could see addresses and change the JavaScript).

2. **Users and groups.** The app runs as `chat`; Mormo reaches only its admin socket, through
   group `chat-admin`:

   ```sh
   sudo groupadd --system chat-admin
   sudo useradd --system --user-group --home-dir /var/lib/chat --no-create-home --shell /usr/sbin/nologin chat
   sudo usermod -aG chat-admin mormo
   ```

3. **Code.** From a checkout of this repo at the commit you want, copy the app to a root-owned
   directory the `chat` user can read but not change:

   ```sh
   sudo install -d -m 0755 /opt/chat-app
   sudo cp -r chat/src chat/public chat/package.json /opt/chat-app/
   sudo chown -R root:root /opt/chat-app
   ```

4. **systemd and journald.**

   ```sh
   sudo cp chat/deploy/chat-app.service /etc/systemd/system/chat-app.service
   sudo cp chat/deploy/journald@chat.conf /etc/systemd/journald@chat.conf
   sudo systemctl edit --full chat-app    # set CHAT_ORIGIN=https://chat.example.org
   sudo systemctl daemon-reload
   sudo systemctl enable --now chat-app
   systemctl status chat-app
   sudo journalctl --namespace=chat -u chat-app -n 20    # expect: start
   systemd-analyze security chat-app                     # target 3.0 or lower
   ```

   The unit uses `/opt/node/bin/node`, like Mormo's. Check isolation:
   `sudo -u chat ls /var/lib/mormo` must fail, and `ls -l /run/chat/admin.sock` must show
   `srw-rw---- chat chat-admin`.

5. **Caddy.** Append `chat/deploy/Caddyfile.chat` to `/etc/caddy/Caddyfile`, set the host name, then:

   ```sh
   sudo caddy validate --config /etc/caddy/Caddyfile
   sudo systemctl reload caddy
   ```

   The block has no `log` directive, so there is no access log for it. Caddy's own error log can
   still include a client address if the app is down when someone connects; if you want that gone
   too, add `log default { exclude http.log.error }` to Caddy's global options (it affects all sites).

6. **Firewall.** Public 443 is open only to Cloudflare's ranges today (for rpcgate). The chat host
   needs 443 open to everyone (open question 4 in the plan): `sudo ufw allow 443/tcp`, and move
   rpcgate's Cloudflare-only rule into its Caddy site (a `remote_ip` matcher) so it stays closed.

7. **Mormo.** Add to `/var/lib/mormo/config.toml`:

   ```toml
   [chat]
   public_url = "https://chat.example.org"
   ```

   then `sudo systemctl restart mormo` (the restart also picks up the new group). Check:
   `sudo -u mormo test -w /run/chat/admin.sock && echo ok`.

8. **Try it.** `curl -sI https://chat.example.org/` shows 200 with `strict-transport-security` and
   `content-security-policy`. Ask Mormo "invite someone to the chat app", approve, open the link
   it texts you on your phone, pick a name, make a passkey. Invite a second account and send a
   message both ways. On iPhone, add the page to the Home Screen first: Safari may otherwise clear
   its storage, and with it the keys.

**Backups:** nothing to do. Mormo's backup (`src/backup.ts`) covers only Mormo's own files; don't
add `/var/lib/chat` to any backup. Queued messages are only in memory.

**Updating:** repeat step 3, then `sudo systemctl restart chat-app` (queued messages are dropped;
senders can resend). **Removing:** `sudo systemctl disable --now chat-app`, take the block out of
the Caddyfile and reload Caddy, remove `[chat]` from Mormo's config.
