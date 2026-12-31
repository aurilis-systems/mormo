# The astronomy picture page

NASA's Astronomy Picture of the Day, on your public site:

- `/apod`: today's
- `/apod/3`: three days ago, up to 365
- `/apod/2026-12-24`: any day since 1995-06-16

Each page has the picture (or a link, when it's a video), the explanation, the credit, and links to the days
before and after. "Today" is the date in New York, where NASA publishes. The code is `src/apod.ts`.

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

3. Optionally, put a free NASA key in `secrets/nasa-key`. Without it, NASA allows 30 requests an hour.

## How it stays safe

- It's a separate small server that reads nothing of Mormo's. The private pages trust requests from the server
  itself, so public traffic must never be proxied to them.
- Pictures come only from `apod.nasa.gov`, up to 20 MB. NASA's text is checked, clipped and escaped.
- Mormo asks NASA at most 60 times an hour, and remembers today's page for an hour and others for a day. If
  NASA is down, the last copy is shown.
