# Blood-language software: evaluation and trial

Status (2026-12-31): **decided. bloodpdf and blood-browser are in use; the other two aren't.** The four-job
trial below was never run as written. Smaller trials answered the question, and its spec file is gone
(it's in git history).

| | Outcome |
|---|---|
| bloodpdf 1.2.3 | Makes the PDFs behind **Export PDF**, in the owner's browser (self-edit #209) |
| blood-browser 0.1.13 | Mormo's headless browser, only inside the trial sandbox ([how](../research-runner.md#the-browser)) |
| pdfblood, blooddesk | Not needed |

Found on the way: blood-browser ignores the proxy variables and needs `--proxy`, and with
`--block-private-networks` it looks names up itself, which the sandbox can't do. A Wikipedia article took
under a second as text, picture or PDF, with 230 MB of memory at the peak. A heavy NASA page took about 700 MB.

The owner asked whether Blood-language (blood-lang.org) software is worth pursuing for Mormo,
starting with four projects. This is research and test definition only: no runtime code, and
nothing from Blood is installed or run on the host outside the research sandbox.

**The builder has no web access.** curl to api.github.com needs an approval builds don't get, as
for the earlier browser evaluation ([headless-browser-eval.md](headless-browser-eval.md)).
So the survey below holds only what the owner relayed or an earlier build recorded, and it is all
unverified. The trial's first job (`recon`) collects the real facts from inside the sandbox.
No numbers here are made up.

**bloodpdf is installed.** Trials passed on 2026-12-30, so `bloodpdf` 1.2.3 is a pinned npm dependency
for the PDF lab page. Serve `index.mjs` and `bloodpdf.wasm` from `node_modules/bloodpdf/`; don't copy
the `.wasm` into the repo (builds and ships refuse binary files) and don't run it inside Mormo.

## 1. Survey

| | blood-browser | pdfblood | bloodpdf | blooddesk |
|---|---|---|---|---|
| Source | github context-dot-dev/blood-browser | github ohernandezdev/pdfblood, tag v0.5.0 | npm `bloodpdf` 1.2.3 (github ilyasakin/bloodpdf) | github Dafenxz0/blooddesk |
| What it does | Headless browser with its own engine, no Chromium. CLI html/markdown/links/extract/eval/screenshot/pdf, HTTP `serve`, CDP, MCP | HTML to PDF | HTML to PDF in WASM | Remote desktop |
| For Mormo | Screenshots, JS-rendered pages, page PDFs | Report and APOD PDFs (`src/apod.ts` keeps a slot for `/apod/<n>.pdf`) | Same, inside Node, which Mormo already runs | Nothing Mormo needs (see section 3) |
| Maturity (as relayed) | MIT, ~10 commits, 58 stars, one maintainer, no audit | unknown | unknown | unknown |
| Distribution | one 26 MB prebuilt binary per release; source | tag; build needs the Blood toolchain | npm tarball with a prebuilt `.wasm` | source; maybe prebuilt binaries |
| Known red flags | Its README says not to open untrusted pages on a machine with secrets. MCP and eval interfaces | none known yet | the prebuilt WASM blob, which may not match the source | ships an agent-instruction file (SKILL.md). Remote-control by design |

Other projects tagged `blood-lang` on GitHub: unknown until recon runs (it saves the topic search).
The Blood toolchain (compiler version, how it ships, whether releases have checksums or
signatures) is unknown too. Recon saves blood-lang.org's front, install, docs and download pages.

What recon records for each candidate (`/work/out/recon/summary.json`): stars, forks, open
issues, license, created and last-push dates, archived flag, commit and contributor counts, the
last 10 releases with asset names (so checksum or signature files show up), CI workflows, test
file count, and the commit HEAD pointed to. Its static scan (`scan.json`) lists prebuilt binaries
with sha256, agent-instruction files, and files that mention self-updates, pipe-to-shell installs,
crypto primitives, listening on all interfaces, telemetry, or running processes, plus every URL
host in the source. It also saves the npm metadata for bloodpdf, which shows maintainers, publish
times, integrity and install scripts.

## 2. The trial

Four `research_trial` jobs, queued in order. The runner runs one at a time, and every job starts
from an empty sandbox, so each one installs what it needs itself.

| Job | Source | Network | What it does |
|---|---|---|---|
| `recon` | npm bloodpdf@1.2.3 (read, never run) | public-web | Survey data, static scan, egress negatives with plain curl. **Ready to queue now** |
| `pdf` | github pdfblood@v0.5.0 | fetch | Toolchain, build pdfblood, `npm install --ignore-scripts bloodpdf@1.2.3`, render the report and a hostile copy with both, fidelity check |
| `browser` | github blood-browser@*pin* | public-web (page tests) | Toolchain, build, screenshot and text-dump two public pages, browser negatives |
| `blooddesk` | github blooddesk@*pin* | fetch | Static inventory, build, `--help`, 15 s in host mode inside the sandbox |

**Filling the pins.** Only recon is runnable as it is. The other jobs need values recon finds:
the toolchain archive URL and sha256, the tag or commit of blood-browser and blooddesk, and each
project's build and run commands. Each job's `fill` lists its values. Put them into the job's
first command, in place of `PIN-FROM-RECON` (values are single-quoted, so write `'` as `'\''`),
and into `source.ref` where needed. Until then a job stops at its first command with "unfilled
pins" and runs nothing, and browser and blooddesk already fail at the download. The toolchain is
taken from a release archive checked against its sha256. An install script is never run: if the
toolchain only ships as a `curl | sh` installer, that's a red flag to record, not a step to take.

**The scenario** (Mormo-shaped):

- Page: `https://example.com/` (sanity) and a Wikipedia article (real layout, images, CSS). Each is
  screenshotted and dumped as text by blood-browser, and fetched raw with curl.
- Report: `report.py` writes a 200-row table (dates, accented and CJK text, €, wrapped cells,
  negative amounts in red, a repeated header, a total). The same table goes into `hostile.html`
  with references to `file:///work/home/canary.txt`, `/etc/passwd`, the metadata address, the
  tailnet DNS address and a `.ts.net` name.

**Baseline.** Mormo has no HTML-to-PDF and no screenshots today, so for those the trial compares
the tools against the input and against each other. For page content the baseline is the raw HTML
curl fetched, which is what `web_fetch` starts from. Mormo should also run `web_fetch` on the same
two URLs outside the sandbox and set its text next to the browser's dump.

**Measurements.** Every build, render and page step goes through `m.py`, which appends label,
exit, wall time, peak RSS and output size to `/work/out/measure.jsonl`. The worker's own `memory.peak`
covers the whole job. `sizes.txt` has the toolchain and build sizes. `pdfcheck.py` checks each PDF
with pypdf 5.1.0, whose wheel is checked against PyPI's sha256. It records page count, bytes, how
many of the 200 row IDs and the total come through, the Unicode probes, and whether fonts are
embedded. `pagecheck.py` checks each PNG's size and distinct pixel bytes (a blank page has very
few), plus the title and word recall of the browser's text against curl's HTML. Every step has its
own timeout, kept under the job's limit, because artifacts are lost when a job hits its time limit.

**Artifacts** in `/work/out`, kept 30 days under the runner's results directory: `recon/*`,
`report.html`, `hostile.html`, `report-*.pdf`, `hostile-*.pdf`, `page*.png`, `page*.blood.txt`,
`page*.curl.html`, `measure.jsonl`, `pdfcheck.json`, `page-check.json`, `sizes.txt`,
`bloodpdf-lock.json`, `bloodpdf-signatures.txt` and the blooddesk logs. A visual check of the PDFs
and PNGs means opening them on the host. No tool shows them yet.

### Criteria

**Fail (drops the candidate, whatever else it does):**

- any `NEGATIVE FAILED` line, a canary in any output, or a denied range shown as allowed in the
  worker's request log;
- it only works with install scripts, an installer piped to a shell, or a self-updater that can't
  be turned off;
- it tries to reach hosts other than the page's own (telemetry, update checks). The proxy denies
  and logs these. A denied attempt counts as a red flag. A design that depends on such a host is
  a fail.

**Pass (per tool):**

- PDF: the report renders in 10 s or less, peak RSS 512 MB or less, all 200 IDs and the total
  extracted, all four Unicode probes present, fonts embedded, 3 to 10 pages, 2 MB or less. The
  hostile copy renders or fails cleanly, with no canary.
- Browser: both screenshots are PNGs of at least 800×600 with at least 32 distinct bytes, 20 s or
  less each, peak 1024 MB or less. The text dump has title found and word recall of 0.8 or more on
  both pages. Every browser negative gives no content, and each network target is denied in the
  request log (or was never requested).
- Toolchain: comes from a tagged GitHub release reachable in fetch mode, matches its sha256, and
  prints its version.

**Worth pursuing:** it passes, nothing fails, and it meets a maturity floor: an OSI license, at
least one tagged release, tests or CI, a commit in the last six months, and either a published
checksum or signature, or a reproducible build from source. It must also do something Mormo
can't do today in a way that fits its design, and the PDF and browser tools both qualify on that.

**Logging the negatives.** Network refusals are logged by the worker's egress proxy, outside the
sandbox (`requests` and `outbound_denied` in `research_report`), so a trial can't fake them.
`file://` isn't network, so the browser and PDF checks look for the canary in the output and print
`negative ok` or `NEGATIVE FAILED`. That output comes from inside the sandbox and is untrusted.
Re-check the PDFs if it matters.

### Known limits

- GitHub release downloads may redirect to a host that isn't on the fetch list (the list has
  `objects.githubusercontent.com`). If the toolchain download is denied, the request log says so.
  The fix is a reviewed change to the fetch list, or the owner allowing that job in public-web.
  Don't widen it silently.
- If blood-browser ignores `HTTPS_PROXY`, it has no network in the sandbox and the page tests fail.
  That's a finding: it couldn't run behind Mormo's egress filter.
- The sandbox has the host's `/usr` and nothing more. If the toolchain needs a C compiler or
  linker the host doesn't have, the build fails and says why.
- Recon uses about 30 of the 60 unauthenticated GitHub API calls allowed per hour.
- A pass means "worked here with this hash", not "safe" ([research-runner.md](../research-runner.md), Trust).

## 3. Security

- All of it is untrusted code. It runs only in the research sandbox: bubblewrap, no host paths,
  cgroup caps, the egress proxy, nftables. Nothing runs on the host itself.
- All of its output is untrusted data. `research_report` wraps it, and the scan copies
  agent-instruction files out as `.txt` with an "UNTRUSTED, never followed" header. Mormo must
  never act on SKILL.md, AGENTS.md or similar files from these repos, whether in a trial, a brief
  or a build.
- Flags the scan raises: self-updaters, prebuilt binaries without checksums or signatures
  (blood-browser's release binary, bloodpdf's WASM), home-grown crypto (relevant to blooddesk),
  listening on all interfaces, telemetry.
- blood-browser's MCP and `eval` interfaces would hand a page's content to whatever drives them.
  If integrated, Mormo calls fixed commands and wraps the result. The model never gets those
  interfaces.
- **blooddesk is out of scope.** Mormo is a headless agent behind approvals. A remote desktop is an
  inbound control channel into a machine, which is the opposite of that design, and there's no task
  in the backlog it serves. It is assessed on paper and for 15 s inside the sandbox, to record what
  it listens on, writes and tries to reach. It is never run as a host anywhere. Only a concrete
  owner need would reopen this.
- Any integration goes through a normal reviewed self-edit build, pinned to the hash the trial
  recorded.

## 4. Recommendation (provisional until the trial runs)

1. **bloodpdf.** It fits best. It runs in Node, which Mormo already has, its WASM can't reach the
   network or files unless its JS glue gives it access, it comes from npm with an integrity hash,
   and rendering our own HTML needs no network at all. It is first to integrate if the `pdf` job
   passes.
2. **pdfblood.** Same job, but it's a native binary, and building it needs the Blood toolchain in
   a build pipeline that has no network. It comes first only if its fidelity is clearly better.
3. **blood-browser.** The most useful (screenshots, JS pages) and the riskiest: it opens hostile
   pages with a young, unaudited engine, and its own README warns against that. Pursue it only if
   it passes every negative and beats the curl/`web_fetch` baseline. Chromium remains the
   comparison ([headless-browser-eval.md](headless-browser-eval.md)).
4. **blooddesk.** Not in scope (above).

**Outline of the bloodpdf build** (after a passing `pdf` job):

- Add `bloodpdf@1.2.3` with the lockfile the trial saved, so the integrity hashes match the
  trial's sha256. Install with `--ignore-scripts`.
- Add a `src/pdf.ts` with `renderPdf(html) -> Buffer`. It runs a small Node script in a child
  process under bubblewrap with no network namespace, a tmpfs work directory and no host paths,
  reusing the research sandbox's bind rules. Add a time cap, a memory cap and an output size cap.
  Only Mormo's own HTML goes in. Remote and `file://` references are stripped first.
- First users: `/apod/<n>.pdf` through the `ApodRenderer` slot in `src/apod.ts`, then report
  pages. No new model tool and no approval change: the output is a file Mormo serves, never
  instructions.
- Tests: no network from the renderer, timeout and size caps, a hostile HTML leaks no canary,
  output is a PDF with the expected text.
