# Roadmap

What is planned and how far along it is. It is a direction, not a schedule. Known problems are in
[ISSUES.md](../ISSUES.md).

## Where this is going

**Software that builds more software like itself.** Mormo is the first example: an app that can be asked for a change,
build and test it, ship it with its owner's OK, notice when something breaks, and repair it. The goal is for Mormo to
start other apps that come with the same traits, for you or for people you share them with.

| Trait | Mormo today | An app Mormo builds, later |
|---|---|---|
| You decide | Approves exact changes, with a passkey | The same, by its own owner |
| Built safely | Separate users build and ship, in a sandbox | Its own pipeline, which it can't change |
| Traceable | Every change has a version, a changelog entry and a way back | The same, from its first version |
| Repairs itself | Undoes a bad release, diagnoses failed builds, proposes fixes | Reports its own trouble, and Mormo proposes the fix |
| Stays current | Updates itself, and checks each one | The same, without being asked |
| Keeps to itself | Your data stays on your server, with small keys | Its own user, data and keys, and no way into Mormo's |

What exists today is the first column, and [small sites](GUIDE.md#finding-out-and-writing-up) with a private preview and an
approved publish. Of the second column, the pipeline is built ([apps](apps.md)) and nothing uses it yet. The likely order:

1. **Make the pipeline work for any repository.** Done: each app has its own users, folders, key and rules, and no
   way to reach Mormo.
2. **One small real app,** with its own repository, user, database and address, built and shipped the same way.
3. **Looking after it:** health checks, rollback, backups and updates, as Mormo has for itself.
4. **A starting point** with all of that included, so the next app begins with it.

Still to decide: how much an app may do without asking, and how someone other than Mormo's owner approves changes to
theirs. Whatever the answers, an app that's broken into must not be a way to Mormo's mail, money or pipeline.

## The app first, messaging apps optional

A server install now needs only the app. iMessage is optional, and [Signal is deprecated](signal.md).
Plan: [app-not-signal-plan.md](plans/app-not-signal-plan.md).

- **Done:** chat in the app, passkey approvals, photos and files, voice notes, push notifications,
  replies shown as they are written, files from Mormo in the chat, an install without Signal, and one
  structure for the whole app: chat, inbox, ops, library and settings.
- **Next:** a visual redesign on that structure ([how to work on it](app.md#working-on-it)).
- **Left:** quoting and reactions, quick-action buttons, typed outbound messages, and removing Signal's
  code once nobody runs it.

## Any model

In progress. Mormo runs only on Claude today. Any model, from any vendor or running locally, should
be able to take over a job without losing data or changing how Mormo behaves.

- **Done:** notes, tasks, approvals, documents, the reply rules, web search and reading web pages don't
  depend on a vendor. Every
  message is also kept in Mormo's own format, and the photos and PDFs you send are kept on the
  server. The behaviour suite runs on any Claude model.
- **Left:** choosing a vendor or a local model in the configuration, and switching between models
  automatically by job. Before that: one interface in front of the model, then move the small jobs to it
  first, then the main chat. Details are in [ISSUES.md](../ISSUES.md), "Drop-in models".

## Anyone's server

Plan: [generalization-plan.md](plans/generalization-plan.md).

How Mormo is run today is one case, not the requirement. It should fit the machine, network and proxy people already have,
and say plainly what it can't do there ([ways to run it](deployments.md)).

- **Done:** the host's name is configuration, tools for integrations you haven't set up are left out, and any private
  network can be used in place of Tailscale.
- **Next:** self-edits and the host updater without Tailscale, then a real install on a different setup to find what we missed.
- **Left:** any storage for backups, sites without Caddy or Cloudflare, other Linux systems and ARM, and perhaps a container
  image. Move the remaining domains, wallet names and personal preferences out of the code, make
  the defaults generic, and add a guided setup and a config check.

## Following through

Mormo should raise its own open commitments when they become actionable, not wait to be asked. Plan:
[proactive-loop-plan.md](plans/proactive-loop-plan.md).

- **Done:** the agenda, where it records what it promised to do later, and "Ask again" on an approval that expired.
- **Left:** checking conditions in code, asking at sensible times without repeating itself, and re-offering
  expired approvals by itself.

## Sturdier self-edits

- **Done:** one ship offer at a time, held while a build runs. A diagnosis when a build fails. Interrupted builds
  and failed pushes are retried. Repairs you approve ([self-edits](self-edits.md)).
- **Left:** give Mormo's own builder the closed network that [apps' builders](apps.md#kept-apart) have. Rebase a build when `main` has moved, so it doesn't have to be built again.

## The chat app

Paused: a demo of a separate end-to-end encrypted chat for the owner and friends, not in use. Plan:
[chat-app-plan.md](plans/chat-app-plan.md).

- **Done:** a first build with invites, passkeys and one-to-one text ([chat-app-run.md](chat-app-run.md)).
- **Left:** the planned MLS encryption, safety numbers, push, small groups and images.

## Smaller things

- **Mail:** a VIP list, and a second nudge when urgent mail goes unanswered.
- **Documents:** daily briefs saved to the vault, and export to Google Docs.
- **Alerts:** new tailnet devices, server logins, cloud changes, and depegs beyond USDC.
- **Time zone:** worked out from travel instead of set by hand.
- **The browser:** Chromium as a second one, in the same sandbox, for pages
  [blood-browser](research-runner.md#the-browser) gets wrong. Worth it only if that happens often.
- **Outside watch:** an off-site check that notices when Mormo itself is down.
