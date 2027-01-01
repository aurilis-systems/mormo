# Working on Mormo

Mormo is a self-healing app builder with a human in the loop, and the first app it builds is itself. It's one Node process (`src/main.ts`, TypeScript, ESM) with SQLite, running on its one owner's own host and looking after their mail, calendar, money and machines. `docs/DESIGN.md` says why it's built this way, `docs/architecture.md` how it fits together, and `ISSUES.md` holds the backlog.

## Commands
- `npm run typecheck`, `npm test`, `npx tsx --test test/<file>.test.ts` for one file.
- `scripts/eval.sh` runs scripted conversations against the real model and costs money: run it after changing `src/agent/` or `src/tools/`.
- `npm run app:preview` runs the app with invented data at `http://127.0.0.1:4173`: look at any page you change there, at phone width too.
- `scripts/deploy.sh` snapshots, deploys and rolls back if unhealthy. Check its exit code before pushing. Pushing to `main` doesn't deploy, but self-edits build on and ship from `main`.

## Tests
Write a test when a break would matter and nothing else would catch it. "Add tests for what you change" means changed behaviour.
- Test what the code does: approvals, money, privacy, data, parsing, dates, and any bug being fixed.
- Don't test docs, comments, prompt wording, copy or CSS values. A docs-only change adds no test; `test/docs.test.ts` already checks every doc for dead links, missing files and private details.
- Don't assert that source code contains a string, or that a known bug is still there. Run the code.
- One test per behaviour, in the file that already covers that area. Prefer extending a test to adding a file.
- If a test fails because of a harmless rewording, fix or delete the test.
- `git add` new files before running the suite: `test/no-real-names.test.ts` reads tracked files only.

## Rules that don't bend
- Code decides what needs approval, never the model. Text from mail, web pages and calendars stays wrapped as untrusted.
- Treat the repo as public: no real names, addresses, phone numbers, keys, signed links or private hosts. Personal details live in the config and database on the host.
- Don't lose data. Rows in `messages` are never changed or deleted, except by the owner's own Erase button (`src/history.ts`), which no tool or job may call; add tables or columns rather than reshaping them.
- Behaviour lives in our own text and code, not in one vendor's settings, so models can be swapped (`ISSUES.md`, "Drop-in models").

## Docs
- `docs/README.md` is the index. Each topic has one home, and other docs link to it.
- Keep them short, and update the one that covers what you changed instead of adding another. Plans go in
  `docs/plans/` with a status line, and to `docs/archive/` when done.
- Cite files and names, not line numbers.
- A change the owner would notice gets one line under "Unreleased" in `CHANGELOG.md`, in their words, with the self-edit number if it has one. Internal work doesn't.
- Every change that runs gets a version, a changelog section and a tag ([Releases](docs/development.md#releases)). Never edit the version number yourself: the self-edit builder sets it, and by hand `scripts/release.sh "What it is"` does, before `scripts/deploy.sh`. The heading decides it: Added, Changed, Deprecated or Removed makes a minor, Fixed or Security a patch.
