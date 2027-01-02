# Changelog

What changed for the person using or running Mormo, newest first. Versions are `0.MINOR.PATCH`: a
minor for new features or a change you'd notice, a patch for fixes only. 1.0 waits until someone
else can run it without editing the code. How to cut a release is in
[docs/development.md](docs/development.md).

## Unreleased

## 0.15.0 (2027-01-02)

### Added

- **Ask for a report and get one, with no links to approve:** "look into this repo" or "research X" starts a job that sees only your message,
  reads the web, builds and tests the software in the sandbox, and sends you a verdict and a private report page. (#219)

## 0.14.0 (2027-01-01)

### Added

- **Archive a self-edit you're done with:** one that failed or won't ship leaves the builds list, and can't ship until you unarchive it.
  Its page says when a later self-edit replaced it, and the pages and list are easier to read on a phone. (#218)

## 0.13.1 (2027-01-01)

### Internal

- Check and update the legal, security and linked docs (#215)

## 0.13.0 (2027-01-01)

### Added

- **Mormo has a license:** Apache 2.0, with copyright held by Aurilis Systems L.L.C. (#214)

## 0.12.0 (2027-01-01)

### Added

- **A failed self-edit's page says why it failed** and which later one replaced it, in the builds list too. If nothing has, a
  Diagnose button has Mormo read its logs, explain the cause in chat and maybe propose a retry, which still needs your OK. (#213)

## 0.11.0 (2027-01-01)

### Added

- **Mormo can run on any private network,** not only Tailscale: a LAN, another VPN or a private cloud. Name it in `[pages] networks`.
  Tailscale is still the default, and the docs now say what Mormo needs apart from how it happens to be run today.

## 0.10.0 (2027-01-01)

### Changed

- **Approvals you can read:** a card says in a few plain lines what would happen, then links a page with everything in
  full. Research trials say what they try and why, instead of pasting commands, and the page explains each command.
- **Links on approvals can be tapped,** when they're Mormo's own, such as a site's preview. Any other address stays text.

## 0.9.0 (2027-01-01)

### Added

- **Apps:** Mormo can build, check and ship other repositories, with the same two approvals as its own changes. Each one is
  set up by hand, and is kept apart from Mormo and from the others. None is set up yet.

## 0.8.0 (2027-01-01)

### Changed

- The copies of your data that each deploy leaves on the server are deleted after 14 days. What you erase from the
  chat is then gone from the server too.

## 0.7.0 (2026-12-31)

### Added

- **Inbox:** everything waiting for you is in one place, with a count in the menu: approvals, urgent alerts and
  reminders. An approval also stays in a line at the top of the chat until you answer it.
- **Ops** is in the top menu, in seven tabs, and starts with what needs attention.
- **Files:** see, download and delete everything you've sent. Deleted files can be put back for a week.
- **Chat history:** start over with a clean chat, or erase messages for good, in settings.
- "Ask again" on an approval that ran out, and "Sign out other devices" in settings.

### Changed

- Approvals for work on Mormo itself wait 12 hours instead of 30 minutes.
- Tapping a notification opens the approval or alert it's about.
- The menu is now chat, inbox, ops, library and settings. Old links still work.

### Fixed

- A private page that failed partway no longer leaves the browser waiting.

## 0.6.3 (2026-12-31)

### Internal

- Move Node.js to version 26 (#212)

## 0.6.2 (2026-12-31)

### Fixed

- Running the host setup script again no longer puts an older Node or signal-cli back.

## 0.6.1 (2026-12-31)

### Fixed

- Alerts about updates close by themselves once the update is in or the problem is gone.

## 0.6.0 (2026-12-31)

### Added

- Your Mac test-restores the newest backups every week and tells Mormo, which alerts you if that stops for 10 days.

## 0.5.0 (2026-12-31)

### Added

- When a new Claude model comes out, Mormo tests it beside the one in use and sends you both scores and costs, with
  an approval to switch. "Go back to Sonnet 5.6" undoes it.
- New major versions of Mormo's packages, and of Node, come to you built and tested, with one approval to ship.
- The server's update scripts are installed with each release, checked first and put back if they don't run.

## 0.4.0 (2026-12-31)

### Added

- Ask what a company reported or filed, and the answer comes from the SEC: results with the year before, recent
  filings, and a search of the filings' text. Private companies show up only when they've filed about raising money.

## 0.3.0 (2026-12-31)

### Added

- Send Mormo a video in the app (up to 4 GB, with a progress bar) or on Signal, and it can edit it on the
  server: speed up or slow down, trim, mute, shrink, convert for the iPhone, or grab a frame. You get
  the result back in the chat or as a private link, with its length and size.
- Mormo can repair its own pipeline, once you approve: run the build queue, restart or give up on a
  stuck build, restart the research worker, or start an approved ship that hasn't. It can also read
  those services' logs.
- Mormo looks things up on its own, without relying on Anthropic's web tools: it searches Google through your
  SerpApi key and reads pages in its own headless browser, blood-browser, JavaScript included. It can send you
  a screenshot or PDF of a page too. The browser runs in a sandbox, for public pages, with no logins
  ([how](docs/research-runner.md#the-browser)).
- Searches use Mormo's own sources first: a map of every named US place, a copy of Wikipedia, and GitHub, npm
  and PyPI. Google is asked last, so your monthly searches go further ([how](docs/own-search.md)).
- Mormo has its own copy of Wikipedia, refreshed monthly, and links you to the live article when it uses it.
- Ask how warm the water is or when high tide is, and the answer comes from NOAA's and the US Geological Survey's
  own instruments.
- Mormo keeps everything it uses up to date: its browser, map data, copy of Wikipedia and npm packages, beside the
  server's own software. Package updates ship by themselves at night when they're routine and everything passes;
  any other asks you. Ask "is everything up to date?" to see it all
  ([what and when](docs/host.md#updates)).
- An **Export PDF** button on briefs, reports, vault docs and your private `/apod` pages. The PDF is made
  in your browser (#209).
- Files Mormo sends you show in the app, and stay there for 30 days.
- A command on the server makes an app passkey link, for a first sign-in or if you lose every passkey
  ([how](docs/setup.md#3-the-app)).

### Deprecated

- Signal. The app replaces it. It keeps working where it's set up, and new installs don't include it
  ([turning it off](docs/signal.md#turning-it-off)).

### Changed

- Files go to Signal only when the message does: pick what it gets in the app's settings.
- Mormo runs on Opus 5.6 and Sonnet 5.6. Fast mode stays on Opus 5.5, because 5.6 has no fast output on
  the Claude API; `fast_model` in the config sets it.
- Every change that ships, self-edits included, gets its own version, a section here and a git tag.
- The docs are rewritten, at about half the length: [using Mormo, running it and how it works](docs/README.md).

### Fixed

- The astronomy picture page (`/apod`) reads from NASA's new site, now that the old one is gone. If today's
  picture isn't up yet you get the latest, and if NASA can't be reached the page says so.
- Research trials that use the network work. The first request used to crash the worker, which then
  started the same trial again every 30 seconds.

## 0.2.0 (2026-12-31)

Self-edits you can follow and trust, and a tidier app.

### Added

- `pipeline_status`: ask whether a build, ship or trial is stuck, and Mormo looks before answering:
  which step, for how long, that step's limit, and what waits on what.
- When tests fail, the builder runs them again on `main` without the change. If `main` is the broken
  one, Mormo proposes a fix for it instead of retrying the change.
- Snooze and Done on reminder cards ([docs/app.md](docs/app.md#alerts-and-reminders)). (#203)
- Switch between standard, smart and fast in the app's settings. (#204)

### Changed

- The app has three areas: home, work and library. Self-edits get a full review page: timeline,
  brief, checks, every file and the diff. (#205)
- Each build step has its own time limit, so a long but healthy build is no longer called timed out.
- A new build can no longer kill a ship. A build that a ship interrupts goes back in the queue.

### Fixed

- A build whose model run fails, or is cut off at its budget or time limit, is a failure with its
  reason. It used to come back as "no change", or as ready with half a change in it.
- A ship that is killed partway is reported, and rolled back if it was already deploying.
- When a deployed change can't be pushed to GitHub, you're told, the push is retried, and builds and
  ships wait for it. Before, the next ship would have undone it without a word.
- Builds no longer fail, or hang, in the hours when the date in UTC is already tomorrow.
- Deploys restart the research worker, so it no longer runs old code.

### Security

- `ws` 8.23.4: four denial-of-service advisories.

## 0.1.0 (2026-12-30)

Everything before this changelog, from the first commit on 2026-11-11.
