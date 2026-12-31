# Design system

How the code produces the look set in the [style guide](style-guide.md): plain documents, for reading. One
stylesheet (`src/ui/style.ts`) and a set of helpers (`src/ui/index.ts`) make every private page. New pages use
these, and don't write their own HTML shells or CSS. Everything has to work on a phone screen 390px wide.

Not on it yet: the bot dashboard, vault shares and one-time secret pages. Printouts, the status page and public
sites are out of scope. `test/design-system.test.ts` lists the exempt files with their reasons, so take a file
off that list when it moves.

Briefs are the one exception to the rules below: they can take a theme the owner picks
(`src/ui/brief-themes.ts`), with its own font, grids and colors.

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
| `--warn` | `#9a6700` | `#d29922` | `.st-warn`, a status still under way (queued, building), and the nav's count |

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
  - On top is the `nav` on pages behind an app session: the sections, which stay in view as you scroll, and
    the current section's tabs under them. `AppFrame.nav()` in `src/app-nav.ts` builds it. An item's `count` is
    a number beside it, hidden at zero. Without a session it's one line, "mormo · kicker".
  - Then the `<h1>`, a muted line with the `lede` and `topRight` (a pause link), and the body.
  - `refresh`: a meta refresh, because pages are script-free.
  - `css`: a little page-specific CSS. It may use colors only as `var(--…)`.
  - `head`: extra head tags (the web app manifest link). Code's own HTML, never untrusted text.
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
  Used for filters (log level, brief kind, unified or split diff) and removable filters.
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
9. **Few scripts.** Pages are script-free, except for nonce scripts on the app's own pages, the sign-in page and
   pages with an Export PDF button. The app's scripts and their CSS are in `src/web/`, and follow the same rules.
  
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
