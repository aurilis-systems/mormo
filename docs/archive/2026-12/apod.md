# APOD page

NASA's Astronomy Picture of the Day, public at:

- `https://public-mormo.pasiphae.io/apod` (today)
- `https://public-mormo.pasiphae.io/apod/<n>` (n days ago, 0 to 365)
- `https://public-mormo.pasiphae.io/apod/YYYY-MM-DD` (any day from 1995-06-16 to today)

The page shows the title, the date, the image (or a link to the video when that day is a video),
the explanation, the copyright credit when NASA gives one, and previous/next day links. It
uses the shared shell and stylesheet (docs/style-guide.md). Anything else under `/apod`, a
date before 1995-06-16, a future date or a day NASA has no picture for gives a plain 404.
"Today" is NASA's: the date in New York, where APOD turns over at midnight.

Code: `src/apod.ts`. Tests: `test/apod.test.ts`.

## How it works

- **Its own small server**, on `127.0.0.1:8791` (`[apod]` in config: `enabled`, `listen_host`,
  `listen_port`, `key_file`). It is not a route on the pages server: that one trusts loopback
  peers, so proxying public traffic to it would open every private route. The APOD server
  serves `/apod` only and reads nothing of Mormo's (no db, vault or private config).
- **NASA**: `api.nasa.gov/planetary/apod` with the key in `secrets/nasa-key` (under Mormo's
  home), or `DEMO_KEY` without it. When the API fails, the day's page on `apod.nasa.gov` is
  parsed instead.
- **Cache**: today's entry for an hour, other days for a day, in memory. When NASA is down, an
  expired copy is served; with no copy at all, a plain 502. Days with no APOD are remembered as
  404s. At most 60 upstream calls an hour (DEMO_KEY allows 30 per address), so a crawler walking
  every date can't spend the key; past that, only cached days are served.
- **Images** are proxied through `/apod/img/<date>.<ext>`, because the public host's CSP allows
  images from its own origin only. Only `https://apod.nasa.gov` URLs are fetched, at most 20 MB,
  image types only; the last 12 are kept in memory.
- **Untrusted text**: everything from NASA is checked field by field, clipped, and escaped on
  render. Video and full-size links go through `safeHref` and must be http(s). Videos are linked,
  not embedded: the public host allows no frames.

## Host step (once, by the owner)

The public host is Caddy serving static files (`scripts/setup-sites.sh`), so `/apod` needs one
addition in `/etc/caddy/Caddyfile`, inside the existing `public-mormo.pasiphae.io` block:

```
public-mormo.pasiphae.io {
    import mormo_site
    root * /srv/mormo-sites/public
    handle /apod* {
        reverse_proxy 127.0.0.1:8791
    }
}
```

Then `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile --envfile /etc/caddy/cloudflare.env`
and `systemctl reload caddy`. The site's headers (CSP, no-referrer, noindex) still apply to the
proxied page. Caddy's `Cache-Control: no-cache` replaces the server's own, so Cloudflare won't
cache it; the in-process cache keeps it fast either way. A static site named `apod` would be
hidden behind this route. This build doesn't change the setup script; until the block is
added, `/apod` on the public host is a 404 from Caddy.

To use a real NASA key (1000 calls an hour instead of 30), put it in `secrets/nasa-key`. It is
read on each call, so no restart is needed.

## Headless-browser seam

Page generation is `renderApodPage(view)`, typed `ApodRenderer`, and `ApodSite` takes the
renderer as a constructor argument. A later headless-browser step (an og image, or
`/apod/<n>.pdf`) renders that same HTML in a browser and returns the screenshot or PDF, as one
more branch in `ApodSite.handle`. The route, cache and renderer stay as they are. Today
`.pdf` paths are 404s.

The browser is meant to be blood-browser (github.com/context-dot-dev/blood-browser), but it isn't
wired in: its sandbox trial hasn't run (docs/headless-browser-eval.md). Add it only after a
go verdict there, and run it isolated: the page it loads is built from NASA's untrusted text.
