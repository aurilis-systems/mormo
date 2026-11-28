# Torrent fetch

Text Mormo a magnet link and it downloads the content behind a VPN, scans it, and texts you a
private tailnet link. Making it public is a separate step that always asks you first.

Tools: `magnet_fetch` (owner-direct only), `magnet_status`, `magnet_list`, `magnet_pin`,
`magnet_delete`, `magnet_publish` (always asks), `magnet_unpublish`. Code: `src/magnet-core.ts`
(shared), `src/magnet.ts` (Mormo's side), `src/magnet-worker.ts` (the worker),
`src/tools/magnet.ts`. Tests: `test/magnet.test.ts`.

## How it works

1. `magnet_fetch` validates the link and rebuilds it from the info hash, display name and
   http(s)/udp trackers only. Exact-source URLs, peer addresses and anything else in the link are
   dropped. Mormo writes a job file into the spool and replies with the job id.
2. The worker, a separate process running as its own user in a VPN-only network namespace, picks
   it up and hands it to aria2c. aria2c stops once the torrent's metadata is in. If the total size
   is over the per-download cap or doesn't fit the quota, the job is rejected before any content
   downloads. Mormo checks the size again when it sees the metadata.
3. Seeding stops when the download completes (`seed_ratio = 0`). With a ratio above 0 it seeds up
   to that ratio, for an hour at most.
4. On completion, Mormo copies the files out of the worker's directory into its own store
   (`/var/lib/mormo/magnet/<sha>/`). It sanitises the names, hashes the files as it copies, and
   writes every copy mode 0600, never executable. Archives aren't extracted. ClamAV then scans the
   copy, and Mormo texts you `https://mormo.pasiphae.io/m/<sha>`.
   - A single file's `<sha>` is its own sha256, so `sha256sum` matches it.
   - For several files, `<sha>` is the sha256 of a manifest: one line per file with its hash,
     size and path, sorted by path.
5. `/m/<sha>` is served only on the private host to tailnet peers. A multi-file torrent gets a
   file listing. Range requests work, so video seeks and streams. Only media, images, PDFs and
   plain text show in the browser; everything else downloads, and HTML and SVG never render.
   Anything ClamAV flagged always downloads.
6. Private copies are deleted after 30 days unless pinned (`magnet_pin`).

## Setup

All on ganymede, as root. The `deploy/` directory doesn't include these steps (the self-edit
pipeline isn't allowed to change it), so they're written out here.

### 1. Users and the spool

```sh
apt install aria2 clamav clamav-daemon
useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin mormo-torrent
groupadd --system mormo-magnet
usermod -aG mormo-magnet mormo
usermod -aG mormo-magnet mormo-torrent

install -d -o root          -g root         -m 0755 /srv/mormo-magnet
install -d -o mormo         -g mormo-magnet -m 2750 /srv/mormo-magnet/jobs   # Mormo writes, worker reads
install -d -o mormo-torrent -g mormo-magnet -m 2750 /srv/mormo-magnet/state  # worker writes, Mormo reads
install -d -o mormo-torrent -g mormo-magnet -m 2750 /srv/mormo-magnet/data   # worker writes, Mormo reads
```

The spool root belongs to root, so neither side can replace the other's directory. Mormo's home
(`/var/lib/mormo`, mode 0700) stays unreadable to `mormo-torrent`.

Then let Mormo write job files. `deploy/mormo.service` sandboxes Mormo's writes, so add the
jobs directory to its `ReadWritePaths` (an override works too) and restart Mormo:

```ini
# systemctl edit mormo
[Service]
ReadWritePaths=/srv/mormo-magnet/jobs
```

### 2. The VPN and its kill switch

The kill switch is a network namespace that holds only loopback and the WireGuard interface. The
tunnel's UDP socket stays in the host namespace, but inside the namespace there's no route out
except through the tunnel. If the tunnel goes down, the worker has no network at all, so its
traffic can't fall back to the home IP.

Put your VPN provider's WireGuard config at `/etc/wireguard/mormo-vpn.conf` (mode 0600, root).
Note its `Address` and `DNS` values. The commands below need the plain `wg` form of the config,
so `wg-quick strip` it. Then add a oneshot unit, `/etc/systemd/system/mormo-vpn.service`:

```ini
[Unit]
Description=VPN-only network namespace for the torrent worker
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/ip netns add mormo-vpn
ExecStart=/usr/sbin/ip -n mormo-vpn link set lo up
ExecStart=/usr/sbin/ip link add wg-mormo type wireguard
ExecStart=/bin/bash -c 'wg setconf wg-mormo <(wg-quick strip /etc/wireguard/mormo-vpn.conf)'
ExecStart=/usr/sbin/ip link set wg-mormo netns mormo-vpn
# Your provider's tunnel address, from the config's Address line.
ExecStart=/usr/sbin/ip -n mormo-vpn addr add 10.2.0.2/32 dev wg-mormo
ExecStart=/usr/sbin/ip -n mormo-vpn link set wg-mormo up
ExecStart=/usr/sbin/ip -n mormo-vpn route add default dev wg-mormo
ExecStop=/usr/sbin/ip netns delete mormo-vpn

[Install]
WantedBy=multi-user.target
```

For DNS inside the namespace, create `/etc/netns/mormo-vpn/resolv.conf` with the VPN's resolver
(`nameserver 10.2.0.1`, from the config's DNS line). The host's resolver (127.0.0.53) isn't
reachable from the namespace. If DNS fails there, trackers don't resolve; nothing leaks.

Any plain WireGuard config works; the worker never reads it, only checks it exists (it can't read
a root-only file, and that's fine). With Mullvad:

- Generate a config on mullvad.net (Account, WireGuard configuration, Linux), one server, and
  save it as `/etc/wireguard/mormo-vpn.conf` with `chmod 600`. Don't install the Mullvad app on
  ganymede: its own kill switch would cut the whole host off, not just the worker.
- Its `Address` line has an IPv4 and an IPv6 address (`10.x.y.z/32, fc00:bbbb:…/128`). Put the
  IPv4 one in the `ip -n mormo-vpn addr add` line above. The IPv6 one isn't needed: aria2c has
  IPv6 off.
- Its `DNS` line is `10.64.0.1`, so `/etc/netns/mormo-vpn/resolv.conf` is `nameserver 10.64.0.1`.
- The config uses one of your account's five device slots. Revoking that device on mullvad.net
  stops the tunnel; the worker then pauses everything and Mormo alerts you (below).
- `wg-quick strip` drops the `Address` and `DNS` lines, so the unit's `wg setconf` takes the rest
  unchanged.

### 3. The worker

Build Mormo as usual (`npm run build`), then add `/etc/systemd/system/mormo-magnet.service`:

```ini
[Unit]
Description=Mormo torrent worker (VPN only)
Requires=mormo-vpn.service
After=mormo-vpn.service

[Service]
User=mormo-torrent
Group=mormo-torrent
SupplementaryGroups=mormo-magnet
NetworkNamespacePath=/run/netns/mormo-vpn
BindReadOnlyPaths=/etc/netns/mormo-vpn/resolv.conf:/etc/resolv.conf
Environment=MORMO_MAGNET_SPOOL=/srv/mormo-magnet
Environment=MORMO_MAGNET_WG_CONFIG=/etc/wireguard/mormo-vpn.conf
Environment=MORMO_MAGNET_VPN_IFACE=wg-mormo
Environment=MORMO_MAGNET_MAX_BYTES=21474836480
ExecStart=/opt/node/bin/node /opt/mormo/dist/magnet-worker.js
Restart=on-failure
RestartSec=60
UMask=0027
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/srv/mormo-magnet/state /srv/mormo-magnet/data
InaccessiblePaths=/var/lib/mormo /etc/mormo
PrivateTmp=yes
PrivateDevices=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_UNIX AF_NETLINK
SystemCallFilter=@system-service

[Install]
WantedBy=multi-user.target
```

`systemctl daemon-reload && systemctl enable --now mormo-vpn mormo-magnet`.

The worker's environment:

| Variable | Meaning |
|---|---|
| `MORMO_MAGNET_WG_CONFIG` | Required. Path of the WireGuard config. Unset or missing: the worker refuses to start. |
| `MORMO_MAGNET_VPN_IFACE` | The tunnel's interface; defaults to the config's file name (`wg0.conf` → `wg0`). |
| `MORMO_MAGNET_SPOOL` | Defaults to `/srv/mormo-magnet`. |
| `MORMO_MAGNET_MAX_BYTES` | A per-download ceiling the worker enforces whatever a job asks (default 20 GB). |
| `MORMO_MAGNET_ARIA2` | aria2c's path, if not on `PATH`. |

The worker checks the VPN before it starts aria2c, then every 3 seconds. It refuses to start, or
force-pauses every download, unless all of these hold:

- the config path is set and exists;
- the tunnel interface is up with an address;
- no other interface (eth0, the home LAN) is visible.

The last check catches a worker started outside the namespace by mistake. When the worker refuses
to start, it writes why to `state/worker.json` and exits, and systemd tries again a minute later.
aria2c is also bound to the tunnel interface, with IPv6 and local peer discovery off.

### 4. ClamAV

`clamav-daemon` runs `clamd`. Mormo calls `clamdscan --fdpass`, which passes clamd open file
descriptors, so clamd doesn't need read access to Mormo's home. Keep signatures fresh with
`freshclam` (the clamav-freshclam service). clamd's default limits skip parts of very large files
(`MaxScanSize`, `MaxFileSize` in `/etc/clamav/clamd.conf`); raise them if you want big video files
scanned end to end, at the cost of time and memory. If the scanner isn't installed or fails, the
job is marked "not scanned": you can still use it privately, but it can't be published.

### 5. Mormo's config

```toml
[magnet]
spool = "/srv/mormo-magnet"
max_gb = 20          # per download; rejected as soon as the metadata arrives
quota_gb = 100       # total held plus in progress
seed_ratio = 0       # 0 stops seeding at completion; e.g. 0.5 seeds to half, for an hour at most
keep_days = 30       # private copies are deleted after this unless pinned
scan_command = ["clamdscan", "--fdpass", "--no-summary", "--infected"]
```

Without a `[magnet]` section the tools say torrent fetch isn't set up. The ops page shows VPN state,
disk use against the quota and active jobs (by id, never by name). Mormo raises an alert
(severity notify) if the VPN or the worker goes down while a job is waiting.

## Publishing

`magnet_publish(id, expires_in_days?)` always parks for your approval, whatever the conversation
holds. The approval pins the content hash. It shows the size and file count, the name the torrent
gives (marked as unchecked), and the private link so you can look first. It asks you to approve
only if you have the right to share the content: your own files, public domain, or an openly
licensed work. It goes through the legal check like other public actions. Only content ClamAV
scanned clean can be published.

- A single file goes to `https://share.pasiphae.io/m/<sha>`.
- Several files go to `https://share.pasiphae.io/m/<sha>/index.html`, a listing page, with the
  files under it.
- Publicly, only plain media, images, PDFs and text are served as such; everything else is an
  attachment download, so nothing in a torrent can run script on the share host.
- `expires_in_days` takes it down automatically (the hourly sweep). `magnet_unpublish` (by job id
  or URL) takes it down at once.
- Deleting the private copy doesn't remove a public one.

## Threat model

What it protects against, and how:

- **Your home IP reaching the swarm.** The worker's namespace has no interface but the tunnel,
  and the worker refuses to start if it can see any other. A dropped tunnel means no network, and
  the worker pauses everything. The same check catches a worker that's misconfigured or started by
  hand outside the namespace.
- **A malicious torrent or peer taking over the downloader** (an aria2c bug, a crafted file).
  It would have only the `mormo-torrent` user: no access to Mormo's home, database, secrets or
  vault, no capabilities, and only the tunnel for network. What it can write is the spool's
  `state/` and `data/`. Mormo treats both as hostile:
  - state files are parsed strictly and anything malformed is ignored;
  - names are sanitised, and wrapped as untrusted before the model sees them;
  - the copy-out walks the tree itself. It refuses symlinks, special files, hard-linked files and
    any file owned by Mormo's own user, and checks each file after opening it with `O_NOFOLLOW`.
    So a planted link can't trick Mormo into copying and serving its own files.
- **A magnet link in mail or on a web page.** `magnet_fetch` only runs in a turn your own message
  started. The legal pre-check also screens owner messages as usual.
- **Malware.** Nothing downloaded is ever executed or extracted. Copies are 0600. ClamAV flags
  known malware; flagged files only ever download (never open in the browser) and can't be
  published. ClamAV only knows known signatures: treat anything executable from a torrent as
  untrusted whatever the scan says.
- **Accidental publishing.** Nothing goes to the public bucket except through `magnet_publish`,
  whose approval is code-checked (a code you reply with, matched by Mormo's code, never the
  model). The private `/m/` route answers only to tailnet peers asking for the private host; a
  public name pointed at the server gets 403.
- **A disk filled up.** There's a per-download cap and a total quota. Both are checked as soon as
  the size is known and again when copying out, and the worker has its own ceiling.

What it doesn't protect against:

- **The VPN provider.** It sees the torrent traffic, though not who you are unless its account
  says so. Choose one accordingly.
- **Copyright.** Downloading or publishing a work you have no right to is still infringement. The
  approval asks, but it can't check.
- **Content addresses are public knowledge.** Anyone holding the same file can compute its
  sha256, and so the public URL. That only matters once something is published; it's why the
  private copy is served only on the tailnet.
- **Signatures ClamAV doesn't have yet.**
