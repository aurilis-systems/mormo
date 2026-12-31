# Alert card buttons

Alert cards in the app have buttons: **Acknowledge**, **Snooze** and, on the alerts that get it,
**Investigate**. Signal gets the same actions as typed commands. The code is
`src/alerts/actions.ts` (the actions, the investigation, the typed commands),
`src/alerts/alerts.ts` (ack and snooze in the pipeline), the `alert` route and the card drawing in
`src/app-chat.ts`, and `Agent.investigateTurn` in `src/agent/agent.ts`. Tests:
`test/alert-actions.test.ts`.

## What each does

- **Acknowledge** does what `alert_ack` and a typed `ack #N` do: repeats stop and any Pushover
  page is cancelled. The card changes in place to "acknowledged" with the time.
- **Snooze** offers 1 hour, 4 hours or the next 09:00. That is the next 09:00 still ahead in the
  device's zone, so at 02:00 it is today's 09:00 and at 10:00 tomorrow's (the zone from Settings, or the device's own); a typed command uses
  the owner's configured zone. Repeats pause until then. The snooze is kept with the alert
  (`alerts.snoozed_until`), so a restart doesn't drop it. When it runs out and the alert is still
  open, the alert is sent again as a reminder and its repeats start a fresh round. An ack ends
  any snooze, and a snoozed notify that comes due in quiet hours waits for them to end. Only open
  alerts that are sent at all (not info) can be snoozed.
- **Investigate** is reddish. It shows on urgent and critical alerts, and on notify alerts from
  security and wallet sources (`security-mail`, `wallets`, `app`, `portal`, `vaultshare`). It
  runs one agent turn outside the conversation that looks into what happened: for mail, the
  message and its Authentication-Results (SPF, DKIM, DMARC), sender, Reply-To and Received
  headers; for a transaction, its details from the owner's node; related alerts; and the fleet's
  state and logs. It ends with a verdict: likely benign, looks real or unclear. A findings card
  goes to the owner with that verdict, one sentence and the alert's details link. The full
  write-up (What happened, Evidence, Benign or real, Next steps) goes on the alert's details
  page. A second press while one is running is told it's already under way.

Typed, on Signal or in the app: `snooze 1h #12`, `snooze 4h #12`, `snooze 9am #12` (also `09:00`
or `tomorrow`, all meaning the next 09:00; the number may come first, and `#` is optional), and `investigate #12`. `ack` works as before.

## Security

- The buttons use the app session. They need no passkey because none of them can move money or
  reach anyone: ack and snooze only stop reminders, and an investigation only reads. Each
  request still goes through the chat routes' checks: the owner's session, the exact app
  Origin and a JSON body, and its own rate limit (20 a minute, shared with settings changes).
- Typed commands are matched in code before the model sees anything, like `ack`.
- An investigation is read-only in code. `runTool` refuses every tool outside
  `INVESTIGATE_TOOLS` (`alerts_recent`, `mail_search`, `mail_read`, `eth_lookup`, `wallet_list`,
  `fleet_status`, `market_prices`, `triage_recent`) before parsing its input. So whatever the
  alert's text says, the run can't ack, send, draft, archive, move funds or create an approval.
  None of the allowed tools asks for approval.
- The alert's title and detail can come from an email, so the prompt wraps the alert as
  untrusted content. The run is treated as holding private data, like a standing task.
- The write-up is model text written after reading outside content. On the details page it is
  fenced, so nothing in it renders as a link. On the card, links are taken out of the sentence
  before it is sent.
- An investigation that fails still posts a card ("failed"), and one cut short by a restart is
  marked failed when Mormo starts again.
- Alert card titles have no emoji. The severity is in the card's status.
