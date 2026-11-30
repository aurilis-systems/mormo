# mormo: the command line on ganymede

`mormo` talks to the running Mormo over a local unix socket, `/run/mormo/cli.sock`. It's one more
way for the owner to reach Mormo, like Signal or the dash chat, with the same conversation, tools
and approval rules. There is no TCP listener and nothing on the network.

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

- **Approvals still need the code.** The code goes to your phone (Signal, iMessage or the dash), never
  to the CLI: anything Mormo sends while you're in `mormo chat` arrives with codes masked as
  `[code on your phone]`. `mormo approve <code>` passes the code you type on as the reply
  `yes <code>`, checked by the same code as a chat reply. A bare "yes" typed in the CLI approves
  nothing, even right after an approval request.
- **Where replies go.** While you're talking in `mormo chat`, replies come there only. A message
  with an approval code or a file also goes to your phone, since the CLI can't show either. Close
  the chat, or write on Signal, and everything goes back to the phone as before. Messages Mormo
  sends while a chat is open (alerts, build notices) print inline.
- **Nothing secret crosses the socket:** no secret values, no codes, no keys. `logs` is the ops page's
  redacted tail (allow-listed fields only, errors scrubbed); `tasks` shows what kind of result a run
  had, not the result.

## Who can connect

The socket is mode `0660`, owned by Mormo's user and the group `mormo-cli`. Connecting to a unix
socket needs write permission on it, so only members of `mormo-cli` (and Mormo itself) get in; the
kernel checks that. Mormo checks the mode and group when it starts and doesn't listen if either is
wrong (the log says `cli: not listening` and why).

Two things differ from a plain reading of "root:mormo-cli, peer-credential checked": Mormo makes
the socket itself and can't give it to root, so its owner is `mormo`, which is already the process
on the other end; and Node.js has no way to read a unix peer's credentials, so the group permission
is the whole check. Every member of `mormo-cli` can act as the owner, short of approving without a
code: keep the group to your own login.

## Install

On ganymede, as root. The service drop-in is needed because Mormo runs with `ProtectSystem=strict`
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

   (`make install` does both, on ganymede.)

To switch the socket off, set `[cli] enabled = false` in config.toml; `socket` and `group` there
change its path and group.

## Errors

- `… doesn't exist`: Mormo isn't running, or the drop-in from step 2 is missing.
- `permission denied …`: your login isn't in `mormo-cli` yet (step 1), or you haven't logged in again since.
- `nothing is listening …`: Mormo stopped or is restarting.

## Development

`make test` and `make vet` (Go); the server's tests are `test/cli.test.ts` (`npm test`). The
protocol is one JSON object per line each way, documented in `src/cli.ts`.
