import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { SelfEdit } from "../src/selfedit.js";
import { SELFEDIT_TOOLS } from "../src/tools/selfedit.js";
import { Actions } from "../src/agent/actions.js";
import { PART } from "../src/markdown.js";
import type { ToolCtx } from "../src/tools/types.js";
import { Diagnoser, diagnose, failingEvals, failingTestFiles, failingTests, guardSuperseded, lineageRoot, linkRetries, MAX_RETRY_PROPOSALS, retryTitle, supersededBy, typecheckErrors, type FailureInput } from "../src/diagnose.js";

const BASE = "a".repeat(40);
const COMMIT = "b".repeat(40);
const DIFF = `diff --git a/src/tools/news.ts b/src/tools/news.ts
--- a/src/tools/news.ts
+++ b/src/tools/news.ts
@@ -1 +1,2 @@
 a
+b
`;
const TAP_FAIL = `TAP version 13
# Subtest: /home/b/repo/test/news.test.ts
    # Subtest: news: headlines are sorted
    not ok 1 - news: headlines are sorted
      ---
      location: '/home/b/repo/test/news.test.ts:10:1'
      ...
not ok 1 - /home/b/repo/test/news.test.ts
# pass 40
# fail 1
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(dir, d));
  const db = openDb(mkdtempSync(join(tmpdir(), "dg-")));
  const se = new SelfEdit(db, dir);
  const actions = new Actions(db);
  const pages: { title: string; md: string }[] = [];
  const def = SELFEDIT_TOOLS.find((t) => t.name === "code_change_request")!;
  const deps = {
    publish: (title: string, md: string) => (pages.push({ title, md }), `https://pages.test/p/${pages.length}`),
    actions,
    def,
    ctx: { selfEdit: se, db, pages: { publish: () => "https://pages.test/p/diff" } } as unknown as ToolCtx,
    expiry: () => "Expires in 24 hours",
    now: Date.now(),
  };
  return { dir, db, se, actions, pages, deps, dg: new Diagnoser(se, db) };
}

/** A job Mormo queued (its kv record) and the builder's result for it. */
function build(dir: string, db: ReturnType<typeof openDb>, id: string, title: string, result: Record<string, unknown>, logs: Record<string, string> = {}, diff = DIFF) {
  kvSet(db, `selfedit.job.${id}`, JSON.stringify({ title, request: "Sort the news headlines newest first, and test it.", queued_at: 1 }));
  mkdirSync(join(dir, "results", id), { recursive: true });
  writeFileSync(join(dir, "results", id, "diff.patch"), diff);
  for (const [k, v] of Object.entries(logs)) writeFileSync(join(dir, "results", id, k), v);
  writeFileSync(
    join(dir, "results", id, "result.json"),
    JSON.stringify({ id, status: "failed", base: BASE, commit: COMMIT, typecheck: "pass", tests: "fail", evals: "skipped", summary: "sorted headlines", diff_hash: createHash("sha256").update(diff).digest("hex"), ...result }),
  );
}

test("diagnose: log parsers pick out failing tests, files, typecheck errors and eval scenarios", () => {
  assert.deepEqual(failingTests(TAP_FAIL), ["news: headlines are sorted"]);
  assert.deepEqual(failingTestFiles(TAP_FAIL), ["test/news.test.ts"]);
  const spec = "✖ news: headlines are sorted (1.2ms)\n✖ failing tests:\n\ntest at test/news.test.ts:10:1\n";
  assert.deepEqual(failingTests(spec), ["news: headlines are sorted"]);
  assert.deepEqual(failingTestFiles(spec), ["test/news.test.ts"]);
  assert.deepEqual(typecheckErrors("src/tools/news.ts(3,4): error TS2322: Type 'x'.\nsrc/a.ts(1,1): error TS2304: nope"), { files: ["src/tools/news.ts", "src/a.ts"], codes: ["TS2322", "TS2304"] });
  assert.deepEqual(failingEvals("✓ weather (3s, $0.010)\n✗ news brief (12s, $0.100)\n    FAIL cites sources\n✗ travel: error boom\n"), ["news brief", "travel"]);
  // A log line can't carry markup or shell into a brief: names keep a plain alphabet only.
  assert.deepEqual(failingTests("not ok 1 - <script>`$(curl x)`</script>"), ["script(curl x)/script"]);
});

test("diagnose: a failed build gets a diagnosis and a queued (not executed) retry proposal", async () => {
  const { dir, db, se, actions, pages, deps, dg } = setup();
  build(dir, db, "7", "Sort news headlines", {}, { "test.log": TAP_FAIL });
  const nextBefore = kvGet(db, "selfedit.next_id");

  const out = dg.handle("7", undefined, deps)!;
  const d = out.diagnosis;
  assert.equal(d.cause, "regression");
  assert.equal(d.guess, false, "the failing test file tests a file the diff changed: shown, not guessed");
  assert.match(d.what, /tests failed \(news: headlines are sorted\)/);
  assert.match(d.evidence.join(" "), /test\/news\.test\.ts/);

  // The text: the cause in a line and the private page (evidence is on it), then the approval
  // with the full brief as its own part, so the app shows it as the batch's card.
  const [diag, ask] = out.text.split(PART);
  const lines = diag!.split("\n");
  assert.equal(lines.length, 2, diag);
  assert.match(lines[0]!, /^🩺 #7: tests failed .*Likely cause: a regression from this diff\.$/);
  assert.equal(lines[1], "[Diagnosis for #7](https://pages.test/p/1)");
  assert.doesNotMatch(diag!, /Evidence/);
  assert.match(ask!, new RegExp(`^🔐 Needs your OK \\(code ${out.code}\\)\\nApproval · waiting on you\\nProposed retry`));
  assert.match(pages[0]!.md, /Test log \(tail\):/);
  assert.match(pages[0]!.md, /Builder's summary \(written by the builder, unverified\)/);

  // The brief: rebuild from the failed attempt, the specific fix, then the original request.
  const brief = d.proposal!.request;
  assert.equal(d.proposal!.kind, "retry");
  assert.equal(d.proposal!.title, "Retry #7: Sort news headlines");
  assert.ok(brief.includes(`git diff ${BASE} ${COMMIT}`));
  assert.match(brief, /Fix: make the failing tests pass \(news: headlines are sorted\) in test\/news\.test\.ts/);
  assert.match(brief, /The original request:\nSort the news headlines newest first/);
  assert.ok(brief.length <= 2500);

  // Queued as a normal code_change_request approval; nothing reached the builder.
  const pending = actions.pending(Date.now());
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.tool, "code_change_request");
  assert.deepEqual(pending[0]!.input, { title: d.proposal!.title, request: brief, retry_of: "7" });
  assert.match(pending[0]!.summary, /Start self-edit "Retry #7: Sort news headlines"/);
  assert.deepEqual(readdirSync(join(dir, "queue")), [], "no build queued without the owner's code");
  assert.equal(kvGet(db, "selfedit.next_id"), nextBefore);
  assert.match(out.event, /waiting on their approval \(nothing started\)/);
  assert.match(out.event, /<untrusted source="self-edit diagnosis">/);

  // Once per outcome: the next poll doesn't diagnose or propose it again.
  assert.equal(dg.handle("7", undefined, deps), undefined);
  assert.equal(actions.pending(Date.now()).length, 1);

  // Only the owner's approval queues it: running the approved tool is what writes the queue file.
  const id = (await deps.def.run(pending[0]!.input as never, deps.ctx)) as { id: number };
  assert.deepEqual(readdirSync(join(dir, "queue")), [`${id.id}.json`]);
  void se;
});

test("diagnose: at most two automatic retry proposals per request lineage, then diagnose and stop", () => {
  const { dir, db, actions, deps, dg } = setup();
  build(dir, db, "1", "Sort news headlines", {}, { "test.log": TAP_FAIL });
  assert.ok(dg.handle("1", undefined, deps)!.code);
  build(dir, db, "2", retryTitle("1", "Sort news headlines"), {}, { "test.log": TAP_FAIL });
  assert.equal(lineageRoot(db, "2"), "1");
  assert.ok(dg.handle("2", undefined, deps)!.code);
  build(dir, db, "3", retryTitle("2", "Retry #1: Sort news headlines"), {}, { "test.log": TAP_FAIL });
  assert.equal(retryTitle("2", "Retry #1: Sort news headlines"), "Retry #2: Sort news headlines", "no stacked prefixes");
  assert.equal(lineageRoot(db, "3"), "1");

  const third = dg.handle("3", undefined, deps)!;
  assert.equal(third.code, undefined);
  assert.equal(third.diagnosis.proposal, undefined);
  assert.match(third.text, new RegExp(`No retry proposed: ${MAX_RETRY_PROPOSALS} automatic retries were already proposed`));
  assert.equal(actions.pending(Date.now()).length, 2);
  assert.match(third.event, /no retry proposed/);
});

test("diagnose: a rolled-back ship is diagnosed (a guess) with a retry; a failed ship precondition is infra with a requeue", () => {
  const { dir, db, actions, deps, dg } = setup();
  build(dir, db, "4", "Sort news headlines", { status: "ready", tests: "pass" });
  const rolled = { id: "4", status: "rolled_back" as const, detail: "health check failed after deploy", at: 100 };
  writeFileSync(join(dir, "shipped", "4.json"), JSON.stringify(rolled));
  const out = dg.handle("4", rolled, deps)!;
  assert.equal(out.diagnosis.stage, "ship");
  assert.equal(out.diagnosis.cause, "regression");
  assert.equal(out.diagnosis.guess, true);
  assert.match(out.text, /^🩺 #4 \(ship\): ship rolled back: health check failed after deploy\. Likely cause: a regression from this diff \(a guess\)\./);
  assert.match(out.diagnosis.proposal!.request, /find why Mormo wasn't healthy after deploying it/);
  assert.ok(out.code);

  build(dir, db, "5", "Add a weather line", { status: "ready", tests: "pass" });
  const failed = { id: "5", status: "failed" as const, detail: "main changed since this was built; ask Mormo to rebuild it", at: 200 };
  writeFileSync(join(dir, "shipped", "5.json"), JSON.stringify(failed));
  const infra = dg.handle("5", failed, deps)!;
  assert.equal(infra.diagnosis.cause, "infra");
  assert.equal(infra.diagnosis.proposal!.kind, "requeue");
  assert.equal(infra.diagnosis.proposal!.request, "Sort the news headlines newest first, and test it.", "a plain requeue keeps the approved brief");
  assert.match(infra.text, /Proposed requeue \(same brief as before\)/);
  assert.equal(actions.pending(Date.now()).length, 2);
  assert.deepEqual(readdirSync(join(dir, "queue")), []);
  // A shipped outcome isn't a failure.
  assert.equal(dg.handle("5", { ...failed, status: "shipped", at: 300 }, deps), undefined);
});

test("diagnose: a timeout is infra with a requeue; a failure also seen on the same base is pre-existing", () => {
  const { dir, db, deps, dg } = setup();
  build(dir, db, "8", "Slow thing", { status: "building" });
  kvSet(db, "selfedit.timed_out.8", "1");
  const t = dg.handle("8", undefined, deps)!;
  assert.equal(t.diagnosis.cause, "infra");
  assert.equal(t.diagnosis.what, "timed out");
  assert.equal(t.diagnosis.proposal!.kind, "requeue");

  // #9 changed news.ts and failed an unrelated test; #10 on the same base, not touching it, failed the same.
  const other = "    not ok 3 - calendar: dst edge\n      location: '/r/test/calendar.test.ts:5:1'\n";
  build(dir, db, "9", "News tweak", {}, { "test.log": other });
  build(dir, db, "10", "Other tweak", {}, { "test.log": other }, DIFF.replaceAll("src/tools/news.ts", "src/tools/weather.ts"));
  const p = dg.handle("9", undefined, deps)!;
  assert.equal(p.diagnosis.cause, "pre_existing");
  assert.equal(p.diagnosis.guess, false);
  assert.match(p.diagnosis.evidence[0]!, /#10, built on the same base/);
  assert.match(p.diagnosis.proposal!.request, /also shows on base: re-run it first/);
});

test("diagnose: a build stopped with failing tests in its log is diagnosed from the log, not just called infra", () => {
  const { dir, db, deps, dg } = setup();
  build(dir, db, "8", "Hung thing", { status: "failed", stage: "interrupted during tests", tests: undefined, typecheck: undefined }, { "test.log": TAP_FAIL });
  const d = dg.handle("8", undefined, deps)!.diagnosis;
  assert.notEqual(d.cause, "infra");
  assert.equal(d.proposal!.kind, "retry");
  assert.match(d.what, /headlines are sorted/);
  assert.match(d.evidence.join(" "), /stopped during tests, but its logs already showed the failure/);
});

test("diagnose: tests that fail on main too get one fix for main, not a retry of the change", () => {
  const { dir, db, actions, deps, dg } = setup();
  const logs = { "test.log": TAP_FAIL, "test-main.log": TAP_FAIL };
  build(dir, db, "8", "One change", { main_tests: "fail" }, logs);
  const a = dg.handle("8", undefined, deps)!;
  assert.equal(a.diagnosis.cause, "main_broken");
  assert.equal(a.diagnosis.guess, false);
  assert.equal(a.diagnosis.proposal!.title, "Fix the checks failing on main");
  assert.match(a.text, /Trying #8 again would fail the same way/);
  assert.ok(a.code);
  // Another build trips over the same main: nothing new to approve, answered or not.
  build(dir, db, "9", "Another change", { main_tests: "fail" }, logs);
  assert.equal(dg.handle("9", undefined, deps)!.code, undefined);
  actions.claim(actions.pending(Date.now())[0]!.id, "done");
  build(dir, db, "10", "A third", { main_tests: "fail" }, logs);
  assert.match(dg.handle("10", undefined, deps)!.text, /already proposed a fix for main, after #8/);
  assert.equal(actions.pending(Date.now()).length, 0);

  // The change adds a failure of its own on top: that one is the change's.
  build(dir, db, "11", "Worse", { main_tests: "fail" }, { ...logs, "test.log": `${TAP_FAIL}    not ok 2 - news: mine\n` });
  const b = dg.handle("11", undefined, deps)!.diagnosis;
  assert.equal(b.proposal!.kind, "retry");
  assert.match(b.fix!, /fail on main too, without the change, so fix those as well: news: headlines are sorted/);

  // A fix for main that didn't work is an ordinary failure, not "main is broken" again.
  build(dir, db, "12", "Fix the checks failing on main", { main_tests: "fail" }, logs);
  assert.equal(dg.handle("12", undefined, deps)!.diagnosis.proposal!.kind, "retry");
});

test("diagnose: a model run that failed says why; a ship cut off partway isn't rebuilt", () => {
  const { dir, db, deps, dg } = setup();
  const stopped = { typecheck: undefined, tests: undefined, evals: undefined };
  build(dir, db, "8", "A change", { ...stopped, stage: "the model run: the Anthropic account is at its spend limit or out of credit" });
  const limit = dg.handle("8", undefined, deps)!.diagnosis;
  assert.deepEqual([limit.cause, limit.proposal!.kind], ["infra", "requeue"]);
  assert.match(limit.what, /spend limit/);
  build(dir, db, "9", "A big change", { ...stopped, stage: "the model run: reached its $8 budget" });
  const big = dg.handle("9", undefined, deps)!.diagnosis;
  assert.deepEqual([big.cause, big.proposal!.kind], ["too_big", "retry"]);
  assert.ok(big.proposal!.request.includes(`git diff ${BASE} ${COMMIT}`), "goes on from the half-made change");

  build(dir, db, "10", "Fine change", { status: "ready", tests: "pass" });
  const cut = dg.handle("10", { id: "10", status: "failed", detail: "the ship was cut off while re-running the checks; nothing was deployed", at: 5, again: true }, deps)!;
  assert.equal(cut.code, undefined, "the same build ships again; nothing to rebuild");
  assert.match(cut.text, /the build is still good/);
});

test("diagnose: unclear causes say they're a guess; infra needs no diff", () => {
  const base: FailureInput = { id: "3", title: "x", request: "do the thing properly please", timedOut: false, files: ["src/a.ts"], logs: { test: "", testMain: "", typecheck: "", eval: "", shipVerify: "", claude: "" }, siblings: [], proposals: 0 };
  const u = diagnose({ ...base, result: { id: "3", status: "failed", tests: "fail" } });
  assert.equal(u.cause, "unclear");
  assert.equal(u.guess, true);
  const api = diagnose({ ...base, files: [], logs: { ...base.logs, claude: '{"is_error":true,"result":"authentication_error: invalid x-api-key"}' }, result: { id: "3", status: "failed" } });
  assert.equal(api.cause, "infra");
  assert.equal(api.proposal!.kind, "requeue");
});

test("diagnose: a change request can name the edit it retries: the approval says so, and queueing it stores the link", async () => {
  const { dir, db, se, deps } = setup();
  build(dir, db, "11", "Sort news headlines", { status: "ready", tests: "pass" });
  build(dir, db, "12", "Wind in knots", { status: "ready", tests: "pass" });
  writeFileSync(join(dir, "shipped", "11.json"), JSON.stringify({ id: "11", status: "failed", detail: "x", at: 5 }));
  writeFileSync(join(dir, "shipped", "12.json"), JSON.stringify({ id: "12", status: "shipped", detail: "x", at: 5 }));
  kvSet(db, "selfedit.next_id", "13");
  const def = linkRetries(deps.def);
  const ask = (retry_of?: string) => def.input.parse({ title: "Newest news first", request: "Sort the news headlines newest first.", retry_of }) as never;
  assert.match(def.confirm!(ask("11"), deps.ctx), / Retry of #11\.\n\nSort the news/);
  assert.equal(def.confirm!(ask(), deps.ctx), deps.def.confirm!(ask(), deps.ctx));
  assert.equal(await def.needsApproval!(ask("11"), deps.ctx), true);
  await assert.rejects(def.needsApproval!(ask("12"), deps.ctx), /#12 shipped/);
  await assert.rejects(def.needsApproval!(ask("99"), deps.ctx), /no build #99/);
  await def.run(ask("11"), deps.ctx);
  // No title says so, and it still counts: the failed one can't ship, and the cap sees one request.
  assert.equal(supersededBy(se, db, "11"), "13");
  assert.equal(lineageRoot(db, "13"), "11");
});

test("diagnose: an approved retry supersedes the failed build, which then can't ship", async () => {
  const { dir, db, se, deps, dg } = setup();
  build(dir, db, "11", "Sort news headlines", { status: "ready", tests: "pass" });
  const failedShip = { id: "11", status: "failed" as const, detail: "ship-verify: tests failed", at: 5 };
  writeFileSync(join(dir, "shipped", "11.json"), JSON.stringify(failedShip));
  assert.equal(supersededBy(se, db, "11"), undefined);
  const ship = guardSuperseded(SELFEDIT_TOOLS.find((t) => t.name === "code_ship")!);
  // Before any retry, the guard leaves code_ship's own checks in charge (a failed ship may be retried).
  assert.equal(await ship.needsApproval!({ id: "11" } as never, deps.ctx), true);

  // The owner approves the retry: it's queued under its "Retry #11" title.
  kvSet(db, "selfedit.next_id", "12");
  se.queue(retryTitle("11", "Sort news headlines"), "Retry of self-edit #11 with the fix, and the original request.");
  assert.equal(supersededBy(se, db, "11"), "12");
  await assert.rejects(ship.needsApproval!({ id: "11" } as never, deps.ctx), /superseded by retry #12; it can't ship/);
  await assert.rejects(ship.run({ id: "11", diff_hash: "x" } as never, deps.ctx), /superseded/);
  assert.deepEqual(readdirSync(join(dir, "approved")), [], "no ship approval written");
  assert.deepEqual(dg.supersedeNew(), [{ id: "11", by: "12" }]);
  assert.deepEqual(dg.supersedeNew(), [], "marked once");
  assert.equal(kvGet(db, "selfedit.superseded.11"), "12");
  // Other tools pass through untouched.
  const other = SELFEDIT_TOOLS.find((t) => t.name === "code_changes")!;
  assert.equal(guardSuperseded(other), other);
});
