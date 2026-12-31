# The astronomy picture page

NASA's Astronomy Picture of the Day, on your public site:

- `/apod`: today's
- `/apod/3`: three days ago, up to 365
- `/apod/2026-12-24`: any day since 1995-06-16

Each page has the picture (or a link, when it's a video), the explanation, the credit, and links to the days
before and after. "Today" is the date in New York, where NASA publishes. If today's isn't posted
yet, `/apod` shows the latest one, with its date. The code is `src/apod.ts`.

It reads one day at a time from `https://science.nasa.gov/wp-json/wp/v2/apod-basic/<YYMMDD>`, without a key.
The README of github.com/nasa/apod-api describes the fields. NASA took the old API
(`api.nasa.gov/planetary/apod`) offline on 2026-12-01, so a `secrets/nasa-key` file is no longer used.

## Setup

It's on by default (`[apod]`), and needs the public site from `scripts/setup-sites.sh`.

1. In `/etc/caddy/Caddyfile`, add this inside the public site's block:

   ```
   handle /apod* {
       reverse_proxy 127.0.0.1:8791
   }
   ```

2. Check and reload:

       caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile --envfile /etc/caddy/cloudflare.env
       systemctl reload caddy

## How it stays safe

- It's a separate small server that reads nothing of Mormo's. The private pages trust requests from the server
  itself, so public traffic must never be proxied to them.
- Pictures come only from `assets.science.nasa.gov` and `science.nasa.gov`, over https and up to 20 MB. A
  redirect to anywhere else is refused. NASA's text has its HTML removed, and is clipped and escaped.
- Mormo asks NASA at most 60 times an hour, and remembers today's page for an hour and others for a day. If
  NASA is down or takes over 8 seconds, the last copy is shown, or a short page with a link to NASA's site when
  there is none. NASA's answer is in the log, on the lines starting `apod:`.
