# Signal

Mormo has its own Signal number. A small program, signal-cli, runs on the server and holds that number's
keys, the way the app on a phone does. Mormo talks only to signal-cli, and only from the server itself.
[Setup](setup.md#2-mormos-signal-number) covers registering the number.

## Who can talk to it

- **Only you.** Your account is on a short allowlist (`[signal] allowed_uuids`). Messages from anyone else,
  and all group messages, are dropped before the model sees them. You get a heads-up about strangers, at
  most once an hour.
- **Your safety number is checked by hand at setup.** If it changes (a new phone, a reinstall, a SIM swap),
  Mormo stops accepting your messages and pages you, until you verify it again on the server.
- **Replies go to the first entry on the allowlist,** even if you list several.

## What you can send

| Kind | Limit | What happens |
|---|---|---|
| Photo (JPEG, PNG, GIF, WebP) | 5 MB | Sent to the model |
| PDF | 25 MB | Sent to the model |
| Video (MP4, MOV, M4V, WebM) | Signal's own, 100 MB | Kept on the server for `video_edit` ([video](tools.md#video)); the model only sees its name and size |
| Text, JSON, CSV | 200,000 characters | Read as text |
| Voice note | 20 minutes | Turned into text on the server ([voice notes](voice.md)) |
| Anything else, HEIC included | | Mormo says it can't read it |

The type comes from the file's contents, not its name. Edits, reactions and quoted replies are ignored.

## What Mormo sends

- **Plain text.** Long messages are split into parts of up to 1,800 characters. Files are attached.
- **Everything goes to the app as well.** [The app's settings](app.md#notifications) decide what Signal still
  gets.
- **With iMessage set up too,** replies go to whichever you last wrote on, and to the other if that fails.

## When something is down

- **Mormo restarts:** signal-cli keeps receiving, but a message that arrives during the restart may not
  reach Mormo. Send it again if you get no answer.
- **signal-cli is down:** you get an urgent alert in the app after two failed checks. A reply that can't be
  sent isn't sent again later, but it's in the app's chat.
- **Claude is down:** your messages are kept and answered in order ([models](models.md#when-the-api-fails)).

## Security

- signal-cli's local API has no password. It listens only on the server itself, a firewall rule
  (`deploy/firewall.sh`) refuses every user but `mormo`, and Mormo refuses an address that isn't local.
- The number's keys are in `/var/lib/mormo/signal`. They're also in the nightly backup, so anyone with a
  backup and its key could take over the number.
- Message text is never logged. It's kept in Mormo's database.

The code is `src/channels/signal.ts` and `src/agent/attachments.ts`. What's still weak is in
[ISSUES.md](../ISSUES.md), and [the original audit](archive/2026-12/SIGNAL.md) has the detail.
