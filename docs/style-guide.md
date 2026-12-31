# Style guide

Every document Mormo renders looks and reads the same way: a plain page, black on white, with the
key facts first. This guide is the one source of truth for that. It holds for every install
of mormo. An install can add to it (see "Per-install additions"), but can't replace it.

The look is code, in `src/ui/` ([design system](design-system.md)). The writing is the model's job: the rules
below are in its prompt, as `PUBLISH_RULES` in `src/agent/publish-style.ts`.

## What it covers

Every page Mormo writes or renders: `share_publish` and `page_publish`, documents, `report_publish`,
`brief_publish`, the portal and the astronomy picture page. They all use one stylesheet, which starts with
`/*mormo-style*/`. `test/style-guide.test.ts` checks each one.

A brief can also take a design you picked at `/briefs/designs`.

Not covered: `render_printout` images, interactive sites (`site_publish`), the status page, and vault and
one-time secret pages.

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

Replies are shorter than pages: light markdown, no headings, no decorative emoji, and times in the owner's
format. The app formats them, and Signal gets plain text (`src/markdown.ts`).

## System messages

What Mormo's code sends by itself (builds, approvals, alerts, task results, reminders and notices) is a short
card, written by `src/cards.ts`. The detail is on the card's private page, never in the chat.

- **Title**: what happened, with the item: "Self-edit #57 ready: PWA chat formatting",
  "⚠️ example.com is down", "🔁 ETH price watch", "⏰ Call the bank".
- **Kind and status** on one line: "Self-edit #57 · ready". Statuses are a few plain words:
  ready, waiting on you, shipped, rolled back, failed, refused, urgent, done, due, expired.
- **Summary**: one or two plain sentences, no markup; "…" when more was cut. A short task result
  and a reminder's list keep their own lines.
- **Action**: a warning or what the owner must do, on its own line and never cut (`action`).
- **Time** it happened, not when it was sent, in the owner's format: "2026-12-30 02:15 UTC (21:15[-1] New York, local)".
- **Verification fields** stay visible: commit, diff_hash, a tx hash or an address, as inline code.
  The app shows them short (`de8ab11…`, `0x5290…9EE7`); a tap shows the whole value and copies
  it. Signal gets the whole value.
- **One link**, alone on the last line, to the private details page: the self-edit review page,
  `/alerts/<id>`, `/approvals/<batch>`, `/tasks/<id>/runs/<run>`. The app shows it as a link card.
- **Fields fit the type.** A reminder has no link, and an urgent alert says how to silence it.

Approvals are the exception: they show each item's exact action in full, how to reply, and the batch's page.
Never shorten or hide what's being approved behind the link.

Signal gets the same card as plain text. A notification shows its title, kind and status. Mormo's own reply to
one of these events is one line and doesn't repeat the card.
