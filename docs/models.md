# Models

Everything Mormo asks a model to do, what it sends, what it costs, and what happens when the API is
down. All of it runs on Claude today. The [roadmap](roadmap.md#any-model) covers other models.

## What calls Claude

| Job | Model setting | What it's sent |
|---|---|---|
| Your conversation, approval follow-ups, briefs | `model`, or `smart_model` / `fast_model` in those modes | The conversation so far, your notes, your files, and everything Mormo's tools looked up |
| Standing tasks and the weekly review | `model`, always in standard mode | The task's instructions and memory, and what its tools look up |
| Advisor: a second opinion on hard questions | `advisor_model`, in standard mode only | The conversation |
| Sorting new mail | `triage_model` | Each new email's headers and body, your notes and `owner_context` |
| Follow-ups, bookings, airline credits | `triage_model` | The emails in question |
| [Legal check](legal-check.md) | `[legal_check] model` | Your request, and the action about to run |
| Fact check on replies that state unlooked-up facts | `[fact_check] model` | Your request and the draft reply |
| "Is it back?" probe in an outage | `model` | The word "ping" |
| Self-edit builds | `smart_model`, if it's an Opus | Mormo's source code and your request |

Only the first two rows can use tools. The rest get text and must answer in a fixed format.

Mormo looks things up with its own `search_web` and `browse_page`, whatever the model. Anthropic's
`web_search` and `web_fetch` are the backup, up to 12 uses each per call: for when Mormo's own fail, the
month's searches run low, or the page is a PDF. Nothing marks their results as untrusted, but the prompt
names web content as such. `[web] anthropic = false` turns them off.

**In standard mode** the example config uses Sonnet and consults Opus. The built-in defaults use Opus for
nearly everything, which costs more, so start from `config.example.toml`.

## New versions

Once a day Mormo asks the Claude API which models there are. A newer Opus, Sonnet or Haiku than the one in use is
put through the [behaviour suite](development.md#behaviour-suite), with the one in use beside it, and you get the
scores and costs. A run costs a few dollars, once per new model. If it did at least as well, the message has an
approval to switch; that changes every setting of that family except `fast_model`, over what the config file says.
"Go back to Sonnet 5.6" undoes it (`model_switch`). Editing a setting in the config file wins over an earlier
switch. The code is `src/models.ts`.

## What leaves the server

Whatever a call needs, from the table above. That includes private mail and calendar entries when you ask
about them. Photos and PDFs are uploaded to Anthropic's file storage. Deleting one in Mormo deletes that
copy too, once no conversation needs it. Mail attachments Mormo reads are uploaded and not deleted
([issue](../ISSUES.md)). Opus 5.6 needs an Anthropic account that keeps API data for 30 days; under zero data
retention, use Opus 5.5.

Never sent: voice recordings, stored secrets, wallet and Signal keys, and API keys.

## Cost

- Every response is priced in code (`src/usage.ts`) and recorded by job. "What did you cost this week?"
  shows it. It's an estimate, not Anthropic's bill.
- An alert goes out when a day passes `[spend] daily_alert_usd` ($60 by default), and again at twice that.
  Nothing stops spending, so set a limit in the Anthropic console too.
- Self-edit builds, at up to $8 each, and trials of new models aren't in those totals. Each build's review page shows its cost.
- The system prompt and tool list are cached for an hour, which is most of what keeps routine turns cheap.
- In smart mode a reply costs about twice as much, and in fast mode about four times.
- Fast mode has its own model, because not every model has fast output. Changing model partway through a
  conversation, between smart and fast included, writes the cache again.

## When the API fails

`src/apihealth.ts` sorts failures into billing, a rejected key, rate limits, and overload or no connection.

- **Your messages are kept** and answered in order when it's back.
- **You're told** after 2 failed calls or 5 minutes for billing or key problems, and after 15 minutes for
  the rest.
- **Briefs and tasks catch up** if they're less than 12 hours late.
- **Reminders, alerts, watches, health checks and backups carry on**, because they don't use the model.
- **Approvals still work.** The action runs, without a reply from the model.

The gaps in this are in [ISSUES.md](../ISSUES.md), "Open findings from the audits".

## The API key

It's in `/etc/mormo/env`, and `deploy/selfedit/setup.sh` copies it to `/etc/mormo-builder/env` for the
builder. To change it:

1. Create a new key in the Anthropic console.
2. Replace the `ANTHROPIC_API_KEY=` line in `/etc/mormo/env` with an editor, so it isn't left in your
   shell history.
3. Run `sudo systemctl restart mormo`, then `sudo bash /opt/mormo/deploy/selfedit/setup.sh`.
4. Send Mormo a message, then revoke the old key.

You can give the builder a key of its own, with its own spending limit, by editing
`/etc/mormo-builder/env`. Running the setup script again overwrites it.
