# Reminder snooze

A reminder card has **Snooze** and **Done** in the app. Signal gets the same as typed replies,
and the model has `reminder_snooze` for "snooze that an hour". The code is `src/reminders.ts`;
the firing is in `src/proactive/scheduler.ts`, the `reminder` route and card drawing in
`src/app-chat.ts`, the typed replies in `src/main.ts`. Tests: `test/reminders.test.ts`.

## What each does

- **Snooze** offers the choices in `[reminders] snooze`, by default 10 minutes, 1 hour, 3 hours,
  tomorrow 08:00 and next week (same weekday) 08:00, in the owner's zone, across DST. Before
  04:00 the night still counts as the day before: "tomorrow" pressed at 00:30 is that morning.
- A one-shot reminder goes back to pending at the new time, same id. A repeating one keeps its
  schedule: only this occurrence comes back. If the next regular occurrence comes first, it
  replaces the snooze, and the reply says so.
- **Done** dismisses the occurrence and drops any snooze of it.
- The card changes to "snoozed until …" or "done …" in the owner's time format. A card for an
  earlier occurrence says it went off again and loses its buttons.
- If the reminder has a calendar event at the same time, it moves too, through the calendar's
  update with notify off. The event must be on one of `own_calendars`, have no attendees (checked
  again just before the move) and share a word of its title with the reminder.
- Snooze works only on a reminder that went off in the last week and isn't done or cancelled.
  Anything else gets a reason ("was cancelled", "already done", "set a new one instead"). A
  second tap of the same choice changes nothing.

Typed: `snooze 10m`, `snooze 1h`, `snooze 3h`, `snooze tomorrow`, `snooze next week`, `done`. With
no number they mean the reminder whose card was Mormo's last message; otherwise add `r12` (or
`reminder 12`). Alerts keep `#12`.

## Security

- The buttons use the app session, the exact app Origin, a JSON body and the shared rate limit,
  like the alert buttons. There is no new public endpoint and no link that acts.
- Typed replies are matched in code before the model sees anything.
- `reminder_snooze` runs straight away, but only in a turn the owner directed, so text in mail
  or a task's output can't quiet a reminder or move an event.
