# Setup

This is one way to run Mormo: a Debian x86-64 server, with Tailscale as the private network and Caddy for HTTPS. It's
the one in daily use, so it's the best tested. For a LAN, another VPN or another proxy, read
[Ways to run it](deployments.md) first, then follow the same steps.

You also need `sudo` over ssh, and `MORMO_HOST` set to the server's ssh name on your own computer. Steps 1 to
3 give you a working Mormo that you talk to in its app. The rest is optional, in any order.
[Configuration](configuration.md) lists every setting.

These steps assume a Mac. Commands run on the server unless marked "from the Mac". `sudo -u mormo` keeps
files owned by the service's user.

## 1. Host

```sh
ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-host.sh   # from the Mac: Node, mormo user, dirs
scripts/deploy.sh                                          # from the Mac: build and install
```

## 2. Config and API key

```sh
sudo -u mormo cp /opt/mormo/config.example.toml /var/lib/mormo/config.toml && sudo -u mormo chmod 600 /var/lib/mormo/config.toml
sudo -u mormo editor /var/lib/mormo/config.toml      # your time zone, accounts
echo 'ANTHROPIC_API_KEY=sk-ant-…' | sudo tee -a /etc/mormo/env
sudo systemctl enable --now mormo && journalctl -u mormo -f
```

## 3. The app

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

Mormo refuses requests that don't come from the tailnet, or from [the network you name instead](deployments.md#another-network).

Then make a passkey. This prints a link that works once, within 15 minutes. Open it on your phone, with
Tailscale on:

```sh
sudo -u mormo env MORMO_HOME=/var/lib/mormo /opt/node/bin/node /opt/mormo/dist/app-link.js
```

Add the app to the Home Screen and turn on notifications in its **Settings**. Notifications are how Mormo
reaches you, so check that the test one arrives. For another device later, ask Mormo for "an app passkey
link". If you lose every passkey, run the command again.

## 4. Google

1. In a Google Cloud project, set up an OAuth consent screen, enable the Gmail and Calendar APIs, and
   create an OAuth client of type **Desktop app**. With a Workspace account, make the consent screen
   **Internal**. Download the JSON.
2. From the Mac: `npm run auth:google -- client.json token.json`
3. Copy both files to `/var/lib/mormo/secrets/` (owner `mormo`, mode 600) and uncomment `[[google]]`.

## 5. Proton

- **Mail:** install Proton Mail Bridge (the `.deb` from proton.me). Run it once as mormo with `--cli`,
  log in, and copy the Bridge IMAP password into `secrets/proton-bridge-password`. Then run it as a
  service (`protonmail-bridge --noninteractive`). Bridge needs a paid Proton plan.
- **Calendar:** Proton Calendar → calendar settings → Share → "Share with anyone". Put the link
  in `secrets/proton-calendar-url`.

## 6. Documents, synced to your Mac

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

## 7. Backups

Every night, and on `/backup`, Mormo saves the database, the vault's history, the config, secrets, the
env file and the files you sent. It encrypts them to a key whose private half stays
on your Mac, then uploads them. Give the upload key permission to create objects only, and have the
bucket expire them (90 days, say).

```sh
brew install age                                                    # on the Mac
umask 077; age-keygen -o ~/localonly/security/mormo/backup-identity.txt   # private key stays on the Mac
age-keygen -y ~/localonly/security/mormo/backup-identity.txt        # public key → [backup] recipient in config.toml
export MORMO_BACKUP_BUCKET=your-bucket                              # and MORMO_GCLOUD_CONFIG, if it isn't your default
scripts/restore-test.sh                                             # proves the newest backup decrypts and is intact
scripts/restore-test.sh --install                                   # the same every week, by itself
```

The weekly one runs when the Mac is awake, and shows a notification if a restore fails. Mormo hears of each
success through a value only a decrypted backup has, so the Mac needs no login to the server. Once it has
heard of one, it alerts you when the newest backup known to restore is more than 10 days old.

Keep a second copy of `backup-identity.txt` somewhere safe (your password manager). Without it
the backups can't be decrypted. Restoring onto a new host means: decrypt, extract into
/var/lib/mormo, `git clone vault.bundle` into the vault path, put `etc-mormo-env` at
/etc/mormo/env, run setup-host.sh, setup-vault.sh and deploy.sh, and re-log Proton Bridge.

## 8. Other keys

Each is optional, and Mormo picks it up on the next request without a restart. Run this in your own
Terminal, with the file name from the table. It reads the key without showing it and puts it straight on
the server.

```sh
NAME=serpapi-key
ssh -t "$MORMO_HOST" "read -rsp 'Key: ' k; echo; printf %s \"\$k\" | sudo -u mormo tee /var/lib/mormo/secrets/$NAME >/dev/null; sudo chmod 600 /var/lib/mormo/secrets/$NAME; echo saved"
```

| For | File | Where to get it |
|---|---|---|
| Web, flight and hotel search | `serpapi-key` | serpapi.com, Dashboard, API key. The free tier is 250 searches a month. The last 40 are kept for flights and hotels; web searches then use Anthropic's. |
| Hotel booking | `liteapi-key` | connect.nuitee.com, Developer tools. A `sand_` key is test mode. With a production key, bookings charge the card on that account. |
| Live flight status | `aeroapi-key` | FlightAware AeroAPI |
| Guardian articles | `guardian-key` | open-platform.theguardian.com/access, free |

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
- [iMessage](imessage.md), through a Mac that stays on. [Signal](signal.md) is deprecated, so don't set it up.
- [The `mormo` command](../cli/README.md) on the server.
- **Static sites:** `scripts/setup-sites.sh`. The domains are set inside it, so edit them first.
- [Research trials](research-runner.md) and [torrents](magnet-fetch.md).
- [The host](host.md): firewall, hardening and automatic updates.
