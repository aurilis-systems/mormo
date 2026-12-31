# The chat app

A separate, public, end-to-end encrypted chat for you and friends. **It's a paused demo, not in use.** It
shares no code, config or data with Mormo, which only manages its invites. The code is in `chat/`, and the full
design is in [the plan](plans/chat-app-plan.md).

## What it has

- **One-to-one text,** in a small web app that people can add to their Home Screen.
- **Passkeys only.** Friends join through an invite that works once, within 48 hours, and pick a username.
- **Nothing kept.** Messages wait in the server's memory until they're delivered, for 24 hours at most.
  Restarting the app drops them. Logs have no names, addresses or content.
- **Invites and bans through Mormo:** "invite someone to the chat app". Each needs your approval.

It has no groups, files, notifications or message requests, and one device per person.

## Encryption in this build

[The plan](plans/chat-app-plan.md) calls for MLS. This first build uses something simpler, made only from the
browser's own WebCrypto (`chat/public/e2e.js`):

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

## Install

1. Point a DNS record for the app's name at the server, not proxied through Cloudflare.
2. Copy the code over, from your computer:

   ```sh
   ssh "$MORMO_HOST" rm -rf chat && scp -r chat "$MORMO_HOST":
   ```

3. On the server, look at what the script would do, then run it:

   ```sh
   sudo bash chat/deploy/install.sh --domain chat.example.com --dry-run
   sudo bash chat/deploy/install.sh --domain chat.example.com
   ```

4. Do the two things it prints instead of doing: open port 443 in the firewall, and add `[chat]` to Mormo's
   config, then restart Mormo.
5. Ask Mormo to "invite someone to the chat app", and open the link on your phone. On an iPhone, add the page
   to the Home Screen before joining, because Safari can otherwise clear its keys.

Run the script again after changing `chat/`. Don't add `/var/lib/chat` to any backup.

To remove it: `sudo systemctl disable --now chat-app`, take its import line out of the Caddyfile and reload
Caddy, and remove `[chat]` from Mormo's config. The app's name is `APP_NAME` in `chat/src/config.ts`.
