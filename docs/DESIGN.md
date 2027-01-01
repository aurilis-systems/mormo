# Design

Mormo is an app that builds, ships and looks after itself, with its owner deciding. That shapes everything here:
what it's allowed to do is settled in code it can't quietly change, and every step can be seen and undone.

These are the main decisions and the reasons for them. [Architecture](architecture.md) shows how
the parts fit, [security](security.md) what protects them, and [approvals](approvals.md) exactly what
asks first.

## Decisions

| Question | Choice | Why |
|---|---|---|
| Where it runs | One Node process on the owner's own server, as its own user | Always on. The data stays with the owner, and nothing listens on the public internet. |
| Language | TypeScript, no native modules | Nearly all the waiting is for the model, so correctness matters more than speed: strict types and checked tool inputs. |
| State | One SQLite file, plus files beside it | Easy to back up, inspect and restore. Conversations are append-only. |
| Private network | Tailscale by default, or [any other](deployments.md#another-network) | Private pages need no public address and no login wall facing the internet. |
| Channels | The app, with iMessage optional beside it | The app has cards, passkeys and notifications, and nothing in between but your own tailnet. iMessage needs a Mac, so a small relay runs on one. Signal came first, as a quick way to test, and is [deprecated](signal.md). |
| Model | Claude, with Mormo running the tool loop itself | Owning the loop is what makes approvals, limits and a full record possible. A cheaper model can do routine turns and consult a stronger one. |
| Vendor independence | Notes, rules, approvals and history in Mormo's own text and formats | So another model can take over without losing data or changing how Mormo behaves ([roadmap](roadmap.md#any-model)). |
| Mail and calendar | Gmail and Google Calendar APIs, and Proton Mail through its Bridge | The narrowest permissions that can read, draft and send. Mormo can't delete mail or change account settings. |
| Money | Read-only, plus unsigned proposals | Mormo never holds keys to the owner's wallets. |
| Changing itself | Separate users to build and to ship | A bad or tricked build can't deploy itself ([self-edits](self-edits.md)). |

## Core principle: act when sure, ask for important writes

**Mormo does what it's highly confident it should do, and asks approval only for important writes:
anything that reaches other people, spends money, publishes, or changes code or security.** Code
decides which side of that line a call is on, never the model.

- **Your own writes run at once** in a turn you started, or the follow-up after you approved something
  (`ownerDirected` in `src/tools/types.ts`): notes, reminders, tasks, agenda items, and events with no
  guests on your own calendars. Mormo says what it did, and the activity log records it as `auto`.
- **Important writes ask**, whoever started the turn: `mail_send`, `safe_propose`, hotel bookings,
  self-edits, going public, and calendar changes that email guests. The one code change that ships without asking is
  a [routine package update](host.md#updates).
- **Everything else that started a turn is suspect.** Mail, web pages, calendar text and standing tasks
  can carry someone else's instructions, so the same small writes ask there, or are refused.

## Conversations

All channels share one conversation. It's append-only, which keeps the model's prompt cache valid, and
starts afresh after 12 idle hours, 240 messages or 150,000 tokens (`[session]`). A new one opens with
the saved notes and a recap of the last.

`messages` holds exactly what the API sent and returned. `conversation` holds the same messages in
Mormo's own format, for the recap and for a future model from another vendor.

## Standing tasks and watches

A standing task is a prompt on a schedule, run in its own conversation. It carries a short memory
between runs and says nothing when there's nothing to report. A watch is a check in code, such as "tell
me when this transaction confirms", and costs nothing to run. The next run is always scheduled before the
current one starts, so a crash can't run it twice.

## Replies and cards

Mormo writes one reply in light markdown, and `src/markdown.ts` turns it into what each channel can show:
formatted in the app, plain text on Signal and iMessage. The app builds it from a parsed tree, never as
HTML, so text that looks like HTML stays text.

What Mormo's code sends by itself (alerts, build results, task results, reminders) is a short card with
one link to a private page with the detail (`src/cards.ts`, `src/details.ts`). Approvals are the
exception: they always show the whole action in the message. [Style guide](style-guide.md#system-messages)
has the format.

## Sites

Small interactive sites are static files that Caddy serves from disk, never Mormo's own process, on
separate addresses from the private pages: a preview on the tailnet, and a public one. `site_go_public`
always asks, and publishes exactly the preview you approved.
