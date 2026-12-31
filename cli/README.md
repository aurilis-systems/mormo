# The `mormo` command

Talk to Mormo from the server it runs on. It's the same conversation, tools and approval rules as in the app
or on Signal. It uses a local socket, `/run/mormo/cli.sock`, and nothing on the network.

```
mormo chat                       # talk to Mormo; Ctrl-D or /quit to leave
mormo chat "what's on tomorrow?" # send one message, print the reply
mormo status                     # uptime, version, mode, fleet, builds, approvals, today's spend
mormo approvals                  # pending approvals: batch, items, expiry
mormo approve K7RA               # approve with the code from the message on your phone
mormo approve K7RA except 2      #   or "only 1 3"
mormo deny K7RA                  # decline
mormo tasks                      # standing tasks
mormo reminders                  # pending reminders
mormo logs -f -n 100             # Mormo's log, redacted as on the ops page; --level warn
```

`status`, `approvals`, `tasks`, `reminders` and `logs` take `--json`. Colour is on only on a
terminal, and off whenever `NO_COLOR` is set. `--socket PATH` or `MORMO_SOCKET` points at another
socket.

## What it can and can't do

- **Approvals still need the code,** which goes to your phone and never shows here. A bare "yes" approves
  nothing.
- **While `mormo chat` is open,** replies come there only. Anything with an approval code or a file also goes to
  your phone. Alerts and build notices appear in the chat.
- **Nothing secret is shown:** no codes, keys or stored values. Logs are redacted, as on the ops page.

## Who can connect

Members of the `mormo-cli` group. Each of them can act as you, short of approving without a code, so keep it to
your own login. Mormo won't open the socket if its permissions are wrong, and the log says why
(`cli: not listening`).

## Install

On the server, as root. The service drop-in is needed because Mormo runs with `ProtectSystem=strict`
and can't otherwise create `/run/mormo`.

1. The group, with Mormo's user in it (so it can give the socket to the group) and your login:

   ```
   groupadd --system mormo-cli
   usermod -aG mormo-cli mormo
   usermod -aG mormo-cli <your-login>
   ```

   Group membership applies at your next login (or run `newgrp mormo-cli` in the current shell).

2. The service drop-in (`systemctl edit mormo`):

   ```
   [Service]
   RuntimeDirectory=mormo
   # Others may pass through /run/mormo to the socket, not list it.
   RuntimeDirectoryMode=0711
   SupplementaryGroups=mormo-cli
   ```

   then `systemctl restart mormo`. `ls -l /run/mormo/cli.sock` should show
   `srw-rw---- 1 mormo mormo-cli`.

3. The binary. It's static, so it can be built anywhere Go 1.22+ is installed:

   ```
   cd cli
   make build          # CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o mormo .
   install -m 0755 mormo /usr/local/bin/mormo
   ```

   (`make install` does both, on the server.)

To switch the socket off, set `[cli] enabled = false` in config.toml; `socket` and `group` there
change its path and group.

## Errors

- `… doesn't exist`: Mormo isn't running, or the drop-in from step 2 is missing.
- `permission denied …`: your login isn't in `mormo-cli` yet (step 1), or you haven't logged in again since.
- `nothing is listening …`: Mormo stopped or is restarting.

## Development

`make test` and `make vet` (Go); the server's tests are `test/cli.test.ts` (`npm test`). The
protocol is one JSON object per line each way, documented in `src/cli.ts`.
