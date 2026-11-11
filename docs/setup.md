# First-time setup on ganymede

Commands run on ganymede unless marked "from the Mac". `sudo -u mormo` keeps files owned by the service user.

## 1. Host

```sh
ssh ganymede "sudo bash -s" < scripts/setup-ganymede.sh   # from the Mac: Node 24, signal-cli, mormo user, dirs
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
$SC -a +1MORMO updateProfile --given-name Mormo --avatar /opt/mormo/design/logo.png
echo 'MORMO_SIGNAL_ACCOUNT=+1MORMO' | sudo tee -a /etc/mormo/env
```

Send Mormo's number a message from your phone, then check the safety number. You trust it
explicitly, because the daemon never trusts new identities on its own:

```sh
$SC -a +1MORMO receive                 # shows your message and your ACI (uuid)
$SC -a +1MORMO listIdentities -n +1YOU # compare with Signal app → Mormo → View safety number
$SC -a +1MORMO trust -v '<safety number>' +1YOU
sudo systemctl enable --now signal-cli
```

## 3. Config and API key

```sh
sudo -u mormo cp /opt/mormo/config.example.toml /var/lib/mormo/config.toml && sudo -u mormo chmod 600 /var/lib/mormo/config.toml
sudo -u mormo editor /var/lib/mormo/config.toml      # numbers, your uuid, accounts
echo 'ANTHROPIC_API_KEY=sk-ant-…' | sudo tee -a /etc/mormo/env
sudo systemctl enable --now mormo && journalctl -u mormo -f
```

## 4. Work Google account

1. In a GCP project under the work org, set up an OAuth consent screen as **Internal**, enable the
   Gmail and Calendar APIs, and create an OAuth client of type **Desktop app**. Download the JSON.
2. On your Mac: `npm run auth:google -- client.json token.json`
3. Copy both files to `/var/lib/mormo/secrets/` (owner mormo, mode 600) and uncomment `[[google]]`.

## 5. Proton

- **Mail:** install Proton Mail Bridge (the `.deb` from proton.me). Run it once as mormo with `--cli`,
  log in, and copy the Bridge IMAP password into `secrets/proton-bridge-password`. Then run it as a
  service (`protonmail-bridge --noninteractive`). Bridge needs a paid Proton plan.
- **Calendar:** Proton Calendar → calendar settings → Share → "Share with anyone". Put the link
  in `secrets/proton-calendar-url`.
