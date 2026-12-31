# Roadmap

What is planned and how far along it is. It is a direction, not a schedule. Known problems are in
[ISSUES.md](../ISSUES.md).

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

- **Done:** the host's name is configuration, and tools for integrations you haven't set up are left
  out.
- **Left:** move the remaining domains, wallet names and personal preferences out of the code, make
  the defaults generic, and add a guided setup and a config check.

## Following through

Mormo should raise its own open commitments when they become actionable, not wait to be asked. Plan:
[proactive-loop-plan.md](plans/proactive-loop-plan.md).

- **Done:** the agenda, where it records what it promised to do later.
- **Left:** checking conditions in code, asking at sensible times without repeating itself, and
  re-offering approvals that expired.

## Sturdier self-edits

- **Done:** one ship offer at a time, held while a build runs. A diagnosis when a build fails. Interrupted builds
  and failed pushes are retried. Repairs you approve ([self-edits](self-edits.md)).
- **Left:** rebase a build when `main` has moved, so it doesn't have to be built again.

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
