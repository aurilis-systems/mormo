# The app

A private web app at your `[pages] base_url`, on your tailnet only. Add it to your phone's Home Screen
to get notifications (on an iPhone, that needs iOS 16.4 or later). You sign in with a passkey. A
password works as a fallback if you set one.

- **home:** the chat, and the latest brief.
- **work:** ops (what Mormo is doing now), self-edits, activity and research trials.
- **library:** briefs and reports.
- **money,** at `/app/money` but not in the menu: positions and the trading bot.

Briefs, reports, vault docs and `/apod` have an **Export PDF** button. It needs you signed in on that
browser. Emoji and non-Western letters can't be included yet; the page says so when some were left out.

The code is `src/app.ts` (the pages), `src/app-chat.ts` (the chat), `src/app-uploads.ts` and
`src/push.ts`.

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
- Photos, PDFs and videos you send are kept on the server until you ask Mormo to delete them. Other uploads go
  after a day.
- Files Mormo sends show in the chat for 30 days: pictures, audio and videos in place, anything else as a download.

## Approving

An approval is a card with each item's exact action. Untick what you don't want, then **Approve** with
Face ID or your device's passcode, or **Deny**. Being signed in isn't enough to approve.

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

In **Settings**, under the chat, tap **Turn on notifications** on each device, then **Send test
notification**.

- Everything Mormo sends is pushed, except while the app is open on screen. Urgent and critical alerts
  are pushed even then.
- A notification shows a title and a short preview, with no links, codes or long numbers. It's encrypted
  to your device, so Apple, Google or Mozilla only see its size and time.
- **… also gets** shows if you've set up iMessage or the deprecated [Signal](signal.md). It decides what's
  sent there too: everything (the default), urgent and critical alerts, or nothing. Whatever you pick, it
  gets anything no device received, and replies while you're writing there.
- With only the app, a message that reaches no device waits in the chat. [Pushover](configuration.md) can
  still page you for critical alerts.
- **Turn off on all devices** is for when Mormo tells you about a device you don't recognize.

Settings also has the mode (standard, smart or fast), message colors and the time zone shown.

## Signing in on a new device

Ask Mormo for "an app passkey link" and approve it. If you can't sign in anywhere, make a link
[on the server](setup.md#3-the-app).

## Security

- Every request needs your session and must come from the app's own address. Portal users can't reach
  the app.
- Uploads are checked by their first bytes, not their name. HTML, SVG, scripts, Office files and
  archives are refused. Files are stored under random names, never run, and served so they can't act as
  a page.
- A retried message isn't sent twice: each carries an id the server remembers for 30 minutes.

Tests: `test/app-chat.test.ts`, `test/app-uploads.test.ts`, `test/alert-actions.test.ts`,
`test/reminders.test.ts`, `test/live-reply.test.ts`.
