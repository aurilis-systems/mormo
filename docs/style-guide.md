# Style guide

Every document Mormo renders looks and reads the same way: a plain page, black on white, with the
key facts first. This guide is the one source of truth for that. It holds for every install
of pasiphae-mormo. An install can add to it (see "Per-install additions"), but can't replace it.

The look is code: one stylesheet and one page shell in `src/ui/` (`docs/design-system.md` has the
components). The writing is the model's job: the rules below go into the system prompt as a
short section (`PUBLISH_RULES` in `src/agent/publish-style.ts`) used whenever Mormo composes
something published.

## What it covers

Every renderer goes through `ui.page()` and the shared stylesheet (`UI_CSS`, which starts with
the marker `/*mormo-style*/`):

- `share_publish` (public pages on the share host) and `page_publish` (private tailnet pages):
  `renderPage()` in `src/pages.ts`
- the vault doc web view (`/v/…`), also `renderPage()`
- `report_publish` and price_chart pages, and the reports archive (`src/report-template.ts`,
  `src/reports.ts`)
- `brief_publish` pages and the briefs archive (`src/briefs.ts`). A brief is HTML the model
  wrote: only its body is kept, with its `<style>` blocks and style, color and font attributes
  taken off, inside the shared shell. Old briefs render the same way. Briefs alone may then
  take a theme the owner picked (Berkeley Mono, grids, greys, status colors); the default is
  this plain look. See `docs/brief-design-options.md`.
- portal pages (`src/portal.ts`): its home, briefs and library
- the public APOD page (`renderApodPage()` in `src/apod.ts`, docs/apod.md)

`test/style-guide.test.ts` renders each one and checks that its output has the marker and no
other theme CSS.

Exempt, because the owner asks for them by name or they are their own thing:

- `render_printout` images (greenbar, terminal, receipt) and the greenbar/telex wires and PDFs
- interactive sites (`site_publish`)
- the public status page, vault shares and one-time secret pages, which aren't documents Mormo
  composes

## Look

- Black on white; a plain dark version follows the device. No other colors: no accent colors,
  colored status words or fills. Red is only for a real error.
- The system sans font at 16px. Mono only for numbers, codes, ids and times.
- Plain headings (`h1` for the title, `h2` for sections), paragraphs, lists and tables.
- Standard links: blue, underlined.
- No cards, pills, badges, boxes, shadows, rounded corners or gradients.
- One column, 760px at most, readable on a 390px phone, never scrolling sideways. A wide table
  scrolls inside its own box.

## Writing

1. **Lead with the key information.** The first line answers what the reader came for.
2. **Concise.** Short sentences; no preamble, filler or sign-off.
3. **Title shown once.** The shell shows the title as the page's heading. Don't repeat it as the
   first heading of the body (`dropTitleHeading` drops an exact repeat on markdown pages).
4. **No decorative emoji**, in headings or in text.
5. **No status marks** (✅ ⏳ ❌ ✔ ☐) and no "flown", "done" or "booked ✓" items on pages for
   other people. Write state, when it matters, as a plain word.
6. **Leave out what the reader already knows is past or cancelled.** A family trip page shows
   what's ahead, not the flight they took yesterday or the hotel that was cancelled.
7. **Plain section names**: "Stay", "Flights home", "Dinner Friday". Not "🏨 Where we're
   staying!!".
8. **Local times, with a date**: "Sat Dec 20, 07:05" in the place's local time. Never a bare
   time on a page that covers more than one day.

### Example

A family trip page, before:

```markdown
## ✈️ Flights
- ✅ Dec 20 JFK → MCO (flown)
- ⏳ Dec 27 MCO → JFK
## 🏡 Where we're staying
```

After:

```markdown
## Flights home
- Sun Dec 28, 14:10: MCO → JFK, Delta `DL 1234`, lands 16:55

## Stay
- Kissimmee rental, 123 Palm Way, until Dec 28. Checkout 10:00.
```

## Per-install additions

An install can add rules of its own in a markdown file named by `[style] file` in config:
relative to the vault (for example `notes/style.md`) or absolute. Mormo reads it at start
and adds it to the prompt section after the repo's rules, as additions that extend them. Without
the file, the repo's guide stands alone. The file adds writing rules only; the look stays the
shared stylesheet's.

## Chat replies

These rules are for pages. A chat reply is shorter and follows the prompt's "How you write":
light markdown that the app renders and Signal gets flattened to plain text (`src/markdown.ts`,
DESIGN.md "Reply formatting"). The same limits hold there: no headings, no decorative emoji,
times in the owner's format. The one box in the app's thread is the link card for Mormo's own
pages, drawn by the app, never by the reply.
