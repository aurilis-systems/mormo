# Torrents

Send Mormo a magnet link. It downloads the files behind a VPN, scans them for malware, and sends you a private
link. Making a download public is a separate step that always asks.

- "fetch this: magnet:?…" / "how's that download?" / "keep that one" / "delete it"
- "make that public for a week" asks first, and shows the size, the file count and a link to look.

## How it works

1. Mormo keeps only the link's hash, name and trackers, and queues the job. This works only from your own
   message, never from mail or a page.
2. A separate worker, whose only network is the VPN, downloads it with aria2c. Anything over the size limit is
   rejected before the content downloads, and seeding stops when it's done.
3. Mormo copies the files into its own store, checks and hashes them, and scans them with ClamAV.
4. You get a link that works on your tailnet. Private copies go after 30 days, unless you keep them.

Nothing downloaded is ever run or unpacked. Media, PDFs and plain text open in the browser, and everything
else downloads. Files that ClamAV flags, or couldn't scan, can't be published.

## What it protects

- **Your address.** The worker's network has nothing in it but the VPN tunnel. If the tunnel drops, it has no
  network at all. It also refuses to start if it can see any other connection.
- **Your data.** A torrent that takes over the downloader gets a user that can't read Mormo's files, and Mormo
  treats everything it leaves behind as hostile.
- **Your disk.** There's a limit per download and in total.

It doesn't hide the traffic from the VPN provider, and it can't check whether you have the right to download or
share something.

## Setup

On the server, as root.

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

With Mullvad:

- Generate a config on mullvad.net (Account, WireGuard configuration, Linux), one server, and
  save it as `/etc/wireguard/mormo-vpn.conf` with `chmod 600`. Don't install the Mullvad app on
  the host: its own kill switch would cut the whole host off, not just the worker.
- Its `Address` line has an IPv4 and an IPv6 address (`10.x.y.z/32, fc00:bbbb:…/128`). Put the
  IPv4 one in the `ip -n mormo-vpn addr add` line above. The IPv6 one isn't needed: aria2c has
  IPv6 off.
- Its `DNS` line is `10.64.0.1`, so `/etc/netns/mormo-vpn/resolv.conf` is `nameserver 10.64.0.1`.
- The config uses one of your account's five device slots. Revoking that device on mullvad.net
  stops the tunnel; the worker then pauses everything and Mormo alerts you (below).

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

The worker checks the VPN before it starts and every 3 seconds after. If a check fails it pauses everything,
or exits and tries again a minute later, with the reason in `state/worker.json`.

### 4. ClamAV

Installing `clamav-daemon` above is enough. Its default limits skip parts of very large files. Raise
`MaxScanSize` and `MaxFileSize` in `/etc/clamav/clamd.conf` to scan big videos in full.

### 5. Mormo's config

```toml
[magnet]
spool = "/srv/mormo-magnet"
max_gb = 20          # per download
quota_gb = 100       # everything held, plus what's downloading
seed_ratio = 0       # 0 stops at completion; 0.5 seeds to half, for an hour at most
keep_days = 30
scan_command = ["clamdscan", "--fdpass", "--no-summary", "--infected"]
```

The ops page shows the VPN, disk use and active jobs. You get an alert if the VPN or the worker goes down
while something is waiting.

The code: `src/magnet.ts` (Mormo's side), `src/magnet-worker.ts` and `src/magnet-core.ts`.
