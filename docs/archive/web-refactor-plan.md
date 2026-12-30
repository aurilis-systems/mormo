# Web refactor plan: one private app

Status: build 1 (shell, login, nav) shipped in #58. The rest is plan only; each build in section
6 is its own self-edit.

Before #58, Mormo's private web was about a dozen separate surfaces on the tailnet pages server
(`src/pages.ts`, mormo.pasiphae.io). Each one has its own signed link, and there was no shared
navigation. That doesn't scale to the multi-user plan (one isolated cell per user, plus a company
control plane). The owner approved merging every private surface into **one private app**: one
owner passkey login, and five sections under a shared nav: **home, ops, work, library, money**.

#58 put the frame in place: the owner signs in with a passkey at `/app/login`, home is `/`, and
the other sections are `/app/ops`, `/app/work`, `/app/library` and `/app/money`. Since #71
a section with one page shows it (ops, in place) or goes to it, and one with several lists the
old signed pages with a live line each. The owner has since taken money off the nav: it reads
home · ops · work · library · chat, and `/app/money` still opens by its URL. chat is a plain
link out to the chat app, not a section. The builds that remain move those pages into the app one
section at a time.

These stay public and unchanged: share.pasiphae.io pages (`src/share.ts`), public-mormo sites
(`src/sites.ts`), and the public status page (`src/status-page.ts`).

Rules for every build below:

- Every link Mormo has already sent keeps working, by redirect or by serving it in place.
- Approvals stay code-checked over the owner's channel. The app never approves anything.
- Untrusted content stays escaped/wrapped as it is today.
- Everything private stays tailnet-only.

## 1. Inventory

Mormo serves HTTP from one process, the pages server in `src/pages.ts`. Every request goes
through the same steps, in this order:

1. The tailnet peer check.
2. The portal guard (`Portal.allowed`, `src/portal.ts`).
3. Prefix routes registered with `pages.route()` in `src/main.ts`. A route for `/` matches the
   root path only (#58); every other prefix matches by `startsWith`.
4. The built-in paths in `Pages.start`.

The iMessage relay (`src/relay/server.ts`: `/health`, `/events`, `/send`) is a separate process
on the Mac, called by Mormo. It's not a web surface and is out of scope. Caddy serves the sites
hosts straight from disk; Mormo's process never serves them.

Auth column:

- **tailnet**: the peer check alone.
- **signed key**: `?k=`, an HMAC of the path from `secrets/link-key` that never expires.
- **slug**: an unguessable random path segment.
- **one-time**: a single-use token in the path.
- **passkey**: a portal session cookie from a passkey sign-in, or a per-action passkey assertion.
- **app session**: the owner's `mormo_session` cookie from an app passkey sign-in (`src/app.ts`),
  checked against the app's sessions table on every request.
- **+private host**: `privateRequest` in `src/ops.ts`: the Host must be the private host and
  nothing was forwarded from off the tailnet.

| Path | Module | Auth | Shows | Links emitted by |
|---|---|---|---|---|
| `/` | `src/app.ts` (`appRoute`, home) | app session; +private host | App home (#58): links to the latest brief and the ops page | the app nav, `/app/login` after sign-in |
| `/app/ops`, `/app/work`, `/app/library`, `/app/money` | `src/app.ts` (`sectionView`, `sectionPage`) | app session; +private host | Sections (#58, #71): one with a single page shows it (`/app/ops` renders the ops page in place) or redirects to it (money, to the bot dashboard when the node is configured); one with several is an index of links, each with a live line | the app nav |
| `/app/login` | `src/app.ts` (`handleLogin`) | tailnet; +private host; only an owner passkey completes it | Owner passkey sign-in; sets the session cookie | redirect from any app page without a session |
| `/app/enroll/<token>` | `src/app.ts`, `src/bot/passkey.ts` | one-time (15 min, owner tokens only); +private host | Registers an owner passkey for the app | `app_passkey_link` (texted straight to the owner, never shown to the model) |
| `/apod`, `/apod/<n>`, `/apod/<YYYY-MM-DD>`, `/apod/img/<date>.<ext>` | `src/app.ts` (`apodRoute`), `src/apod.ts` (`ApodSite`) | app session; +private host | Private preview of the public APOD page: the same site object, render and NASA cache as the loopback listener for the public host (docs/apod.md) | none (typed by the owner) |
| `/home` | `src/reports.ts` (`homePage`) | signed key | Old landing page: recent reports, briefs, activity, archive links | `report_publish` (`homeLink`), report pages |
| `/reports`, `/reports/<id>` | `src/reports.ts`, `src/report-template.ts` | signed key (per id; archive has its own) | Weather, flight, news and chart reports; archive with search | `report_publish`, `price_chart`, `/home`, `/app/library` |
| `/briefs`, `/briefs/<id>` | `src/briefs.ts` | signed key | Published briefs and their archive, in the chosen brief theme | `brief_publish`, `brief_list`, `/home`, `/`, `/app/library` |
| `/briefs/designs`, `/briefs/designs/<theme>` | `src/brief-designs.ts` | app session; +private host | Brief design gallery: the latest brief in each theme, and the switch (POST, same-site only) | `brief_theme` |
| `/briefs/font/<file>` | `src/briefs.ts`, `src/brief-font.ts` | tailnet; portal briefs area | Berkeley Mono for the brief themes, only the installed files | brief pages' CSS |
| `/ops` | `src/ops.ts` | signed key, or portal session (limited view); +private host | Live ops: turns, tool calls, loops, builds, tasks, approvals, spend, host, log tail. bort sees bot, host and build status only. On the design system (`src/ui`, docs/design-system.md): one row per loop, build and task, no per-row labels | `ops_link`, `/`, `/app/ops` |
| `/statusboard` (#49, not on main) | `src/status-page.ts` (`StatusBoard`) | signed key; +private host | Private status charts: fleet uptime, activity, loops, changelog, spend, tasks, approvals funnel, triage mix | `ops_link` (`status_url`) once #49 lands |
| `/activity` | `src/activity.ts` | signed key | Activity log: approvals, self-edits, actions | `activity_log`, `/home`, `/app/work` |
| `/changes`, `/changes/<id>`, `/changes/<id>/diff`, `/changes/<id>/log/<name>` | `src/changes.ts` | signed key (index and each id signed separately; sub-pages carry the id's key) | Self-edit index, review page, raw diff, build logs | build/ship/timeout notices in `src/main.ts`, `code_changes`, `/ops`, `/activity`, `/app/work` |
| `/v/<path>` | `src/pages.ts` | signed key (its own `v:` prefix) | Read-only vault doc | `doc_create`/`doc_read`/`doc_edit`/`doc_list`/`doc_search`/`doc_history`, `/activity`, `/status/detail` |
| `/p/<slug>` | `src/pages.ts` (`publish`) | slug | Private markdown pages, file galleries, full-text approval previews | `page_publish`, `file_publish` (galleries), `fullTextLink` in `src/tools/types.ts` |
| `/f/<slug>/<name>` | `src/pages.ts` (`publishFile`) | slug | Single private files (90 days), and images inside galleries | `file_publish` |
| `/m/<sha>`, `/m/<sha>/<file>` (only with `[magnet]`) | `src/magnet.ts` (`Magnets.handle`) | private host on the tailnet; the content hash is the key | Torrent downloads after the ClamAV scan: file list, files with range requests | `magnet_fetch` completion text, `magnet_status`, `magnet_list` |
| `/vault-share/` | `src/vaultshare.ts` (owner page) | signed key | Create, revoke and log end-to-end encrypted vault shares to portal users | `vault_share_link` |
| `/portal/vault/` | `src/vaultshare.ts` (recipient page) | passkey (portal session, enrolled user) | A portal user's received shares | link on bort's side |
| `/bot/` | `src/bot/web.ts` | signed key (owner) or portal session; every control needs a fresh passkey assertion | Trading bot dashboard: balances, position, trades, P&L, controls | `bot_status` (`dashboardLink`), `/app/money` |
| `/bot/challenge`, `/bot/act` | `src/bot/web.ts` | same as `/bot/` plus the passkey assertion bound to the action | Control API for the dashboard | the dashboard page |
| `/bot/enroll/<token>` | `src/bot/web.ts`, `src/bot/passkey.ts` | one-time (15 min owner, 24 h portal invite) | Passkey registration | bot enrolment text, `portal_invite` |
| `/bot/login` | `src/bot/web.ts` | tailnet; owner passkeys refused | Portal user passkey sign-in | `portal_invite` text (`signInUrl`) |
| `/s/<token>` | `src/secrets.ts` | one-time | Secret entry form, or a one-time reveal | `secret_request_link`, `secret_reveal` |
| `/dash/chat`, `/dash/file/<id>`, `/dash/alerts/ack` | `src/dash.ts` | ECDSA-signed requests from registered devices | pasiphae-dash's chat channel API | none (the dash app calls it) |
| `/status` | `src/pages.ts` | tailnet (portal guests blocked by the guard) | JSON health summary | none |
| `/status/detail` | `src/pages.ts` | bearer token (dash token) | Richer JSON for pasiphae-dash's Mormo tab | none |
| `/healthz` | `src/pages.ts` | tailnet | `ok` | none |
| `/favicon.ico`, `/favicon.svg`, `/apple-touch-icon.png` | `src/pages.ts` (`icons`) | tailnet | The logo | none |

The `/bot/` routes exist only when the Ethereum node is configured. The passkey store
(`Passkeys`, `src/bot/passkey.ts`) no longer does: #58 builds it before the `if (chain)` block in
`src/main.ts`, so app sign-in works without the node. The bot and the app share it, so a passkey
already registered for the bot dashboard also signs in to the app.

Public, not served by Mormo's process (unchanged by this plan):

| Host | Module | Shows | Links emitted by |
|---|---|---|---|
| share.pasiphae.io `/m/…` | `src/share.ts` (GCS bucket) | Public pages and files | `share_publish`, `file_publish` with `public: true` |
| preview-mormo.pasiphae.io | `src/sites.ts` via Caddy (tailnet only) | Site previews the owner tries first | `site_publish` |
| public-mormo.pasiphae.io | `src/sites.ts` via Caddy | Public sites | `site_go_public` |
| public-mormo.pasiphae.io `/status/` | `src/status-page.ts` | Public status page, allowlisted fields only | none (written by code) |

Previews are on a different host from the app, and the plan keeps them there. A site's scripts
must never become same-origin with the private app. The library section can list previews and
link to them, but it never embeds them.

### Discrepancies with docs/archive/AUDIT.md and docs/architecture.md

- AUDIT.md's route table leaves out several routes. Missing: `/bot/` and its sub-paths, `/s/`
  (one-time links), `/healthz`, `/status/detail` (bearer token), the icon files, and #58's `/`
  and `/app/*`.
- AUDIT.md R2 lists the routes that lack `privateRequest`, but it also leaves out `/bot/`,
  `/s/` and `/dash/`. Only `/ops` and, since #58, `/` and `/app/*` run the check.
- architecture.md says every page on mormo.pasiphae.io needs a signed link. That isn't true for:
  - `/p/` and `/f/` (slug)
  - `/s/`, `/bot/enroll/` and `/app/enroll/` (one-time)
  - `/bot/login`, `/app/login`, `/status` and `/healthz` (tailnet only)
  - `/` and `/app/*` (app session)
  - `/dash/` (device signatures)
- architecture.md's private web diagram doesn't show `/vault-share/`, `/dash/`, `/p/`, `/f/` or
  the app.
- architecture.md labels bort's portal as `/bot/, /portal/`. The portal paths actually are
  `/bot/`, `/ops` (limited view) and `/portal/vault/` (`PORTAL_PATHS`).
- AUDIT.md says the public status page is rewritten every minute. That is true on main; #49
  changes it to every 15 s (`REFRESH_S`).
- The owner's list includes the statusboard as an existing surface. It isn't on main: it exists
  only in #49, which hasn't shipped. So no `/statusboard` links have been sent yet.
- "File links/galleries" are not their own route: a gallery is a `/p/` page that embeds `/f/`
  images. "Previews" are Caddy's preview host, not the pages server.
- The bot dashboard's header comment says it's "behind a signed link like the other private
  pages". It does take the signed link, but like the others it lacks `privateRequest` (R2).

## 2. Route map

#58 settled where the sections live: under `/app/`, with home at `/`. New paths live on the same
private host and the same origin. A redirect is a 302 inside the pages server. The redirect keeps
a valid old key working (section 3). An invalid or missing key still gets the same 404 as today,
so the old paths reveal nothing new.

| Old | Section | New |
|---|---|---|
| `/home` | home | `/` (build 1b) |
| `/ops` | ops | `/app/ops` (the ops page itself, inside the shell) |
| `/statusboard` (#49) | ops | `/app/ops/status` |
| `/changes`, `/changes/<id>[/diff\|/log/<name>]` | work | `/app/work/changes`, `/app/work/changes/<id>[/diff\|/log/<name>]` |
| `/activity` | work | `/app/work/activity` |
| `/briefs`, `/briefs/<id>` | library | `/app/library/briefs`, `/app/library/briefs/<id>` |
| `/reports`, `/reports/<id>` | library | `/app/library/reports`, `/app/library/reports/<id>` |
| `/v/<path>` | library | `/app/library/vault/<path>` |
| `/p/<slug>` | library | stays at `/p/<slug>` (see below); listed under `/app/library/pages` |
| `/f/<slug>/<name>` | library | stays at `/f/<slug>/<name>`; listed under `/app/library/files` |
| `/vault-share/` | library | `/app/library/shares/` |
| `/bot/` (owner) | money | `/app/money/bot/` |
| (new) | money | `/app/money` (bot summary, wallets, spend; read-only views of data Mormo already has) |
| `/bot/` (portal session) | portal | stays at `/bot/` |
| `/bot/login`, `/bot/enroll/<token>` | portal | stay |
| `/portal/vault/` | portal | stays |
| `/s/<token>` | outside the app | stays: a one-time form, opened from a text |
| `/dash/*` | outside the app | stays: a device API, not a page |
| `/status`, `/status/detail`, `/healthz`, icons | outside the app | stay: machine endpoints |
| share, public-mormo, public status | public | unchanged |

`/ops` keeps serving in place rather than redirecting while bort uses it: `PORTAL_PATHS` names
it, and a portal session must keep getting the limited view there (section 3).

`/p/` and `/f/` stay where they are, because gallery pages already on disk embed `/f/` URLs. The
pages also have no database record to redirect from. The slug remains the capability for one item.
The library index needs a session, and it adds a small `published` table: slug, title, kind
(page, gallery, file, preview), and time. Full-text approval previews are kept out of that index
(AUDIT P1).

Also kept at the old paths: `/bot/` for bort, because his device bookmarks it and `PORTAL_PATHS`
names it.

## 3. Shared pieces

### Owner passkey session (shipped in #58)

What #58 built, in `src/app.ts`:

- Sign-in at `/app/login` with the shared `Passkeys` store. Its own challenge purpose
  (`app_login`), so a bot challenge can't sign in, and `verify` accepts only an `OWNER`
  credential. `/bot/login` still refuses the owner.
- `Passkeys` built outside the `if (chain)` block, so it no longer needs the Ethereum node.
- An `app_sessions` table with a `user` column. It stores only a hash of each token and is
  checked on every request; `session()` accepts only the owner's rows for now. The portal keeps
  its own `portal_sessions` table and cookie, so the portal's rule "any portal cookie means only
  portal paths" stays intact.
- Cookie: `mormo_session; Path=/; HttpOnly; Secure; SameSite=Lax`. Lax, not Strict, because
  opening the app from a link in the chat is a cross-site navigation, and the app's pages are
  read-only GETs. Sign-in never relies on the cookie.
- Lifetime: 30 days from sign-in (`APP_SESSION_TTL`), fixed rather than sliding.
- `requireSession` is the one middleware: off the private host it answers 404; without a session
  a GET goes to `/app/login` and anything else gets 401.
- Enrolling: `app_passkey_link` texts the owner a one-time, 15-minute `/app/enroll/<token>` link.
  It needs the approval code, runs only in a turn the owner's own message started, and the link
  goes straight to the owner, never to the model. No password exists and none is added.

Not built yet:

- No `/app/logout` route and no tool to end sessions. `AppAuth.signOutAll` exists but nothing
  calls it. Removing an owner passkey should end every owner session on the next request, the
  same way `portal_revoke` works today.
- The cookie name isn't `__Host-` prefixed (section 4 wants that for cells).
- POSTs to `/app/login` don't check `Origin`. They don't rely on the cookie, so nothing depends on
  it today; any app POST that does will need the check.

A session is only for reading and navigating:

- Bot controls still need a fresh passkey assertion per action (`/bot/challenge`, `/bot/act`).
- The withdrawal-address change still needs the code over Mormo's channel.
- Nothing in the app approves an action.

### Guard

Today `requireSession` guards `/` and `/app/*`, and the old pages keep their own checks. As each
section moves in, its pages go behind the same guard:

1. tailnet peer
2. `privateRequest` on every app path (fixes AUDIT R2 for the paths that move)
3. the portal guard as today
4. then the route's own access rule

The rule for each moved page: **owner session OR a valid signature for exactly this path**. A
signature never creates a session, and it opens only its own page. (`requireSession` today
accepts only a session; the moved pages need the "or signature" half.)

### Layout and nav shell (shipped in #58)

`layout(title, section, body, opts)` in `src/app.ts` gives every app page one inline stylesheet
(the brief's warm paper colours, dark when the device is) and the sticky nav: home, ops, work,
library (`NAV`; money was in it until the owner took it out, and `/app/money` still opens by
its URL; the chat link out to the old chat demo was removed when chat became the panel on home,
`src/app-chat.ts`). The pages server's CSP and headers still apply; the sign-in pages and home's
chat panel are the only app pages with a script, allowed by nonce.

Pages keep rendering their own bodies. The shell wraps them. Still to come as pages move in, as
a `viewer` argument rather than the `nav` boolean:
- **Owner session:** the full nav.
- **Signed link with no session:** a minimal header with "sign in for the rest". The nav would
  otherwise lead to pages the key doesn't open.
- **Portal user:** no owner nav, ever.

The bot dashboard keeps its per-request nonce CSP, because it runs WebAuthn script. Pages that
don't need script stay script-free.

### Old `?k=` links

These links are in the owner's Signal and iMessage history and keep working:

- **Old path with a valid key:** 302 to the new path with a key re-signed for the new path
  (`pages.signedLink(newPath)`). `checkSigned` binds each key to its exact path, so the old key
  can't open anything else.
- **Old path with an owner session:** 302 to the new path with no key.
- **Old path with an invalid key:** 404, unchanged.
- `/v/` keys use their own `v:` prefix. Their redirect re-signs with the route prefix for
  `/app/library/vault/<path>`, so a vault signature still can't open a route path, and the other
  way round.
- Pages that today build internal links with the key (`changes.ts` `q()`, the archive pages)
  add the key only when the request came in by key. With a session they emit plain paths.
- Tools switch to emitting new-path links one section at a time. A link already sent goes
  through the redirect.

The redirect helper is written once, in build 1b, and each later build uses it.

Signed links still never expire (AUDIT R5). Now that the session exists, the archive-level keys
(`/home`, `/reports`, `/briefs`, `/changes`, `/activity`) can be retired. These are the keys that
open everything. After a grace period they would need the passkey session, while single-item
keys keep working. That needs the owner's call (section 7) and is the last build.

### bort's portal

`PORTAL_PATHS` remains the allowlist for any request that carries a portal cookie or comes from a
guest device's tailnet address. It stays at `/bot/`, `/ops` and `/portal/vault/`, exactly as
today, so `/` and none of the `/app/…` paths are reachable for bort. The regex for `/ops` is
exact, `^\/ops\/?$`, and must stay exact, so `/ops/status` is not covered by it either.

On `/ops`, a portal session still gets `renderGuestOps`: bot, host health and build status. It
doesn't get the owner shell. On `/bot/`, the portal session keeps only Start, Pause, Kill and
Withdraw, enforced by `allowedFor` when the challenge is issued and again when it's redeemed.

The owner's session cookie never satisfies a portal check, and a portal cookie never satisfies an
owner check. A test asserts both directions for every app path.

## 4. Multi-user-ready scoping (not implemented now)

The cell model gives each user an isolated cell: their own Mormo process, home directory,
database, `secrets/link-key`, passkeys and private host. A company control plane sees only
health and billing.

The app should fit that without changing paths:

- **The user is the host, not the path.** No `/u/<id>/` prefix. A cell's paths are the paths
  above, and its base URL (one host per cell) scopes everything. Passkeys are bound to the
  relying party, which is the cell's host, so a credential can't cross cells. Cookies should be
  `__Host-` so they can't either (#58's `mormo_session` isn't yet; Path=/ and no Domain already
  keep it on one host).
- **One database per cell.** Every query already reads only the cell's database. Nothing in a
  route should take a user id from the request to pick data.
- **Members, not shared accounts.** Guests like bort are members of one cell with named scopes:
  `bot:operate`, `ops:limited`, `vault:receive`. Today's `PORTAL_PATHS` and `allowedFor` become a
  scope-to-paths and scope-to-actions table. The shell renders nav from the viewer's scopes, and
  the guard checks the same table, so hiding a link is never the control.
- **Owner-only stays owner-only.** The withdrawal address, key export, member management and
  approvals stay owner-only. Section 7 asks whether a future company admin is a scope or lives
  only in the control plane.
- **The control plane is a separate origin.** It never proxies a cell's pages and never holds a
  cell's link key or sessions. It reads a cell's `/status` style machine endpoint (allowlisted
  fields, like the public status page), never the app.
- **Link keys per cell.** A signed link from one cell is meaningless in another. Rotating one
  cell's key breaks only that cell's links.

Write code to this now in small ways:
- the shell takes a `viewer` with scopes, not a boolean
- the sessions table has a `user` column (done in #58)
- new tables avoid global singletons that assume one person

## 5. Folding in #49

#49 rebuilt #40 on main: the status page fix plus a private `/statusboard`. It passed typecheck
and 274/274 tests. It doesn't ship alone; the ops build (section 6) rebuilds it on the
then-current main, inside the ops section. #58 has since touched `src/status-page.ts` and
`src/ops.ts` (timed-out builds, the phone restyle), so the rebuild starts from main, not from #49's
diff.

- **`src/stats.ts`:** taken as is: the `run_log` table (names and timings only, 35 days) and
  `recordRun`, which never throws.
- **`src/db.ts`:** taken as is: `db.exec(STATS_SCHEMA)`.
- **`src/live.ts`:** taken as is: the `Jobs.onRun`, `TurnTracker.onTurn` and `onTool` hooks.
  They carry names and timings only, so the "no content" property of live.ts holds.
- **`src/status-page.ts`:**
  - Keep `StatusBoard`, the separate public collector built from `PUBLIC_FIELDS`, `publicTitle`,
    `writePublic`/`removeStatusPage` and the MARKER check.
  - Keep #58's handling of timed-out builds (`timedOut`) in the rows.
  - Change `STATUS_PATH` from `/statusboard` to `/app/ops/status`.
  - Its route takes the app's access rule (owner session or signed key) instead of its own, and
    renders `renderPrivate` inside the shell.
  - `/statusboard` gets the standard redirect, even though no links were sent, in case #49's
    links were seen in a review.
  - The public page is unchanged.
- **`src/tools/ops.ts`:** `ops_link` still returns `url` (`/ops`) and `status_url`, now pointing
  at `/app/ops/status`.
- **`src/main.ts`:** wires the hooks and `StatusBoard` as #49 did. The board's route goes under
  the ops section, and the public write interval moves to `REFRESH_S`.
- **Tests:** #49's `test/status-page.test.ts` and `test/ops.test.ts` changes come along. A test
  is added to keep `/app/ops/status` out of `PORTAL_PATHS`, so bort never sees spend, tasks,
  approvals or triage.

## 6. Builds

Each build ships on its own, keeps every old link working, and passes `npm run typecheck` and
`npm test`. Build 1 is done. Build 1b comes next, because it writes the redirect helper the
others use; after it, ops, library and work can go in any order. Retiring old routes is last.

### Build 1: shell, login, nav (done, #58)

- **Scope:**
  - Owner passkey sign-in at `/app/login`, `app_sessions` (30 days, a `user` column), and the
    `mormo_session` cookie (HttpOnly, Secure, SameSite=Lax).
  - `Passkeys` built outside the chain block, so sign-in works without the Ethereum node.
  - `requireSession` with `privateRequest` on `/` and `/app/*`.
  - The shared `layout` and nav; `/` and `/app/ops|work|library|money` as link lists to the old
    signed pages.
  - `/app/enroll/<token>` and the `app_passkey_link` tool (approval code, owner-only turns).
  - The ops page restyled for phones in the app's colours.
- **Files:** new `src/app.ts` and `src/tools/app.ts`; `src/main.ts`, `src/pages.ts` (a `/`
  route matches the root only), `src/ops.ts`, `src/tools/index.ts`, `src/tools/types.ts`.
- **Tests:** `test/app.test.ts` (sign-in, enrollment, session expiry, off-host 404, portal
  credentials refused, nav), `test/ops.test.ts` (phone layout).
- **Risks:** as planned, signed links kept working throughout, so a broken sign-in lost nothing.
  Left over: no logout and no `Origin` check (section 3).

### Build 1b: live home, old-link redirects, follow-ups dedupe

- **Scope:**
  - `/` shows today's `homePage` content live inside the shell: recent reports, briefs,
    activity, and open mail follow-ups, instead of links out.
  - The old-key redirect helper, written once: valid key → re-signed new path, session → plain
    new path, else 404. `/home` redirects to `/` with it.
  - Follow-ups dedupe: `followups` is unique per (account, thread, kind), so a thread that
    reached two of the owner's accounts shows twice. Home lists each such thread once.
  - `/app/logout` and ending sessions when an owner passkey is removed (`signOutAll`), if the
    owner wants them here (section 7, question 1).
- **Files:** `src/app.ts`, `src/reports.ts` (home), `src/proactive/followups.ts` (a deduped
  list query), new `src/web/redirect.ts`, `src/main.ts`.
- **Tests:**
  - home needs a session and shows the live lists; signed `/home?k=` still works via redirect
  - redirect helper: valid, invalid and cross-prefix keys; session with no key
  - the same thread in two accounts is listed once on home and still twice in `followups_list`
  - mail-derived text on home stays escaped as untrusted
- **Risks:**
  - Home now renders mail subjects and senders: untrusted text on the owner's main page. It must
    go through the same escaping as `/home` today.
  - Dedupe must only change what home shows; marking one copy done shouldn't hide the other
    silently.

### Build 2: ops, including #49 and a dense phone layout

- **Scope:**
  - `/app/ops` renders the ops page inside the shell; `/ops` keeps serving (bort's limited view,
    old owner keys).
  - #49's stats, hooks and `StatusBoard` at `/app/ops/status`; `/statusboard` redirects.
  - `ops_link` returns both links.
  - A denser phone layout than #58's: more rows per screen, sections collapsible, the log tail
    last.
- **Files:** `src/ops.ts`, `src/status-page.ts`, `src/stats.ts`, `src/live.ts`, `src/db.ts`,
  `src/tools/ops.ts`, `src/app.ts`, `src/main.ts`.
- **Tests:**
  - #49's suite, on top of main's
  - guest ops unchanged for a portal session
  - `/app/ops` and `/app/ops/status` refused to portal and guest requests
  - old `/ops?k=` still serves
- **Risks:**
  - #49's 777-line `status-page.ts` diff conflicting with main, now also changed by #58.
  - `run_log` write load on the 15 s tick, which `recordRun`'s hourly prune bounds.
  - The public page must stay on its allowlist collector, never the private data.

### Build 3: library

- **Scope:**
  - `/app/library/briefs`, `/app/library/reports` and `/app/library/vault/` with redirects.
  - `/app/library/shares/` (vault-share owner page) with redirect. A short-lived key for
    `vault_share_link` is recommended in AUDIT V1.
  - A `published` table and the `/app/library/pages` and `/app/library/files` indexes.
  - Previews listed by link.
  - `/p/` and `/f/` served unchanged.
- **Files:** `src/briefs.ts`, `src/reports.ts`, `src/pages.ts`, `src/vaultshare.ts`,
  `src/tools/briefs.ts`, `src/tools/reports.ts`, `src/tools/charts.ts`, `src/tools/docs.ts`,
  `src/tools/index.ts` (record publishes), `src/db.ts`, `src/app.ts`.
- **Tests:**
  - redirects for each old shape, including `/v/` with its own prefix
  - approval previews never listed
  - index needs a session; a signed key for one brief doesn't open the index
  - gallery `/f/` images still load
- **Risks:**
  - Vault paths with odd characters through the redirect (encode both ways).
  - The share page's URL-fragment key must survive the redirect. Fragments aren't sent to the
    server and browsers keep them across a 302, but the owner page should be tested.

### Build 4: work

- **Scope:** `/app/work/changes…` and `/app/work/activity` in the shell, redirects from
  `/changes…` and `/activity`, internal links without keys under a session, and tools and
  notices emitting new paths.
- **Files:** `src/changes.ts`, `src/activity.ts`, `src/main.ts` (notices), `src/tools/activity.ts`,
  `src/app.ts`. Not `src/selfedit.ts` or `src/tools/selfedit.ts`: those are refused for
  self-edits, and `changes.link()` is enough.
- **Tests:**
  - every old `/changes` shape (index, id, diff, log) redirects with a working key
  - digit-only ids still enforced
  - builder text still escaped as untrusted on the review page
  - timed-out builds still shown as failed (#58's `timedOut`)
- **Risks:**
  - Breaking the review link in a pending ship notice: old links redirect, so it doesn't.
  - Logs and diffs must keep their per-id key.

### Build 5: retire old routes

- **Scope:**
  - After the grace period the owner picks (section 7, question 2), the archive-level keys
    (`/home`, `/reports`, `/briefs`, `/changes`, `/activity`) stop opening their pages by key
    alone and need the session. Single-item keys keep redirecting.
  - Remove the section pages' links to old signed paths; the app links to its own paths.
  - Money: `/app/money/bot/` for the owner (the dashboard in the shell; per-action passkey
    unchanged), with `/bot/` redirecting there for an owner key or session and still serving
    the portal session. `/app/money` as a read-only summary. No new actions.
- **Files:** `src/changes.ts`, `src/activity.ts`, `src/briefs.ts`, `src/reports.ts`,
  `src/bot/web.ts`, `src/bot/runtime.ts` (`dashboardLink`), `src/app.ts`, `src/main.ts`.
- **Tests:**
  - an archive key alone gets the sign-in redirect after the cutoff, a single-item key still
    works
  - portal session on `/bot/` gets the same page and controls as today and never the shell
  - controls still need an assertion bound to the action
  - withdrawal-address change still needs the channel code
- **Risks:**
  - Old archive links in the owner's chat history stop working by key; that's the point, so the
    cutoff has to be the owner's call and announced.
  - The bot part touches the hot-wallet dashboard; keep the diff to routing and the shell, and
    the nonce CSP must survive the wrap.

## 7. Open questions for the owner

1. Session length: is 30 days right? *#58 settled 30 days, fixed from sign-in rather than
   sliding.* Still open: sliding or fixed, a logout, and whether Face ID should be asked again
   for money pages after some idle time.
2. After a grace period, should the archive-level keys (`/home`, `/reports`, `/briefs`,
   `/changes`, `/activity`) require the passkey session? Single-item links would keep working.
   If yes, what grace period?
3. Should `/s/` one-time secret forms also need the session, or stay openable from a text alone
   (today's behaviour)?
4. What goes in the first `/app/money`: bot, watched wallets and spend only, or also Coinbase and
   portfolio balances? Those are more sensitive to show on a page.
5. Should bort get anything new (for example his own home page), or exactly today's three paths?
6. The new path names: *#58 settled that sections live at `/app/*` with home at `/`.* Still
   open: the sub-paths (`/app/work/changes`, `/app/library/briefs`, `/app/ops/status` and so on)
   before build 1b's redirects fix them.
7. Multi-user: one host per cell (proposed), or a shared host with a path per user? The plan
   assumes per-host, for passkey and cookie isolation.
8. Will a future company admin ever see inside a cell's app, or only the control plane's
   health/billing view (proposed)?

Also settled by #58, though it wasn't a question: the cookie is SameSite=Lax, not the Strict this
plan proposed, so app links opened from the chat arrive signed in.
