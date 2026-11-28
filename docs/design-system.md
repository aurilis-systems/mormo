# Design system

Every private page Mormo serves on the tailnet pages server uses one visual language, the brief
design the owner picked. It lives in `src/ui/`: one stylesheet (`src/ui/style.ts`) and the
render helpers that use it (`src/ui/index.ts`). New pages and new builds use these. They don't
hand-roll HTML shells or CSS.

The owner does most of their work on an iPhone, so every rule below starts from a 390px-wide
screen.

On it today: the app (`/` and `/app/*`, `src/app.ts`), ops (`/ops`, including the limited
portal view, `src/ops.ts`), the briefs archive (`/briefs`, `src/briefs.ts`), the self-edit index
and review pages (`/changes`, `src/changes.ts`) and activity (`/activity`, `src/activity.ts`).

Not on it yet: reports (`src/report-template.ts`, which already follows the same brief design),
the vault `/v/` view, `page_publish` pages and galleries (`src/pages.ts`), the bot dashboard,
vault shares and one-time secret pages. Out of scope: model-written brief HTML, public share
pages, and the public and preview sites. `test/design-system.test.ts` lists each of these files
with its reason. Take a file off that list when it moves.

## Tokens

CSS custom properties on `:root`, from `TOKENS` in `src/ui/style.ts`. A page uses `var(--…)` and
never a color literal.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#f4f1ea` | `#121211` | page background |
| `--ink` | `#1a1a1a` | `#ece8df` | text |
| `--mute` | `#6f6a60` | `#8d887d` | meta, labels, secondary text |
| `--rule` | `#d9d3c6` | `#2b2a27` | hairline rules between rows |
| `--card` | `#fbf9f4` | `#1a1918` | the rare filled box (log, code) |
| `--acc` | `#e5481e` | `#ff6a3d` | links, section numbers, current nav item |
| `--ok` | `#2f8f5b` | same | ok pill |
| `--warn` | `#c98a10` | same | warn pill, "unknown" |
| `--bad` | `#d23b2a` | same | bad pill, error lines |

The dark scheme follows the device (`prefers-color-scheme`). There are no web fonts, because the
pages server's CSP loads nothing:

- Body text is sans (`--sans`: Inter if the device has it, else the system face) at 15px, or
  16px on wide screens.
- Mono (`--mono`: "Berkeley Mono", else `ui-monospace`) is only for labels, numbers, times and
  pills.
- The column is 680px wide at most.

## Components

Each helper returns an HTML string. Parameters named `title` (in `page()`), `label` or `text`
are plain text, and the helper escapes them. Everything else is HTML the caller built: a row's
`title`, `meta`, `detail` and `error`, table cells, `body`. The caller passes every untrusted
piece through `esc()` first. This split lets a row's meta hold a time and a pill.

- `page({ title, body, kicker?, nav?, lede?, topRight?, footer?, refresh?, css?, h1?, home? })`:
  the whole document. A top line reads "mormo · kicker", then the `<h1>`, the lede and the body.
  - `nav`: the app's section nav. Pass it only on pages behind an app session (signed in).
  - `refresh`: a meta refresh, because pages are script-free.
  - `css`: a little page-specific CSS. It may use colors only as `var(--…)`.
- `sectionHead(n, label, extraHtml?)`: "01 LOOPS". An 11.5px uppercase mono label with the
  number in accent. `extraHtml` sits at the right end, for a count or a "all →" link. Number
  sections in page order and skip any section that isn't shown.
- `row({ title, meta?, detail?, error?, wrap?, href? })` and `rows(items, emptyText)`: the
  compact list row, which most pages are made of.
  - `title` sits on the left and is cut to one line.
  - `meta` is mono, on the right: times, numbers, a pill.
  - `detail` is an optional muted line below, cut to one line unless `wrap` is set.
  - `error` is a line in `--bad`, present only when there is an error.
  - `href` makes the whole row one tap target.
  - `rows()` with no items gives the empty state.
- `pill(text, tone?)` and `toneOf(state)`: a status pill. The tones are `ok`, `warn`, `bad`,
  `idle` and `acc`. `toneOf()` maps the state words Mormo uses (running, erroring, paused,
  shipped, timed out…) to a tone.
- `kv(pairs)`: key-value rows, with the label in mono on the left and the value on the right.
  Pairs with an empty value are left out.
- `stats(items)`: a strip of big numbers with small labels under them (spend, equity).
- `table(head, cells, { wide?, full?, right? }, emptyText)`: a real table on wide screens, with
  column headers once at the top.
  - On a phone the headers go and each row collapses to one line: the `wide` column first, the
    rest as mono meta beside it.
  - `full` columns drop to a line of their own.
  - Empty cells are hidden, so leave a missing value as `""`, never a dash.
- `empty(text)`: the empty state, one short muted mono line.
- `footer(parts)`: the small mono footer line.
- `ago(at, now)`: "6s ago" or "in 10h", in one unit.
- `overlayLink(href, text)`: a fixed link laid over a page that isn't ours (the "← all briefs"
  link on a stored brief). Its style is inline, so the page's own CSS can't easily hide it.
- `esc(text)`: HTML-escape, the same function as `escapeHtml` in `src/pages.ts`.

The stylesheet also has classes for things that aren't worth a helper:

- `.chips` and `.chip`: filter links. `aria-current` marks the chosen one, and `title="Remove"`
  adds a ×.
- `.pager`: newer/older links.
- `form.filters`: a filter form whose labels are 44px tap targets.
- `pre`: wraps, and scrolls inside its own box.
- `details>summary`
- `.meta`, `.err`, `.c-ok`, `.c-warn`, `.c-bad`, `.c-mute` and `.unk` ("unknown").

## Rules

1. **One line per item at 390px wide where possible.** A row is a title plus mono meta. A second
   line appears only when there is something to say: a detail, or an error.
2. **Never repeat a field label on every row.** Put column headers once on wide screens, and none
   on phones. Write "6s ago → in 10h", not "LAST RUN 6s ago NEXT RUN in 10h". Labels belong in
   `kv()`, which shows one field per row.
3. **Hide empty fields.** No "—" and no "none" placeholders inside a row. `kv()` and `table()` drop
   empty values for you, and `rows()` shows the empty state when a list is empty. The one
   exception is the briefs archive: on "all", a faint "—" holds the morning or evening column
   when that run is missing, because the owner asked to see missed runs.
4. **Errors only when present, in `--bad`.** A loop that has since run cleanly shows no stale
   error.
5. **Tap targets of at least 44px.** This covers rows, nav links, key-value rows, summaries,
   buttons, the top line and filter labels.
6. **No horizontal scroll.** Long strings break anywhere. Logs wrap inside their own box. Only a
   diff's code box scrolls sideways, inside the page.
7. **Hairline rules, no heavy cards.** Use 1px `--rule` lines between rows, and `--card` only for
   code and logs.
8. **No color literals outside `src/ui/`.** `test/design-system.test.ts` fails if a hex color
   appears in any file under `src/` outside `src/ui/`, apart from the listed exceptions. If a
   page needs a new look, add a component or a class to `src/ui/` and document it here.
9. **Same security as before.** Pages stay script-free, except the sign-in page's nonce script.
   Untrusted text is escaped before it reaches a helper. Nothing in the design system loads
   anything from anywhere.

## Example

The ops page's loops, one row each:

```ts
ui.sectionHead(2, "Loops") +
  ui.rows(
    jobs.map((j) => ({
      title: esc(j.label),
      meta: `${ago(j.last_run)} → ${ago(j.next_run)} ${ui.pill(j.state)}`,
      error: j.state === "erroring" ? esc(j.last_error.message) : undefined,
    })),
    "no loops",
  );
```
