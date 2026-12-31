# Signal (deprecated)

> **Deprecated, 2026-12-31.** Signal was a quick way to talk to Mormo before it had an app. The
> [app](app.md) does everything Signal did, plus cards, passkey approvals and notifications. Signal still
> works where it's set up, but it gets no new features, only security fixes, and will be removed. New
> installs don't include it.

## Turning it off

1. Check that the app is enough: notifications arrive on your phone, and you have a passkey on a second
   device or know [how to make one](setup.md#3-the-app) from the server.
2. In the app's settings, set what Signal gets to **Nothing**, and live with that for a while.
3. In `config.toml`, delete `[signal]` and set `[channel] kind = "app"`.
4. `sudo systemctl disable --now signal-cli && sudo mv /etc/mormo/signal.env /etc/mormo/signal.env.off`,
   then `sudo systemctl restart mormo`. Without that file, nothing starts signal-cli again.
5. Later, if you're sure: unregister the number and delete `/var/lib/mormo/signal`. That can't be undone,
   and old backups still hold the number's keys.

## How it works

Mormo has its own Signal number. A small program, signal-cli, runs on the server and holds that number's
keys, the way the app on a phone does. Mormo talks only to signal-cli, and only from the server itself.
[Setting it up](#setting-it-up) covers registering the number.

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
  gets. Files are kept there too, for 30 days.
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

## Setting it up

Only for an install that already depends on it. Install signal-cli with `sudo bash setup-host.sh --signal`.

Mormo needs its own number: a cheap prepaid SIM or a VoIP number that can receive an SMS or a voice
call. Don't link it to your own Signal account, because that would let the server read all your chats.

```sh
SC="sudo -u mormo /opt/signal-cli/bin/signal-cli --config /var/lib/mormo/signal"
# Captcha: open https://signalcaptchas.org/registration/generate.html, solve it, copy the signalcaptcha:// link
$SC -a +1MORMO register --captcha 'signalcaptcha://…'      # add --voice for landline/VoIP numbers
$SC -a +1MORMO verify 123456
$SC -a +1MORMO updateProfile --given-name Mormo --avatar /opt/mormo/design/logo/mormo-logo-512.png
echo 'MORMO_SIGNAL_ACCOUNT=+1MORMO' | sudo tee /etc/mormo/signal.env && sudo chown root:mormo /etc/mormo/signal.env && sudo chmod 640 /etc/mormo/signal.env
```

The avatar and the pages' favicons are the PNGs `python3 design/logo/gen.py` makes (it needs PIL);
only the SVGs are in git, so run it once before `scripts/deploy.sh`. When the avatar file is there,
Mormo also sets it on every start.

Then add the section to `config.toml`:

```toml
[signal]
rpc_url = "http://127.0.0.1:7583"
account = "+1XXXXXXXXXX"            # Mormo's own Signal number
allowed_numbers = []
allowed_uuids = []                  # yours, from the steps below
```

Start the daemon (`sudo systemctl enable --now signal-cli`). From now on, talk to the account only
through the daemon's JSON-RPC: one-off `signal-cli` commands wait forever on the daemon's account lock.

```sh
# Only the mormo user may reach the daemon (deploy/firewall.sh), so call it as mormo:
rpc() { sudo -u mormo curl -s http://127.0.0.1:7583/api/v1/rpc -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}"; echo; }
rpc updateProfile '{"givenName":"Mormo","avatar":"/opt/mormo/design/logo/mormo-logo-512.png"}'
```

Verifying you: Signal hides phone numbers by default, so you arrive as a UUID (ACI), and that is what
goes in `allowed_uuids`. The daemon never trusts new keys, and the Signal app shows a safety number
only after both sides have sent a message. So:

1. Text Mormo "hi" from your phone. signal-cli holds the message back and logs your UUID as untrusted.
2. Trust that key provisionally and send one greeting: `rpc trust '{"recipient":"<uuid>","trustAllKnownKeys":true}'`,
   then `rpc send '{"recipient":["<uuid>"],"message":"Check the safety number now."}'`. Mormo still ignores
   you, because you're not on the allowlist yet.
3. Compare the safety number in the app (tap Mormo's name, then View safety number) with `rpc listIdentities '{}'`.
4. If they match: `rpc trust '{"recipient":"<uuid>","verifiedSafetyNumber":"<60 digits, no spaces>"}'`,
   add the UUID to `allowed_uuids`, then `sudo systemctl restart mormo`.
5. Registration lock, so nobody can take the number over: `rpc setPin '{"pin":"…"}'` (run it yourself; keep the PIN in your password manager).

## Code

The code is `src/channels/signal.ts` and `src/agent/attachments.ts`. What's still weak is in
[ISSUES.md](../ISSUES.md), and [the original audit](archive/2026-12/SIGNAL.md) has the detail.
