# App pass, December 2026

What changed in the app (the PWA on the tailnet pages server) and why. The design rules are in
[design-system.md](design-system.md); this note covers this one pass.

## Self-edit review page

- **Chat.** Build, ship and timeout cards now end in a link labelled "Full review" instead of
  "Review #N". The link card under it reads "Self-edit #N · summary, checks, every file and the
  diff" instead of "Code change · Change N" (`OWN` in `src/markdown.ts`).
- **Ship approvals in the app** (`shipFolded` in `src/app-chat.ts`) show two lines:
  - what ships, with its file and line counts;
  - the checks.

  Safety-critical and dependency warnings follow in words. The diff_hash line folds under
  "Details", and a "Full review" link opens `/changes/<id>`. The file list (cut at eight with
  "…") and the bare signed diff URL are left off the card, because the review page lists every
  file. Signal still gets the approval text exactly as written. A build's approval keeps its
  short summary and the folded "Full brief".
- **`/changes/<id>`** (`src/changes.ts`) has every section the November review pages had (git
  history: "Retry #8 on main: self-edit review pages"). In order:
  - the title, in full, and the status in its status color;
  - protected-file, safety-critical and dependency notes, in words;
  - links to the edit it rebuilds or retries, and to its own retries;
  - the timeline (queued, building, ready, shipping, then shipped or failed), with times in the
    owner's format;
  - a jump line;
  - the brief as approved;
  - the builder's summary and analysis;
  - the checks (typecheck, tests with counts, the behaviour suite, ship verify), each linking to
    its log;
  - the outcome: the ship result, the whole commit and diff_hash, cost, build time and ship time;
  - every file with its +/- counts, marked "safety-critical" or "protected: refused" in words;
  - the diff, unified, split or raw.

  No emoji.
- **Access.** The page opens by the owner's app session on the private host as well as by the
  signed link. Opened in the app, it shows the app's nav and its links carry no `?k=` key.
  Signal's signed links work as before. Portal users still get 403 on every `/changes` path
  (the portal guard in `src/portal.ts`).

## Order and staleness

Every app list was checked. They were already in the right order, so none changed:
- history is newest first: self-edits, activity, briefs, reports, research, recent approvals;
- upcoming items are soonest first: tasks by next run, reminders by due time.

Within a day, briefs stay grouped by kind. Changes:
- Home no longer repeats Ops and Research. Both moved under work, so home is the chat plus the
  latest brief.
- `/app/ops` moved to `/app/work/ops`. The old path, and the bare `/app/chat`, redirect (`MOVED`
  in `src/app.ts`). `/home` already redirected to the app.
- The PWA had nothing left about butterbooties, bort or Signal-only flows. The Signal mirror
  setting is current and stays.
- The separate `chat/` app still defaults to `chat.butterbooties.online` in
  `chat/deploy/install.sh`. That is deploy tooling, outside this pass, so it was left alone.

## Look and navigation

- The nav is three areas: home, work, library. `NAV_ORDER` in `src/app.ts` keeps a slot for
  calendar after home, and the tab appears once a later build adds that section. Pages under work
  (ops, research, self-edits) mark work as current. Self-edit pages carry back links
  ("← self-edits", "← work").
- Labels and numbers use Berkeley Mono: the nav, muted lines, code, hashes, number columns. It is
  served from `/briefs/font/`, and the pages CSP now allows `font-src 'self'`. The nav's links
  are taller, so they're easier to tap.
- Status words have a little color: green when done, amber while under way, red when failed.
  These are the `--ok` and `--warn` tokens. Everything else stays greyscale.
- Section notes no longer cut brief and report titles at 60 characters.

No change to auth, approvals or what a portal user can reach.
