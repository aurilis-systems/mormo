# Headless browser evaluation

Status: **superseded on 2026-12-31. blood-browser was trialed and is in use, only inside the trial sandbox
([how](../research-runner.md#the-browser)).** What follows is the earlier verdict, made without a trial.

The owner asked for a headless browser for Mormo and named blood-browser
(github.com/context-dot-dev/blood-browser) as the candidate, with headless
Chromium (chrome-headless-shell / Playwright) and the current `web_fetch` as
comparisons. Phase 2 (tools, isolation, tests) was to happen only after a go
verdict from a real trial.

## What happened in this build

The builder sandbox blocks outbound network and downloads without approval.
`curl` to api.github.com was refused, so this build could not:

- look up blood-browser releases, pin a version or record a sha256,
- download either binary,
- fetch any of the trial pages.

So there are **no measurements in this doc**. Making up success rates,
timings or memory numbers would be worse than having none. The table below is
the trial plan, to be filled in from a real run (owner steps further down).

## What we know without a trial

From the project's README as relayed by the owner (not re-checked here, see
above):

| | blood-browser | chrome-headless-shell / Playwright | web_fetch (today) |
|---|---|---|---|
| License | MIT | BSD-3 (Chromium) / Apache-2.0 (Playwright) | n/a, Anthropic server tool |
| Maturity | ~10 commits, 58 stars | very mature, large security team | in production use |
| Security audit | none; README says don't open untrusted pages on a machine with secrets | sandboxed renderer, fast CVE fixes | runs on Anthropic's side, nothing runs on the host |
| JS rendering | own engine ("Blood"), no Chromium | full | none |
| Footprint | one 26 MB binary | ~100-150 MB headless shell plus system libs | none |
| Interfaces | CLI (html/markdown/links/extract/eval/screenshot/pdf), HTTP `serve`, CDP, MCP | CDP / Playwright API | tool call |
| Screenshots / PDF | yes | yes | no |

What follows from that:

- **blood-browser's own README says not to do what we would do with it**:
  open pages chosen from search results on a box that holds Mormo's DB, secret
  store and keys. Isolation (own user or container, egress filter) contains
  that, but a young engine without an audit is the most likely place for a
  parser bug, and a one-maintainer project with ten commits may not fix one
  quickly. Its compatibility with real news sites is unknown until tried; a
  non-Chromium engine is also more likely to be bot-blocked or to render
  heavy JS pages wrongly.
- **Chromium** is the safer engine to put under a hostile page. The cost is
  size and memory (expect a few hundred MB per page at peak) and more host
  setup. It would need the same isolation; its own sandbox doesn't replace
  ours, because Mormo's secrets are readable by the Mormo user, not the browser.
- **web_fetch** already covers static articles, GitHub READMEs and most news
  pages, with no code running on the host. A browser adds value only for
  JS-rendered pages, screenshots and PDFs. How often Mormo actually hits a
  page web_fetch can't read is the number that decides if this is worth
  building at all.

## Verdict

**Neither, for now.** Not because either option failed, but because there is
no trial data, and the owner's rule was to build Phase 2 only on a go. If
the trial is run, my expectation (to be confirmed or overturned by the data):

- Chromium (chrome-headless-shell, pinned, driven through Playwright or
  plain CDP) over blood-browser, unless blood-browser matches it on the trial
  pages. The reason is the security posture above, not features.
- If web_fetch already handles 13+ of the 15 pages, don't build a browser;
  add screenshots/PDF only if the owner actually wants them.

Nothing was changed in `src/` or `docs/architecture.md`, since Phase 2 didn't
start.

## Trial plan (owner steps)

Run this as a throwaway unprivileged user on the host (or any other machine
without secrets) so neither binary ever runs as `mormo` or near its files.
Edits use `sudo vim`; nothing here is curl | sh.

1. Make a trial user with no access to Mormo:

   ```
   sudo useradd --create-home --shell /bin/bash browsertrial
   sudo -iu browsertrial
   mkdir -p ~/bin ~/trial ~/out
   ```

2. Pin blood-browser. On the GitHub releases page, pick the newest tagged
   release (not `main`), download the Linux x86_64 asset into its own empty
   directory, and record the version and sha256:

   ```
   mkdir ~/dl-blood && cd ~/dl-blood
   # download the release asset from the releases page with a browser or:
   # curl -fLO https://github.com/context-dot-dev/blood-browser/releases/download/<TAG>/<ASSET>
   sha256sum <ASSET>          # write this down next to <TAG> below
   ```

   If the project publishes checksums, compare. Then copy the binary to
   `~/bin/blood` and `chmod 755` it.

3. Pin Chromium: `npx -y @puppeteer/browsers install chrome-headless-shell@<version>`
   inside `~/dl-chrome`, with an explicit version from
   googlechromelabs.github.io/chrome-for-testing (stable channel). Record the
   version and the sha256 of the `chrome-headless-shell` binary.

4. Pages (15). Pick the current article URLs at trial time:
   - 6 news articles, one each from the outlets `news_headlines` uses most
     (see the feed list in its config),
   - 2 JS-heavy pages (a single-page app, a page whose text is loaded by JS),
   - 2 airline flight status pages (the airlines the owner flies),
   - 2 GitHub READMEs,
   - 2 pages with a cookie banner / consent wall (EU news site),
   - 1 slow or very large page (to see timeouts and size).

5. For each page and each engine, record wall time and peak memory with
   `/usr/bin/time -v` (Maximum resident set size), and save the markdown:

   ```
   /usr/bin/time -v timeout 30 ~/bin/blood markdown '<URL>' > ~/out/blood-N.md
   ```

   For Chromium, `--dump-dom` with `timeout 30` is enough for a first pass;
   convert to markdown the same way for both before comparing. For web_fetch,
   ask Mormo to fetch the same URL and save its reply.

6. While blood-browser runs, watch what it touches:

   ```
   strace -f -e trace=file,network -o ~/out/blood-N.strace ~/bin/blood markdown '<URL>'
   ```

   Look for writes outside `/tmp` and the user's home, reads of `/etc`
   files beyond resolv.conf/hosts/certs, and connections to anything other
   than the page's hosts (telemetry, update checks). Also run it once against
   a URL that never responds (`http://10.255.255.1/`) to see whether it hangs
   past its own timeout.

7. Fill this table and send it back (or paste it into this doc):

   | # | URL kind | engine | ok? | markdown quality (1-5) | time s | peak MB | notes (blocked, banner text, hang) |
   |---|---|---|---|---|---|---|---|

   Also note: release tag + sha256 for both, last commit date and open issue
   count for blood-browser, and anything the strace showed.

8. Clean up: `sudo userdel -r browsertrial`.

With that table a later build can give a real verdict and, if go, do Phase 2:
an isolated browser user or container with egress limited to public HTTP(S)
(localhost, 100.64.0.0/10, private ranges and 169.254.169.254 blocked,
re-checked after every redirect), per-request timeout and memory cap,
`browse_page` / `browse_screenshot` / `browse_pdf` tools wrapped in
`<untrusted>` under the same URL rule as web_fetch, and the tests the owner
listed.

## First consumer: the APOD page

The public APOD page (docs/apod.md, `src/apod.ts`) is the first place a browser
would plug in: its HTML comes from `renderApodPage` behind the `ApodRenderer`
type, so an og image or `/apod/<n>.pdf` is one more branch that renders that
HTML in the browser. Nothing is wired yet; it waits on the verdict above.
