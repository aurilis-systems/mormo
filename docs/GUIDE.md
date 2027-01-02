# What you can ask

Write to Mormo in the app, or on iMessage if you've set it up: text, a voice note, a photo or a PDF. These are
examples, so phrase things however you like. Anything that reaches other people, spends money or
publishes waits for your **yes**. [Approvals](approvals.md) has the exact rules, and features whose
accounts you haven't [set up](configuration.md) aren't there.

## Commands

| Send | What happens |
|---|---|
| `yes K7RA`, `no K7RA` | Approves or declines the request with that code. In the app, use the buttons on the card. |
| `ack`, `ack 12` | Stops repeating alerts: all of them, or #12. |
| `snooze 1h #12`, `investigate #12` | Pauses an alert, or has Mormo look into it. |
| `/status`, `/pending` | How Mormo is doing, and what's waiting for your yes. |
| `/weekly`, `/backup` | Writes the weekly review, or runs a backup, now. |
| `/testpage` | Tests the emergency page to your phone. |
| `/new` | Starts a fresh conversation. Your notes carry over. |
| `/help` | Lists these. |

Times are shown in UTC with yours beside them: `2026-11-30 17:53 UTC (09:53 San Diego, local)`. `[+1]`
or `[-1]` means your date is a day later or earlier.

## Day to day

**Reminders and notes**

- "remind me at 4 to call the bank" / "every weekday at 8:30 remind me to take my meds"
- "snooze that an hour" / "what reminders do I have?" / "cancel the rent reminder"
- "remember I prefer aisle seats" / "what do you remember about me?" / "forget the note about X"

**Mail**

- "anything important today?" / "find the internet bill from October"
- "what's in the PDF Alex sent?" / "forward me that PDF"
- "draft a reply to Alex saying Tuesday works", then "send it" (asks first)
- "clean up my inbox". Junk and routine mail is archived at once, and recent important mail asks
  first. "archive everything older than a year" shows you a count before it asks. "undo that" puts
  either one back.
- "who am I waiting on?" / "what do I owe replies to?" / "dismiss that, it doesn't need a reply"

Mormo checks for new mail every 10 minutes and tells you about what's important, or only what's
urgent during quiet hours (23:00 to 07:30). An important reply you've owed for two days gets one nudge.

**Calendar**

- "what's on tomorrow?" / "am I free Thursday afternoon?"
- "put the dentist on Friday at 7" / "it's on Thursday, not Friday" / "cancel it". With no guests it's
  done at once. With guests Mormo asks first, because Google emails them.
- "add that invite" / "any invites I haven't dealt with?" An emailed invite is copied to your calendar
  without its guests, so the organizer hears nothing.

Flight, hotel, car and train confirmations from known companies go on your calendar by themselves.
Others wait: "add the held booking".

**Standing tasks and promises**

- "every Monday at 9 check flight prices to Lisbon and tell me if anything is under $500"
- "when my family forwards a booking, add it and tell me"
- "what tasks do I have?" shows each one's cost so far / "cancel task 3"
- "after that ships, remind me to rebuild #157". Mormo keeps a list of what it said it would do.

A task runs on its own, at most every 15 minutes, and stays quiet when there's nothing to say.

## Finding out and writing up

**Research, news and weather**

- "compare the 3 best e-bikes under $2k, with sources" / "summarize this: <link>"
- "look into this repo and give me a report: <link>" / "research X" starts a [research job](research-runner.md#research-jobs).
  It reads up, builds and tests the software in a sandbox, and sends you a verdict and a report page, with no links to approve.
- "screenshot example.com" / "save that page as a PDF" uses Mormo's own [browser](research-runner.md#the-browser),
  for public pages only. It has no logins. Mormo also reads the web with it when it looks things up.
- "how did Nvidia do last quarter?" / "what has Tesla filed this month?" comes straight from the SEC.
- "what's the news?" / "add the Financial Times feed" / "weather in Lisbon this weekend"

**Travel**

- "flights JFK to ATL Dec 10, Delta" gives a page of options with booking links. Mormo doesn't buy
  flights.
- "boutique hotel on the Lower East Side this weekend", then "book the second one". Booking needs a
  Nuitee account, shows the full price and cancellation terms, and refuses anything over your limit
  ($1,500 by default).
- "my hotel bookings" / "what airline credits do I have?"

On a flight day you get a check-in reminder, and live delays and gates if you've added a FlightAware
key. Passport and Known Traveler numbers go in with `scripts/set-traveller.sh`, never in chat.

**Documents**

- "draft a packing list for a 3-day ski trip" / "add a section on avalanche gear"
- "check my changes to the packing list" / "find my notes on the lease"

They're markdown files in a folder synced to your computer, with every version kept on the server.

**Pages, files and charts**

- "write that up as a page" gives a private link that works only on your private network.
- "make a shareable page of this for Alex, and delete it in a week" gives a public one. "update the trip
  page" keeps the same link, and "put it back how it was" restores an earlier version.
- "chart ETH this week" / "send me that as a CSV" / "what files have I sent you?"
- "send that as a green terminal" or "as a receipt" makes a printout image.

**Small sites**

- "make a little browser game where a bat dodges lanterns" gives a private preview.
- "make the bat game public" asks, then publishes exactly the preview you tried.

## Money

- "what's my net worth?" / "how's my Aave position?" / "how's ETH doing?" / "gas right now?"
- "watch 0x123… as savings.eth" / "tell me if ETH drops below $1,900" / "tell me when 0xabc… confirms"
- "I bought 2 ETH at 1,950 yesterday" / "how are my positions doing?" Mormo keeps a ledger and checks it
  against the chain.
- "what's on Coinbase?" Mormo's key there can only look.
- "send 500 USDC from mysafe.eth to alice.eth". Mormo prepares a proposal for
  Callisto, a separate wallet app, where you check and sign it. Mormo holds no keys to your wallets.
- "I'm about to execute a Safe transaction" quiets alerts about your own transactions for an hour.

Without being asked, it alerts you to:

- changes to a Safe's owners, threshold or modules, and new proposals;
- money or approvals leaving a watched wallet;
- a falling Aave health factor (1.6, 1.3 and 1.15 by default);
- big price moves (7% in an hour, 12% in a day) and USDC losing its peg.

**The trading bot** is an experiment, off by default. It trades ETH against USDC from its own wallet
for a day, within fixed limits. "set up the trading bot", "how's the bot doing?" and "kill the bot"
all work, and its dashboard needs your passkey for every button. Fund it from an exchange, not from a
wallet you'd rather not link to it.

## Private things

- "store my Amex number" sends a one-time form, so the number never goes through the chat.
- "show me the door code" asks, then sends a link that works once and expires in 5 minutes.
- "what do you have stored?" lists labels only.
- "add Sam to the portal with the library" gives someone else a login to only the areas you name.
  "revoke Sam" cuts it off at once. [Setup](setup.md#second-users) has the steps.
- "vault share link" is a page for sending a portal user a secret, encrypted in your browser.

## Alerts

| Level | What happens |
|---|---|
| info | Kept for the brief. |
| notify | One message, held during quiet hours. |
| urgent | Sent at once, and repeated every 10 minutes, up to 6 times, until you `ack`. |
| critical | Urgent, plus a Pushover page that rings through silent mode until you acknowledge it. |

- "what alerts are open?" / "explain alert 12"
- "is the server ok?" / "was anything down overnight?" The server, Mormo, the Ethereum node and any
  websites you list are checked every 5 minutes.

## Briefs, reviews and history

- "send me a brief every morning at 8" sets one up as a standing task. "send me Tuesday's brief" finds an
  old one, and `/briefs/designs` in the app changes how they look.
- A weekly review comes on Sunday at 18:00: done, slipping and next week.
- "what did we do last week?" / "did the email to Alex go out?" / "any failed approvals this month?"
- "what did you cost this week?" You also get an alert when a day passes your limit ($60 by default).
- **ops** in the app shows Mormo working: what needs attention, what's running, every background job, builds,
  costs and logs. "ops page?" sends a link to it.

## Mormo itself

- "smart mode" uses the stronger model for every reply, at about twice the cost. "fast mode" is
  quicker, at about four times. Both end after a day, and "back to normal" ends them sooner.
- "add a /weather command" / "make the brief skip empty sections". You approve the brief, a sandboxed
  builder writes and tests the change, and you approve the result before it ships. A build takes 5 to
  30 minutes and costs about $1 to $8. [Self-edits](self-edits.md) explains it.
- "show the test log for #4" / "revert #3"
- "what's happening with that build?" Mormo says what's running and what's stuck, and can propose a
  repair, such as restarting a stuck build.
- "is everything up to date?" lists everything it keeps current. Most of it updates by itself. For a new major
  version or a new Claude model, Mormo tests it first and asks you. "Go back to Sonnet 5.6" undoes a switch.
- "try the npm package left-pad 1.3.0" runs public software in a [sandbox](research-runner.md) and
  reports back.
