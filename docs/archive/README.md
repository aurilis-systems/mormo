# Archive

Dated audits and plans, kept for the reasoning in them. They describe the code as it was when they
were written, and some findings have since been fixed, so check the code before relying on one.
What is still open and matters is in [ISSUES.md](../../ISSUES.md) and the [roadmap](../roadmap.md).

| Document | What it was |
|---|---|
| [AUDIT.md](AUDIT.md) | Code audit, November 2026 |
| [approvals-audit.md](approvals-audit.md) | How approvals went wrong, and fixes |
| [concurrency-audit.md](concurrency-audit.md) | Builds and ships colliding in the self-edit pipeline |
| [fix-plan.md](fix-plan.md) | The three audits above, as one ordered list of builds |
| [security-input-audit.md](security-input-audit.md) | Untrusted input: what was fixed and deferred |
| [mormo-audit.md](mormo-audit.md) | Inventory of every capability, December 2026 |
| [web-refactor-plan.md](web-refactor-plan.md) | Merging the private pages into one app; its first build shipped |
| [headless-browser-eval.md](headless-browser-eval.md) | Whether to add a headless browser: the first look, without a trial |
| [bloodlang-eval.md](bloodlang-eval.md) | Blood-language software: what was considered, and what is now in use |
| [FEATURES.md](FEATURES.md) | The old feature list, replaced by the roadmap |
| [aurilis-parity-instructions.md](aurilis-parity-instructions.md) | Bringing Aurilis up to Mormo's features |
| [aurilis-builder-access.md](aurilis-builder-access.md) | Letting the builder open pull requests on Aurilis |

## Before the December 2026 rewrite

[2026-12/](2026-12/) holds the long versions of the docs that were rewritten and shortened on 2026-12-31. They
have detail the new ones leave out. The most useful:

| Document | What it has |
|---|---|
| [SIGNAL.md](2026-12/SIGNAL.md) | How Signal works in depth, its weak points and a ranked fix list |
| [anthropic-integration.md](2026-12/anthropic-integration.md) | Every API call: what it sends, its limits, and the hardening it suggested |
| [legal-check.md](2026-12/legal-check.md) | How the legal check behaves in every case, and 14 known gaps |
| [voice.md](2026-12/voice.md) | The voice notes that went wrong, and the thresholds chosen |
| [DESIGN.md](2026-12/DESIGN.md) | The design notes, feature by feature |
| [magnet-fetch.md](2026-12/magnet-fetch.md), [research-runner.md](2026-12/research-runner.md) | The full threat models |
| [brief-design-options.md](2026-12/brief-design-options.md) | The designs considered for briefs |
| [app-pass-2026-12.md](2026-12/app-pass-2026-12.md), [app-composer.md](2026-12/app-composer.md) | How the app's chat was built |
