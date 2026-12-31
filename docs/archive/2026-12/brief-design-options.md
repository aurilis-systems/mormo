# Brief design options

The owner reads the morning and evening briefs on an iPhone (390px wide). On 2026-12-29 they
asked for two things. First, fix the breakage on `/briefs/95`: the stat strip ran labels and
values together, and section numbers stuck to headings. Second, offer five designs to choose
from. For briefs only, the plain-only rule is loosened: Berkeley Mono, grids, greys, color and
spacing are allowed where they help reading. The sections and rules in the owner's
`notes/brief-design.md` stay. Only the presentation changes.

How to choose: open `/briefs/designs` on the app (normal login). Each design shows the latest
brief, and the index shows all of them side by side in 390px frames. "Use … for briefs" sets the
theme. Mormo can do the same with `brief_theme` when the owner asks. Until then the theme is
"plain", the fixed current look.

## The breakage, and the fix

The v2 editorial markup was laid out by the brief's own `<style>`: a stat was three sibling
`<span>`s (label, value, note) that the CSS stacked, and a section number was a `<span>` the CSS
floated beside the title. Since #70 every brief goes through the shared shell, which removes the
brief's styles (`briefBody()`) so nothing it writes can restyle or hide the page. Without that
CSS the spans touched: "next up10:00atailscale review", "01Needs you".

The fix is markup that reads right with no CSS at all, made at render time for every stored
brief (`repairBrief()` in `src/brief-markup.ts`). The stored HTML is untouched.

- A group of short label/value(/note) items becomes `<dl class="figures">`, each item
  `<div><dt>label</dt><dd>value <small>note</small></dd></div>`. With no CSS a browser puts the
  label and the value on separate lines.
- A heading's leading number becomes `<span class="n">01</span>` followed by a real space.
- As a safety net, a space goes wherever two boxes, or a box and a word, would still touch.

`brief_publish` now asks the model for this markup directly, so new briefs need no repair.
`test/brief-markup.test.ts` checks that stat text never runs together.

## What the research says

Notes from how well-made dashboards, briefings and newsletters handle a small screen. This
build's sandbox had no web access, so the sources are standard practice, not pages fetched
for this doc. The designs follow from these points.

1. **One column under ~600px; never rely on side-by-side text.** Newsletter templates (Litmus
   and Email on Acid guidance, the NYT and Axios morning emails) stack at phone width. Columns
   come back only where each cell is short: a number with a label. So stats can sit 2 or 3 to a
   row on a phone, and prose never does.
2. **Type size and measure.** Body text at 16-17px with 1.5-1.6 line height. A measure of about
   45-75 characters on desktop (Bringhurst, Butterick's *Practical Typography*). On a phone the
   screen sets the measure, so margins should be about 16-20px, not wider.
3. **Hierarchy from size and weight, not decoration.** Good briefings (Axios "Smart Brevity",
   Stratechery, the Economist Espresso) use few levels: a lede, section heads, items. Each level
   is clearly different in size or weight, and rules or space separate sections. Boxes are
   mostly unneeded.
4. **Numbers want tabular figures and a mono or tabular face.** Dashboards (Stripe, Linear,
   Grafana's stat panel, Tufte's sparkline tables) line digits up and set the number larger than
   its label. The label goes above or beside it in a small, muted face. Berkeley Mono does both
   jobs at once: its figures are fixed-width, and it reads as "data" next to a sans body.
5. **Color only where it means something.** WCAG 2.2 AA asks for 4.5:1 for body text, and
   color can't be the only signal (1.4.1). So status always stays a word ("ok", "down"), and
   color or a dot only adds to it. Greys carry structure.
6. **Dark mode is its own palette.** Inverting light colors doesn't work. Use near-black, not
   pure black, and light grey text, not pure white. Status colors must be lighter in dark mode
   to keep their contrast.
7. **Swiss and editorial grids work on phones when the grid collapses predictably.** A 4-column
   grid becomes 2 or 1 columns. Large numerals survive because there are few of them.
8. **Checklists and timelines are the natural shapes for "what needs me" and "what's when".**
   Task apps (Things, Todoist) use a box to tick and a short due tag. Calendar "agenda" views
   put time on a rail or in a fixed left column, so the eye scans the times, then the events.
9. **No web fonts from a CDN.** The brief pages' CSP loads nothing external, so Berkeley Mono is
   served by Mormo's own pages server (`/briefs/font/`, from the copy installed for
   `render_printout`) under `font-src 'self'`. Without the font, every theme falls back to the
   system mono, and the layout holds.

## The options

All five use the same repaired markup. Each is CSS only (`src/ui/brief-themes.ts`), and none
hides, reorders or adds content. Each one is designed at 390px first, with a wider layout from
640-760px; has a light and a dark palette (`prefers-color-scheme`), every text color checked
for AA against its backgrounds in `test/brief-themes.test.ts`; and has no emoji or images.

### Plain (current), the default

The shared plain document look, with the stats as a spaced label-over-value list and the
section numbers apart from their titles. It adds layout only, with no colors or type.
*Why:* it's the look the owner has now, minus the bug, and the safe default until they choose.

### a. Mono dashboard

Stats in a 3-up grid of grey tiles: the label in small Berkeley Mono, the value in larger
Berkeley Mono, the note in sans below it. Each section is a grey tile with a small mono heading.
On desktop, the sections form a 2-column grid. Color only on status words.
*Why:* points 1, 4 and 5. Three short tiles fit a 390px row (about 114px each, enough for
"10:00a" or "1.204" at 20px mono). The tiles group without rules or shadows, and mono sets
data apart from prose at a glance. Best for scanning numbers first.

### b. Refined editorial

One column at reading width (680px), 17px body, a 21px lede sentence, 23px section heads. Stats
in a band between rules, 2-up on the phone and 4-up wider. Section numbers sit in a mono gutter
to the left of each section (36-56px), so the titles line up and the numbers can't touch them.
*Why:* points 2 and 3. This is the newsletter model: the lede says the day in one sentence,
and hierarchy comes from size alone. The gutter keeps the numbers from the v2 design without
crowding the title. Best for reading top to bottom.

### c. Ledger

Almost everything in Berkeley Mono at 15px. Stats as aligned key/value rows on dotted rules,
values right-aligned with tabular figures. Lists and tables share the same dotted rows.
Greyscale, apart from a small colored dot before each status word.
*Why:* points 4 and 5 taken furthest. A ledger is the plainest way to compare many small values,
and the alignment does the work a grid would. The dots add status without coloring text. Best
when the brief is mostly numbers (health factors, balances, fleet).

### d. Timeline and checklist

The day's events on a vertical rail: a dot per event, the time in mono above each. "Needs you"
is a checklist, with a box per item and the deadline as a small bordered due tag. Alerts and
fleet are set smaller and tighter. Stats sit in a compact band.
*Why:* point 8. Matching each section to its natural shape lets the eye find "what's next" and
"what's mine" without reading everything. Keeping the long tail compact keeps the top of the
page for what matters. Best for busy days.

### e. Swiss grid

A strict 4-column grid (2 on the phone), a thick accent bar over a large title, stats as large
40px numerals under a black rule with small bold labels, and sections in two columns on
desktop. One accent color (red), used for the bar, the section numbers and "bad" status. All
other status is plain bold text.
*Why:* point 7. The International Typographic Style keeps one grid, few sizes and one accent,
and it holds up on a phone because the grid collapses evenly. The big numerals make three or
four key stats readable from arm's length. Best when the stats are the point.

## Screenshots

The owner asked for a 390px screenshot of each design in the build output. This build's sandbox
has no headless browser (see `docs/archive/headless-browser-eval.md`), so none could be taken here. The
gallery's index shows every design live in a 390px frame instead, the width of the phone. A real
screenshot needs a browser on the host, for example Safari's responsive mode at 390px on
`/briefs/designs/<option>`.

## Where it lives

- `src/brief-markup.ts`: the repair (structure and theme hooks, no content changes)
- `src/ui/brief-themes.ts`: the five themes and plain, their tokens and CSS
- `src/brief-font.ts`: finding and serving Berkeley Mono from this machine
- `src/brief-designs.ts`: the gallery and the theme switch at `/briefs/designs`
- `src/briefs.ts`: `briefTheme()`/`setBriefTheme()` (kv `brief_theme`), applied by every brief
  page, the archive and the portal's copies
- `brief_theme` (owner-direct): read or switch the theme by chat
