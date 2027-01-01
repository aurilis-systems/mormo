# Third-party notices

What Mormo uses that other people made, and under which license. Mormo itself is under [Apache 2.0](LICENSE).
[NOTICE](NOTICE) is a different file: it's Mormo's own copyright notice, which the license asks anyone who passes
Mormo on to keep. Nothing here changes the license of Mormo or of anything listed.

Checked against `package-lock.json` and the installed packages on 2027-01-01.

## npm packages

None are in this repository: `npm ci` downloads them. Exact versions are in [package-lock.json](package-lock.json)
and not repeated here, because they change with every package update. Each package's own copyright and license text
is in its folder under `node_modules/`. Keep those texts if you pass on a copy of Mormo with its packages installed.

| Used directly | License |
|---|---|
| `@anthropic-ai/sdk` | Apache-2.0 |
| `@googleapis/calendar`, `@googleapis/gmail`, `google-auth-library` | Apache-2.0 |
| `bloodpdf` | MIT |
| `imapflow`, `mailparser` | MIT |
| `marked` | MIT, with parts from Markdown under BSD-3-Clause |
| `node-ical` | Apache-2.0 |
| `nodemailer` | MIT-0 |
| `smol-toml` | BSD-3-Clause |
| `viem` | MIT |
| `zod` | MIT |
| `typescript` (development) | Apache-2.0 |
| `tsx`, `@types/mailparser`, `@types/node`, `@types/nodemailer` (development) | MIT |

The packages those bring in are MIT, except:

| Brought in | License |
|---|---|
| `@opentelemetry/api`, `ecdsa-sig-formatter`, `gaxios`, `gcp-metadata`, `google-logging-utils`, `googleapis-common`, `temporal-spec`, `@typescript/*` | Apache-2.0 |
| `buffer-equal-constant-time`, `qs` | BSD-3-Clause |
| `url-template` | "BSD" in its package data; the text it ships is the 3-clause one |
| `split2` | ISC |
| `fast-sha256` | Unlicense |
| `@zone-eu/mailsplit` | MIT or EUPL-1.1+, whichever you choose |

Some packages contain other projects' code and ship its license texts: `@anthropic-ai/sdk` (a fork of `qs`),
`mailparser` (`dist/vendor/html.LICENSES.txt`), `ox` (`wasm/internal/`) and `typescript` (`NOTICE.txt`).

These name a license but ship no license file: `bloodpdf`, `@googleapis/calendar`, `@googleapis/gmail`,
`standardwebhooks`, `data-uri-to-buffer` and `@esbuild/*`. `bloodpdf` matters most, because Mormo sends it to your
browser for Export PDF. Its README says "MIT © 2026 İlyas Akın".

The command-line client in `cli/` and the chat app in `chat/` use no packages.

## Files in this repository

**Signing keys,** in `deploy/host/keys/`. They're public keys that belong to the projects below, and Mormo's license
doesn't cover them. They're here only so the [host updater](docs/host.md#updates) can check that a download really
comes from its makers. None of these projects endorses Mormo.

| File | Belongs to |
|---|---|
| `node.asc` | The Node.js release team |
| `signal-cli.asc` | AsamK, who makes signal-cli |
| `lighthouse.asc` | Sigma Prime, who make Lighthouse |

## Data and fonts

None of this is in the repository.

- **Map data** is © OpenStreetMap contributors, under the ODbL. **Wikipedia's** text is CC BY-SA.
  [Its own search](docs/own-search.md) says where both come from and which credit has to stay.
- **The astronomy picture page** shows NASA's picture of the day, with the copyright credit when NASA gives one. Many
  of those pictures belong to their photographers.
- **Berkeley Mono** is used only if you've installed it, under your own license for it. Without it, pages use the
  system's font.

Programs you install beside Mormo, such as Node.js, Caddy or ffmpeg, come under their own licenses.
