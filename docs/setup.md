# Setup

You need a Debian x86-64 server with systemd and Tailscale, `sudo` over ssh, and `MORMO_HOST` set to
its ssh name on your own computer. Steps 1 to 4 give you a working Mormo. The rest is optional, in any
order. [Configuration](configuration.md) lists every setting.

These steps assume a Mac. Commands run on the server unless marked "from the Mac". `sudo -u mormo` keeps
files owned by the service's user.

## 1. Host

```sh
ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-host.sh   # from the Mac: Node 24, signal-cli, mormo user, dirs
scripts/deploy.sh                                          # from the Mac: build and install
```

## 2. Mormo's Signal number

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

## 3. Config and API key

```sh
sudo -u mormo cp /opt/mormo/config.example.toml /var/lib/mormo/config.toml && sudo -u mormo chmod 600 /var/lib/mormo/config.toml
sudo -u mormo editor /var/lib/mormo/config.toml      # numbers, your uuid, accounts
echo 'ANTHROPIC_API_KEY=sk-ant-…' | sudo tee -a /etc/mormo/env
sudo systemctl enable --now mormo && journalctl -u mormo -f
```

## 4. The app

Passkeys and notifications need HTTPS, so the app needs a name, such as `mormo.example.com`:

1. In `config.toml`, set `[pages] listen_host` to the server's tailnet address (`tailscale ip -4`) and
   `base_url` to `https://mormo.example.com`. Restart Mormo.
2. Point the name's DNS record at the tailnet address, unproxied. It then resolves for anyone, but opens
   only on your tailnet.
3. Have Caddy serve it. The tailnet address isn't reachable from the internet, so Caddy needs a DNS plugin
   to get a certificate:

   ```
   mormo.example.com {
       bind 100.x.y.z
       tls {
           dns cloudflare {env.CF_API_TOKEN}
       }
       reverse_proxy 100.x.y.z:8787
   }
   ```

Mormo refuses requests that don't come from the tailnet.

Then text Mormo "send me an app passkey link", approve it, and open the link on your phone. Add the
app to the Home Screen to get notifications.

## 5. Google

1. In a Google Cloud project, set up an OAuth consent screen, enable the Gmail and Calendar APIs, and
   create an OAuth client of type **Desktop app**. With a Workspace account, make the consent screen
   **Internal**. Download the JSON.
2. From the Mac: `npm run auth:google -- client.json token.json`
3. Copy both files to `/var/lib/mormo/secrets/` (owner `mormo`, mode 600) and uncomment `[[google]]`.

## 6. Proton

- **Mail:** install Proton Mail Bridge (the `.deb` from proton.me). Run it once as mormo with `--cli`,
  log in, and copy the Bridge IMAP password into `secrets/proton-bridge-password`. Then run it as a
  service (`protonmail-bridge --noninteractive`). Bridge needs a paid Proton plan.
- **Calendar:** Proton Calendar → calendar settings → Share → "Share with anyone". Put the link
  in `secrets/proton-calendar-url`.

## 7. Documents, synced to your Mac

```sh
ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-vault.sh   # vault git repo + tailnet-only Syncthing; prints the server's device id
brew install syncthing && brew services start syncthing # on the Mac
```

Pair the two through each side's web API: on the Mac at 127.0.0.1:8384, with the API key from
`~/Library/Application Support/Syncthing/config.xml`; on the server at 127.0.0.1:8385, called with
`sudo -u mormo`. On the Mac:
- Set the listen address to the Mac's tailnet IP only.
- Turn off global and local discovery, relays and NAT.
- Add the host with its static tailnet address `tcp://<host tailnet ip>:22000`.
- Add folder `mormo-vault` at `~/Mormo` with a `.stignore` containing `.git`.

On the host, add the Mac's device id and share `mormo-vault` with it. Set `[vault] mac_path` to
the folder's full path on your Mac, so doc links open there.

## 8. Backups

Every night, and on `/backup`, Mormo saves the database, the vault's history, the config, secrets, the
env file, signal-cli's data and the files you sent. It encrypts them to a key whose private half stays
on your Mac, then uploads them. Give the upload key permission to create objects only, and have the
bucket expire them (90 days, say).

```sh
brew install age                                                    # on the Mac
umask 077; age-keygen -o ~/localonly/security/mormo/backup-identity.txt   # private key stays on the Mac
age-keygen -y ~/localonly/security/mormo/backup-identity.txt        # public key → [backup] recipient in config.toml
scripts/restore-test.sh                                             # proves the newest backup decrypts and is intact
```

Keep a second copy of `backup-identity.txt` somewhere safe (your password manager). Without it
the backups can't be decrypted. Restoring onto a new host means: decrypt, extract into
/var/lib/mormo, `git clone vault.bundle` into the vault path, put `etc-mormo-env` at
/etc/mormo/env, run setup-host.sh, setup-vault.sh and deploy.sh, and re-log Proton Bridge.

## 9. Other keys

Each is optional, and Mormo picks it up on the next request without a restart. Run this in your own
Terminal, with the file name from the table. It reads the key without showing it and puts it straight on
the server.

```sh
NAME=serpapi-key
ssh -t "$MORMO_HOST" "read -rsp 'Key: ' k; echo; printf %s \"\$k\" | sudo -u mormo tee /var/lib/mormo/secrets/$NAME >/dev/null; sudo chmod 600 /var/lib/mormo/secrets/$NAME; echo saved"
```

| For | File | Where to get it |
|---|---|---|
| Flight and hotel search | `serpapi-key` | serpapi.com, Dashboard, API key. The free tier is about 100 searches a month. |
| Hotel booking | `liteapi-key` | connect.nuitee.com, Developer tools. A `sand_` key is test mode. With a production key, bookings charge the card on that account. |
| Live flight status | `aeroapi-key` | FlightAware AeroAPI |
| Guardian articles | `guardian-key` | open-platform.theguardian.com/access, free |
| Astronomy picture | `nasa-key` | api.nasa.gov, free |

**Coinbase** uses a file. At portal.cdp.coinbase.com, create a Secret API key with **View only**
permission (not Trade or Transfer), the **ECDSA** algorithm, and an IP allowlist of just your server. Then
copy the download to the server and delete it:

```sh
ssh "$MORMO_HOST" 'sudo -u mormo tee /var/lib/mormo/secrets/coinbase-key.json >/dev/null && sudo chmod 600 /var/lib/mormo/secrets/coinbase-key.json && echo saved' < ~/Downloads/cdp_api_key.json && rm -P ~/Downloads/cdp_api_key.json
```

## Second users

Someone else can use the parts of Mormo you name, such as the briefs or the trading bot:

1. In the Tailscale admin console, share the server with them. Add the `autogroup:shared` rule from
   [tailscale-policy.hujson](tailscale-policy.hujson) to your policy, so they reach port 443 and nothing
   else. Without a rule, they can't connect at all.
2. Tell Mormo "add Sam to the portal with the library", approve, and forward them the link. It works once,
   within 24 hours, and sets up their passkey.
3. When they've connected, find their device's address with `tailscale status` on the server. Add it to
   `[portal] guest_ips` and restart Mormo, so that device can reach only their pages.

## More

- [Self-edits](self-edits.md#installing-it): let Mormo change its own code.
- **Voice notes:** run `scripts/setup-whisper.sh` on the server, as root ([voice](voice.md)).
- **Video editing:** `sudo apt install ffmpeg` (it brings ffprobe; `prlimit` is in util-linux, already
  there). Mormo uses `[voice] ffmpeg` and the `ffprobe` next to it, `/usr/bin` by default. Without them,
  `video_edit` says ffmpeg isn't installed. Edits work in `<home>/video-work` and need free disk space
  about the size of the result ([video](tools.md#video)).
- [iMessage](imessage.md), through a Mac that stays on.
- [The `mormo` command](../cli/README.md) on the server.
- **Static sites:** `scripts/setup-sites.sh`. The domains are set inside it, so edit them first.
- [Research trials](research-runner.md) and [torrents](magnet-fetch.md).
- [The host](host.md): firewall, hardening and automatic updates.
