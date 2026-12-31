# iMessage

Mormo reaches iMessage through a small relay on a Mac that stays on. The Mac is signed in to an Apple ID
of Mormo's own. The relay reads incoming messages from the Messages database and sends replies with
AppleScript. Mormo itself stays on the server.

```
 phone ──iMessage──▶ the Mac (Messages.app, Mormo's Apple ID)
                       │ relay: reads chat.db, sends via AppleScript
                       │ http://<mac tailnet ip>:8788 (token, the server only)
                       ▼
                     the server: Mormo (with Signal as fallback)
```

## What the relay accepts

Only messages that pass all of these, checked in the SQL that reads chat.db, so nothing
else on the Mac is ever read:

- **iMessage, not SMS or RCS.** Apple authenticates iMessage senders; SMS senders can be spoofed.
- **From one of the owner's handles** (`owner_handles`), in a **1:1 chat**. Group chats are ignored.
- **Incoming** (not sent from the Mac), and not a tapback or other reaction.
- Optionally, **sent to Mormo's Apple ID** (`mormo_handles`), if the Mac is signed in to several.

Attachments are served only if they belong to a message that passed. HEIC photos are converted
to JPEG on the Mac. Voice notes (.caf) go through the same Whisper transcription as Signal ones.

The server re-checks the service and handle on every event.

## What the relay can send

Only to the owner: the recipient is fixed in the relay's config, and the API has no "to" field.
A compromised server could message you, and no one else. Text and file paths are passed to
AppleScript as arguments, never spliced into the script.

## Locks on the API

1. It listens on the Mac's tailnet address only. The relay refuses `0.0.0.0`.
2. It answers only peers in `allowed_peers` (the server's tailnet address). Other peers get the connection closed.
3. Every request needs the 32-byte bearer token, compared in constant time.

Optionally, also add a Tailscale ACL that allows only the server to reach the Mac on 8788.

## Setup on the Mac

1. Sign in to Messages with Mormo's Apple ID. Turn off SMS forwarding to this Mac.
2. `brew install node`, clone this repo, then run:
   ```sh
   scripts/setup-relay.sh +1646XXXXXXX you@example.com
   ```
   Use your own handles: your phone number in E.164 format, and any Apple ID emails you message from.
3. Grant **Full Disk Access** to the node binary the script prints. On the first send, macOS asks
   whether node may control Messages: allow it.
4. Text Mormo's Apple ID from your phone, then run
   `node dist/relay/main.js --doctor`.
   It prints metadata only (service, chat type, receiving address), never message text.
   Put the `to=` value into `mormo_handles` in `~/.mormo-relay/config.json`, then restart:
   `launchctl kickstart -k gui/$(id -u)/io.pasiphae.mormo-relay`.
5. Copy the token to the server with the command the script printed. The token goes over ssh.

Keep the Mac awake: System Settings → Energy → "Prevent automatic sleeping", and set it to start
after a power failure.

## Setup on the server

Add this to `/var/lib/mormo/config.toml`:

```toml
[channel]
kind = "imessage"          # replies go to iMessage by default

[imessage]
relay_url = "http://100.x.y.z:8788"     # the Mac's tailnet address
owner_handles = ["+1646XXXXXXX"]
# token_file = "secrets/imessage-relay-token"   (default)
```

Keep `[signal]` configured: Mormo then listens on both. It replies on whichever channel you
last wrote on, and falls back to the other if a send fails, for example while the Mac is
restarting. A health check pages you if the relay stops answering.
To use Signal only again, remove `[imessage]`.

## Limits

- Messages has no typing indicator API, so iMessage won't show "typing…".
- Mormo learns about a message within about a second (the relay polls chat.db).
- If the Mac is off, messages wait in iCloud. The relay catches up from its cursor when
  it comes back, so nothing is lost or replayed.
