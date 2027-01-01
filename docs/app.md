# The app

A private web app at your `[pages] base_url`, on your private network only. Add it to your phone's Home Screen
to get notifications (on an iPhone, that needs iOS 16.4 or later). You sign in with a passkey. A
password works as a fallback if you set one.

| Section | What's there |
|---|---|
| **chat** | The conversation. What needs your OK stays in a line at the top until you answer it, however far the messages move on. |
| **inbox** | Everything waiting for you: approvals, urgent alerts and reminders that are due. The number in the menu counts them. Tabs hold every past approval and alert. |
| **ops** | What Mormo is doing, and what needs attention first. Tabs: now, builds, schedule, system, activity, research and log. |
| **library** | The latest brief, your [files](#files), and all briefs and reports. |
| **settings** | Notifications, mode, time zone, message colors, signed-in devices and [chat history](#clearing-the-chat). |

Positions and the trading bot are at `/app/money`, which isn't in the menu.

Briefs, reports, vault docs and `/apod` have an **Export PDF** button. It needs you signed in on that
browser. Emoji and non-Western letters can't be included yet; the page says so when some were left out.

## Sending

- **Photos, files and pasted images** go with **+**, by pasting, or by dropping them on the page. Up to
  10 at a time: photos (made smaller in the browser, with their location removed), videos (MP4, MOV,
  M4V, WebM) up to 4 GB, PDFs up to 25 MB, and .txt, .md, .csv and .json up to 1 MB. A video uploads in
  8 MB pieces with a progress bar, and Retry carries on where a dropped connection stopped. The thread
  shows it as a chip; ask Mormo for a link to watch it ([video](tools.md#video)).
- **Voice notes:** hold the microphone and let go to send. Slide left to cancel, or up to lock. With a
  mouse, click to start. Notes stop at 10 minutes. [voice.md](voice.md) covers how they become text.
- **Replies appear as they're written.** A sentence stating a fact Mormo hasn't looked up waits for the
  [fact check](models.md#what-calls-claude) first.
- Files Mormo sends show in place if they're pictures, audio or video, and as a download if not.

## Files

**library → files** lists what you've sent and what Mormo made, by kind, with search.

| Files | Kept |
|---|---|
| Photos, PDFs and videos you sent | Until you delete them |
| Other files you sent | A day |
| Files Mormo sent | 30 days |

**Delete** moves a kept file to **Recently deleted**, where you can put it back for 7 days or delete it for
good. A file that was only in the chat goes at once, and so does one you ask Mormo to delete.

## Approving

An approval is a card with each item's exact action. Untick what you don't want, then **Approve** with
Face ID or your device's passcode, or **Deny**. Being signed in isn't enough to approve.

The same card is in the chat, where it was asked, and in the inbox. Answer it in either. An answered card
folds to one line with how it went. If one runs out before you get to it, **Ask again** has Mormo set it up
afresh. [approvals.md](approvals.md) says how long they wait.

A self-edit's card is a summary with the diff's hash and a "Full review" link, which has every file,
check and log.

## Alerts and reminders

| Button | What it does |
|---|---|
| **Acknowledge** | Stops an alert's repeats and any page to your phone. |
| **Snooze** (alert) | Pauses repeats for 1 hour, 4 hours or until the next 09:00. If the alert is still open then, it comes back. |
| **Investigate** | Mormo looks into it with read-only tools and reports: likely benign, looks real, or unclear. On urgent, critical, security and wallet alerts. |
| **Snooze** (reminder) | Brings it back later. The choices are set in `[reminders] snooze`. An event with no guests at the same time moves with it. |
| **Done** | Dismisses a reminder. A repeating one keeps its schedule. |

In a messaging app, type them instead: `ack 12`, `snooze 4h #12`, `snooze 9am #12`, `investigate #12`. For a
reminder, `snooze 1h` or `done` means the one Mormo just sent. Add `r12` for another.

The buttons need no passkey, because none of them can spend money or reach anyone. An investigation is
read-only in code: `src/alerts/actions.ts` lists the only tools it may call, so an alert's text can't
steer it into doing anything.

## Notifications

In **settings**, tap **Turn on notifications** on each device, then **Send test
notification**.

- Everything Mormo sends is pushed, except while the app is open on screen. Urgent and critical alerts
  are pushed even then.
- Tapping one opens the approval or alert it's about, in the inbox.
- A notification shows a title and a short preview, with no links, codes or long numbers. It's encrypted
  to your device, so Apple, Google or Mozilla only see its size and time.
- **… also gets** shows if you've set up iMessage or the deprecated [Signal](signal.md). It decides what's
  sent there too: everything (the default), urgent and critical alerts, or nothing. Whatever you pick, it
  gets anything no device received, and replies while you're writing there.
- With only the app, a message that reaches no device waits in the chat. [Pushover](configuration.md) can
  still page you for critical alerts.
- **Turn off on all devices** is for when Mormo tells you about a device you don't recognize.

## Clearing the chat

Both are in **settings**, under Chat history.

- **Start over** empties the chat and begins a new conversation. Nothing is deleted, and **Show earlier
  messages** brings it back. Mormo keeps its notes and tasks.
- **Erase** deletes messages from the server for good: everything, or what's older than 30 or 90 days. That
  covers what you see and what the model was sent, and it needs your passkey. No tool of Mormo's can do it.

Erasing leaves files, notes, approvals, alerts, tasks, briefs and reports. It can't reach three kinds of copy:

- encrypted backups, which expire after 90 days
- snapshots taken before each deploy, whose copies of the database are deleted after 14 days ([development](development.md#deploying-by-hand))
- what the model's maker keeps under its own terms

## Signing in on a new device

Ask Mormo for "an app passkey link" and approve it. If you can't sign in anywhere, make a link
[on the server](setup.md#3-the-app).

**Sign out other devices,** in settings, ends every session but the one you're using.

## Security

- Every request needs your session and must come from the app's own address. Portal users can't reach
  the app.
- Uploads are checked by their first bytes, not their name. HTML, SVG, scripts, Office files and
  archives are refused. Files are stored under random names, never run, and served so they can't act as
  a page.
- A retried message isn't sent twice: each carries an id the server remembers for 30 minutes.

## Working on it

`npm run app:preview` runs the whole app at `http://127.0.0.1:4173` with invented data. It needs no server,
sign-in or model. Restart it after changing TypeScript; reload for scripts and CSS.

| Part | Where |
|---|---|
| Sections and tabs | `src/app-nav.ts` |
| Page shell, headers, manifest | `src/app-page.ts` |
| Routing and sign-in | `src/app.ts` |
| Pages | `src/app-chat-page.ts`, `src/app-inbox.ts`, `src/app-files.ts`, `src/app-settings.ts`, `src/ops.ts` |
| Everything the browser calls | `src/app-chat.ts`, `src/app-uploads.ts`, `src/push.ts`, `src/history.ts` |
| Browser scripts and their CSS | `src/web/`: plain files with no build step, inlined by `src/web.ts` |
| Shared look | `src/ui/` ([design system](design-system.md)) |

To add a tab, add it to `TABS` and give it a page. Tests: `test/app.test.ts`, `test/app-chat.test.ts`,
`test/app-uploads.test.ts`, `test/alert-actions.test.ts`, `test/ops.test.ts`.
