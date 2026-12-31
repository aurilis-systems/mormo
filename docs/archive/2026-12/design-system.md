# Design system

Every private page Mormo serves on the tailnet pages server looks like a plain document, the way
rendered markdown looks in HackMD or on GitHub. The look and the writing rules are set in
`docs/style-guide.md`; this doc is how the code implements the look. The pages are for reading information, not for
looks. The style lives in `src/ui/`: one stylesheet (`src/ui/style.ts`) and the render helpers
that use it (`src/ui/index.ts`). New pages and new builds use these. They don't hand-roll HTML
shells or CSS.

The owner does most of their work on an iPhone, so every rule below has to work on a 390px-wide
screen.

On it today:

- the app (`/` and `/app/*`, `src/app.ts`)
- ops (`/ops`, including Torrents and the limited portal view, `src/ops.ts`)
- the briefs archive and each brief (`/briefs`, `/briefs/<id>`, `src/briefs.ts`): a brief's own
  HTML is cut to its body, without its styles, inside the shell (`briefBody()`), and repaired
  so it reads right without CSS (`repairBrief()`, `src/brief-markup.ts`). Briefs are the one
  exception to the rules below: the owner picks a brief theme (`src/ui/brief-themes.ts`, gallery
  at `/briefs/designs`), which may use Berkeley Mono, grids, greys and status colors. The default,
  "plain", adds layout only. See `docs/brief-design-options.md`.
- `page_publish` and `share_publish` pages and the vault `/v/` view (`renderPage()` in
  `src/pages.ts`), with no "mormo" line on top
- the self-edit index and review pages (`/changes`, `src/changes.ts`)
- activity (`/activity`, `src/activity.ts`)
- reports of every kind and the reports archive (`/reports/<id>`, `/reports`,
  `src/report-template.ts` and `src/reports.ts`), price_chart's page included. A
  report's sections are numbered h2s ("1. Detail"); label/value rows are a table with no header
  row, values in mono; a chart is a monochrome inline SVG in the text color

Not on it yet: the bot dashboard, vault shares and one-time secret pages. Out of scope:
render_printout images, the public status page, and the public and preview sites.
`test/design-system.test.ts` lists each of these files with its reason. Take a file off that list
when it moves.

## Colors

The tokens are CSS custom properties on `:root`, from `TOKENS` in `src/ui/style.ts`. A page uses
`var(--…)` and never a color literal. The only other color is a status word's (`.st-ok` green
for done, `.st-warn` amber for waiting or under way, `.err` red for failed). No accents, no fills.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ffffff` | `#111111` | page background |
| `--ink` | `#000000` | `#dddddd` | text |
| `--mute` | `#666666` | `#999999` | secondary text: meta, details, empty states |
| `--rule` | `#cccccc` | `#444444` | thin rules: table rows, `hr`, the box around a log |
| `--link` | `#0645ad` | `#8ab4f8` | links, always underlined |
| `--bad` | `#c00000` | `#ff7b72` | `.err` only: a real error |
| `--ok` | `#1a7f37` | `#3fb950` | `.st-ok` only: a status that's done (shipped, ready) |
| `--warn` | `#9a6700` | `#d29922` | `.st-warn` only: a status still under way (queued, building) |

The dark version follows the device (`prefers-color-scheme`).

## Type

The one web font is Berkeley Mono, served from this host at `/briefs/font/` (`src/brief-font.ts`;
the pages CSP allows `font-src 'self'`). App pages load it with `fontFaceCss()`; without it, or
on a page that doesn't load it, `--lm` falls back to the system monospace.

- Body text is the system sans (`--sans`) at 16px, with a 1.5 line height.
- Labels and numbers are in `--lm` (Berkeley Mono): the nav, muted `.meta` lines, code, ids,
  hashes and right-aligned number columns, where it lines the digits up.
- The page is one column, 760px wide at most.

## Components

Each helper returns an HTML string. Parameters named `title` (in `page()`), `label` or `text`
are plain text, and the helper escapes them. Everything else is HTML the caller built: a row's
`title`, `meta`, `detail` and `error`, table cells, `body`. The caller passes every untrusted
piece through `esc()` first. This split lets a row's meta hold a time with its tooltip, or a code
span.

- `page({ title, body, kicker?, nav?, lede?, topRight?, footer?, refresh?, css?, h1?, home?, top? })`:
  the whole document. Its stylesheet starts with `STYLE_MARKER` (`/*mormo-style*/`), which
  `test/style-guide.test.ts` looks for in every renderer's output.
  - On top is one line of links. Signed in to the app, that is the `nav`: "home · work ·
    library", with the current area in plain bold. `NAV_ORDER` in `src/app.ts` keeps a slot for
    calendar after home. Ops (`/app/work/ops`), research and self-edits sit under work and mark
    it current; money is off the nav (`/app/money` opens by its URL); moved paths are in `MOVED`.
    Chat is the panel on home (`src/app-chat.ts`), not a nav item. Pass `nav` only on
    pages behind an app session. Without it, the line reads "mormo · kicker", with "mormo" linking to `home`.
  - Then the `<h1>`, a muted line with the `lede` and `topRight` (a pause link), and the body.
  - `refresh`: a meta refresh, because pages are script-free.
  - `css`: a little page-specific CSS. It may use colors only as `var(--…)`.
  - `head`: extra head tags (home's web app manifest link). Code's own HTML, never untrusted text.
  - `top`: HTML for the first line instead ("← all briefs" on a brief). Empty leaves it out,
    as on share pages, whose readers aren't the owner.
  - `h1: ""`: no `<h1>`, for a body that has its own (a brief's), so the title shows once.
- `heading(label, extraHtml?)`: a section's `<h2>`. `extraHtml` goes on a muted line under it,
  for a count or an "all →" link. Use `<h3>` inside a section when it needs one.
- `row({ title, meta?, detail?, error?, href? })` and `rows(items, emptyText)`: a plain bulleted
  list, which most pages are made of.
  - `title` comes first: what the item is. With `href`, the title is the link.
  - `meta` follows on the same line, muted, after a dash: the state as a plain word ("shipped",
    "failed"), times, numbers. Put the most useful fact first and join the parts with " · ".
  - `detail` is an optional muted line below.
  - `error` is a red line below, present only when there is an error.
  - `rows()` with no items gives the empty state.
- `kv(pairs)`: "label: value" as a plain list. Pairs with an empty value are left out.
- `table(head, cells, { right? }, emptyText)`: a plain table with thin grey rules, for data that
  is really tabular (spend by kind, briefs by day). It sits in its own box, so a table too wide
  for a phone scrolls there instead of widening the page. `right` columns are right-aligned
  numbers in mono. With every header blank, as for a report's label/value rows, there is no
  header row.
- `links(items)`: a line of text links, "a · b · c". The `current` one is plain bold, not a link.
  Used for the nav, filters (log level, brief kind, unified or split diff) and removable filters.
- `empty(text)`: the empty state, one muted line.
- `footer(parts)`: an `hr`, then the parts on one muted line (paging, a link home).
- `ago(at, now)`: "6s ago" or "in 10h", in one unit.
- `backLink(href, text)`: a small link put first on a page that isn't ours (the "← portal"
  link on the status page a portal user sees), on its own line in normal flow, in our column (760px, 16px side
  padding), with no box. Its blue is its own, `#0969da` light and `#4493f8` dark, since it sits
  on the page's background, not ours. Its style is inline, so the page's own CSS can't easily hide it.
- `esc(text)`: HTML-escape, the same function as `escapeHtml` in `src/pages.ts`.

Plain elements need no helper and are styled the markdown way: `h3`, `p`, `ul`, `ol`, `hr`,
`blockquote` (a thin grey rule on the left), `code`, `pre` (wraps, and scrolls inside its own
box when long), `details>summary` and plain forms. The only classes are `.meta` (the muted grey),
`.err` (red, for a real error) and `.mono`.

## Rules

1. **Plain document, no decoration.** No cards, shadows, rounded boxes, fills, pills, badges,
   gradients or accent colors. Use headings, lists, tables and `hr` the way markdown does.
2. **Status in plain words.** Write "shipped", "failed", "paused" as text. Red is only for a
   real error: an error line, a failed tool call, an error in the log.
3. **Full text, wrapping.** Never cut a title or a detail with "…" in the page: iPhones can't
   show tooltips, so the text has to be there. Long strings break anywhere.
4. **Useful facts first.** Each item starts with what it is, then its state and times. Drop
   anything that's only decoration.
5. **Never repeat a field label on every row.** Use a table's header row once, or `kv()` for one
   field per line.
6. **Hide empty fields.** No "—" and no "none" placeholders inside an item. `kv()` drops empty
   values for you, and `rows()` and `table()` show the empty state when a list is empty. The one
   exception is the briefs archive: on "all", a muted "—" holds the morning or evening cell when
   that run is missing, because the owner asked to see missed runs.
7. **No sideways scroll.** The page never scrolls sideways on a phone. Only a table, a log or a
   diff's code box scrolls, inside its own box.
8. **No color literals outside `src/ui/`.** `test/design-system.test.ts` fails if a hex color
   appears in any file under `src/` outside `src/ui/`, apart from the listed exceptions. It also
   fails if a page brings back the old look's helpers, classes or decoration. If a page needs
   something new, add it to `src/ui/` and document it here.
9. **Same security as before.** Pages stay script-free, except the sign-in page's nonce script.
   Untrusted text is escaped before it reaches a helper. Nothing in the design system loads
   anything from anywhere.

## Example

The ops page's loops, one list item each:

```ts
ui.heading("Loops") +
  ui.rows(
    jobs.map((j) => ({
      title: esc(j.label),
      meta: [esc(j.state), `${ago(j.last_run)} → ${ago(j.next_run)}`].join(" · "),
      error: j.state === "erroring" ? esc(j.last_error.message) : undefined,
    })),
    "no loops",
  );
```

On the page, that reads "• Email triage — erroring · 6s ago → in 2m", with "imap down" in red on
the line below.
