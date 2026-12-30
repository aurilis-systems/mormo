# First-time setup on the host

You need a Debian x86-64 server with systemd and Tailscale, `sudo` over ssh, and `MORMO_HOST` set to
its ssh name on your own machine. Steps 1 to 4 give you a working Mormo; the rest is optional.
[configuration.md](configuration.md) lists every setting.

Commands run on the host unless marked "from the Mac". `sudo -u mormo` keeps files owned by the service user.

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

Mormo serves the app and its private pages on `[pages] listen_host` and `listen_port`. Set
`listen_host` to the server's tailnet address (`tailscale ip -4`). Passkeys and push notifications
need HTTPS, so point a name at that address, have Caddy proxy it to Mormo, and set `base_url` to it.
Keep it off the public internet: Mormo refuses requests that don't come from the tailnet.

Then text Mormo "send me an app passkey link", approve it, and open the link on your phone. Add the
app to the Home Screen to get notifications.

## 5. Work Google account

1. In a GCP project under the work org, set up an OAuth consent screen as **Internal**, enable the
   Gmail and Calendar APIs, and create an OAuth client of type **Desktop app**. Download the JSON.
2. On your Mac: `npm run auth:google -- client.json token.json`
3. Copy both files to `/var/lib/mormo/secrets/` (owner mormo, mode 600) and uncomment `[[google]]`.

## 6. Proton

- **Mail:** install Proton Mail Bridge (the `.deb` from proton.me). Run it once as mormo with `--cli`,
  log in, and copy the Bridge IMAP password into `secrets/proton-bridge-password`. Then run it as a
  service (`protonmail-bridge --noninteractive`). Bridge needs a paid Proton plan.
- **Calendar:** Proton Calendar → calendar settings → Share → "Share with anyone". Put the link
  in `secrets/proton-calendar-url`.

## 7. Vault (docs synced to the Mac)

```sh
ssh "$MORMO_HOST" "sudo bash -s" < scripts/setup-vault.sh   # vault git repo + tailnet-only Syncthing; prints the host's device id
brew install syncthing && brew services start syncthing # on the Mac
```

Pair the two through each side's REST API: on the Mac at 127.0.0.1:8384, with the API key in
`~/Library/Application Support/Syncthing/config.xml`; on the host at 127.0.0.1:8385, called with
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

## Travel and news keys

Each is optional; Mormo picks a key up on the next request, with no restart. Run these in your own
Terminal (they read the key without echoing it, and it goes straight into the host's secrets).

```sh
# Google Flights search (Delta, United, everyone): serpapi.com → Dashboard → API key (free tier ~100 searches/month)
ssh -t "$MORMO_HOST" 'read -rsp "SerpApi key: " k; echo; printf %s "$k" | sudo -u mormo tee /var/lib/mormo/secrets/serpapi-key >/dev/null; sudo chmod 600 /var/lib/mormo/secrets/serpapi-key; echo saved'

# Hotel booking: connect.nuitee.com → Developer tools. A sand_ key is test mode (no charges);
# the production key appears after adding a card under Payment Methods, and bookings charge that card.
ssh -t "$MORMO_HOST" 'read -rsp "Nuitee/LiteAPI key: " k; echo; printf %s "$k" | sudo -u mormo tee /var/lib/mormo/secrets/liteapi-key >/dev/null; sudo chmod 600 /var/lib/mormo/secrets/liteapi-key; echo saved'

# Full-text Guardian articles: open-platform.theguardian.com/access → Developer key (free)
ssh -t "$MORMO_HOST" 'read -rsp "Guardian API key: " k; echo; printf %s "$k" | sudo -u mormo tee /var/lib/mormo/secrets/guardian-key >/dev/null; sudo chmod 600 /var/lib/mormo/secrets/guardian-key; echo saved'
```

Hotel bookings over `hotels.max_booking_usd` (default 1500) are refused in code, whatever the approval.

## Coinbase (read-only)

At portal.cdp.coinbase.com → API keys → Secret API keys → Create:
- **Permissions: View only.** Not Trade, not Transfer. Mormo only reads balances and deposit addresses.
- **Signature algorithm: ECDSA.**
- **IP allowlist: <the host's public address>**, so the key is useless anywhere else.

Download the JSON, then from the Mac (the file goes over ssh, nowhere else) and delete the download:

```sh
ssh "$MORMO_HOST" 'sudo -u mormo tee /var/lib/mormo/secrets/coinbase-key.json >/dev/null && sudo chmod 600 /var/lib/mormo/secrets/coinbase-key.json && echo saved' < ~/Downloads/cdp_api_key.json && rm -P ~/Downloads/cdp_api_key.json
```
