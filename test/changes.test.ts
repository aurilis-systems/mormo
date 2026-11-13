import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDb } from "../src/db.js";
import { SelfEdit, shipSummary } from "../src/selfedit.js";
import { BUILD_TIMEOUT_MS, buildNotice, Changes, parseDiff, shipNotice } from "../src/changes.js";

const DIFF = `diff --git a/src/tools/news.ts b/src/tools/news.ts
--- a/src/tools/news.ts
+++ b/src/tools/news.ts
@@ -10,3 +10,3 @@ export function x() {
 keep
--- not a header <b>
+added <script>alert(1)</script>
 tail
diff --git a/src/main.ts b/src/main.ts
new file mode 100644
--- /dev/null
+++ b/src/main.ts
@@ -0,0 +1,2 @@
+one
+two
`;

// Signs like Pages.signedLink, without needing a config.
const fakePages = {
  signedLink: (p: string) => `https://mormo.pasiphae.io${p}?k=${createHmac("sha256", "k").update(p).digest("base64url").slice(0, 22)}`,
  checkSigned: (p: string, k: string | null) => k === createHmac("sha256", "k").update(p).digest("base64url").slice(0, 22),
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(dir, d));
  const db = openDb(mkdtempSync(join(tmpdir(), "ch-")));
  const se = new SelfEdit(db, dir);
  return { dir, db, se, changes: new Changes(se, db, fakePages, "America/New_York", dir) };
}

function finish(dir: string, id: string, extra: Record<string, unknown> = {}) {
  mkdirSync(join(dir, "results", id), { recursive: true });
  writeFileSync(join(dir, "results", id, "diff.patch"), DIFF);
  writeFileSync(join(dir, "results", id, "test.log"), "ℹ tests 42\nℹ pass 42\n");
  const hash = createHash("sha256").update(DIFF).digest("hex");
  writeFileSync(
    join(dir, "results", id, "result.json"),
    JSON.stringify({ id, status: "ready", commit: "abcdef1234567890", typecheck: "pass", tests: "pass", tests_passed: "42", evals: "skipped", diff_hash: hash, summary: "## Done\n\nAdded **b**. <script>x()</script>", cost_usd: 1.25, finished_at: 1_700_000_600, ...extra }),
  );
  return hash;
}

test("changes: diff parsing numbers lines and counts by hunk, not by look", () => {
  const files = parseDiff(DIFF);
  assert.deepEqual(files.map((f) => [f.path, f.change, f.added, f.removed]), [["src/tools/news.ts", "modified", 1, 1], ["src/main.ts", "added", 2, 0]]);
  const del = files[0]!.lines.find((l) => l.kind === "del")!;
  assert.equal(del.text, "-- not a header <b>", "a removed line reading '--- …' is content");
  assert.equal(del.old, 11);
  assert.equal(files[0]!.lines.find((l) => l.kind === "add")!.new, 11);
  assert.equal(files[1]!.lines.at(-1)!.new, 2);
});

test("changes: review page follows the edit from queued to shipped at one link", () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("review pages", "Give every self-edit a review page; keep the <brief> exact."));
  const link = changes.link(id);
  assert.match(link, new RegExp(`^https://mormo\\.pasiphae\\.io/changes/${id}\\?k=`));
  const k = new URL(link).searchParams.get("k")!;
  assert.match(changes.page(id, k), /queued/);

  mkdirSync(join(dir, "results", id));
  writeFileSync(join(dir, "results", id, "result.json"), JSON.stringify({ id, status: "building", started_at: 1_700_000_000 }));
  assert.match(changes.page(id, k), />building</);
  changes.watch(1_700_000_030_000); // the poll notes the start: the final result drops it


  finish(dir, id);
  const page = changes.page(id, k);
  assert.match(page, />ready</);
  assert.match(page, /<h1>#1 review pages<\/h1>/);
  assert.match(page, /keep the &#60;brief&#62; exact/, "the owner's brief, escaped");
  assert.match(page, /Touches safety-critical code: src\/main\.ts/);
  assert.ok(page.indexOf("safety-critical") < page.indexOf("<h2>Brief"), "flag sits at the top");
  assert.match(page, /href="\/changes\/1\/log\/test\?k=[^"]+">tests 42\/42</);
  assert.match(page, /href="\/changes\/1\/log\/typecheck/);
  assert.match(page, /behaviour suite not run<\/a> <span class="meta">\(nothing under src\/agent or src\/tools changed\)/);
  assert.match(page, /Cost \$1\.25 · build time 10 min/);
  assert.match(page, /<h2>Done<\/h2>/, "summary rendered as markdown");
  assert.doesNotMatch(page, /<script>/, "builder content can't inject markup");
  assert.match(page, /src\/tools\/news\.ts<\/a> <span class="plus">\+1<\/span> <span class="minus">−1<\/span>/);
  assert.match(page, /<tr class="add"><td class=n><\/td><td class=n>11<\/td><td class="c">added &#60;script&#62;/);
  assert.match(page, /<tr class="del"><td class=n>11<\/td>/);
  assert.match(page, /name="viewport"/);
  assert.match(page, /\.code\{overflow-x:auto/);
  assert.match(page, /overflow-wrap:anywhere/);
  assert.match(page, /Commit <code>abcdef123456<\/code>/);

  const split = changes.page(id, k, true);
  assert.match(split, /<table class="split">/);
  assert.match(split, /<td class=n>11<\/td><td class="c del">-- not a header &#60;b&#62;<\/td><td class=n>11<\/td><td class="c add">added/);

  writeFileSync(join(dir, "approved", `${id}.json`), JSON.stringify({ id, approved_at: Date.now() }));
  assert.match(changes.page(id, k), />shipping</);
  writeFileSync(join(dir, "shipped", `${id}.json`), JSON.stringify({ id, status: "rolled_back", detail: "health check failed\nmore", at: 1_700_001_000 }));
  assert.match(changes.page(id, k), />rolled back</);
  assert.match(changes.page(id, k), /log\/ship-verify/);
  assert.match(changes.index(), new RegExp(`href="/changes/${id}\\?k=[^"]+">#${id} review pages</a> <span class="stage s-rolled">rolled back`));
});

test("changes: notices are one line, never the builder's summary; the approval links the page", () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("review pages", "Give every self-edit a review page with the diff on it."));
  finish(dir, id);
  const r = se.result(id)!;
  const line = buildNotice(r, "review pages", se.log(id, "test"));
  assert.equal(line, "#1 review pages is ready: tests 42/42, behaviour suite not run");
  assert.ok(!line.includes("\n") && !line.includes("Added"));
  assert.equal(buildNotice({ ...r, status: "failed", tests: "fail", tests_passed: "40" }, "x", "ℹ tests 42\n"), "#1 x failed: tests 40/42, behaviour suite not run");
  assert.equal(buildNotice({ ...r, status: "no_change" }, "x", ""), "#1 x: the builder made no changes.");

  assert.equal(shipNotice({ id, status: "shipped", detail: "deployed abcdef\nlong log", at: 1 }, "review pages"), "✅ #1 review pages shipped.");
  assert.equal(shipNotice({ id, status: "rolled_back", detail: "unhealthy after deploy\nlong log", at: 1 }, "review pages"), "↩️ #1 review pages rolled back: unhealthy after deploy");

  const summary = shipSummary(r, se.diff(id), changes.link(id));
  assert.match(summary, /Diff: https:\/\/mormo\.pasiphae\.io\/changes\/1\?k=/);
  assert.match(summary, new RegExp(`Diff sha256 ${r.diff_hash!.slice(0, 12)}`), "still bound to the exact diff");
});

test("changes: a build stuck past 45 minutes is marked failed once", () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("slow one", "Something that hangs the builder forever and ever."));
  mkdirSync(join(dir, "results", id));
  const started = 1_700_000_000;
  writeFileSync(join(dir, "results", id, "result.json"), JSON.stringify({ id, status: "building", started_at: started }));
  assert.deepEqual(changes.watch(started * 1000 + BUILD_TIMEOUT_MS - 1000), []);
  assert.deepEqual(changes.watch(started * 1000 + BUILD_TIMEOUT_MS + 1000), [id]);
  assert.deepEqual(changes.watch(started * 1000 + BUILD_TIMEOUT_MS + 60_000), [], "told once");
  assert.equal(changes.stage(id), "failed (timed out)");
  assert.equal(changes.timeoutNotice(id), "⏱️ #1 slow one timed out: still building after 45 minutes, marked failed.");
  assert.match(changes.page(id, "k"), /timed out/);
  // If it does finish after all, the real result wins.
  rmSync(join(dir, "results", id, "result.json"));
  finish(dir, id);
  assert.equal(changes.stage(id), "ready");
});

test("changes: the route serves only links Mormo signed", async () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("review pages", "Give every self-edit a review page with the diff on it."));
  finish(dir, id);
  const k = new URL(changes.link(id)).searchParams.get("k")!;
  const get = async (path: string) => {
    let status = 0;
    let body = "";
    let type = "";
    const res = {
      headersSent: false,
      writeHead(s: number, h: Record<string, string>) {
        status = s;
        type = h["Content-Type"] ?? "";
        return this;
      },
      end(b?: string) {
        body = b ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    await changes.handle({} as IncomingMessage, res, new URL(path, "http://x"), { "Content-Security-Policy": "x" });
    return { status, body, type };
  };
  assert.equal((await get(`/changes/${id}`)).status, 404, "no signature");
  assert.equal((await get(`/changes/${id}?k=${"A".repeat(22)}`)).status, 404, "wrong signature");
  assert.equal((await get(`/changes/2?k=${k}`)).status, 404, "another edit's signature");
  const ok = await get(`/changes/${id}?k=${k}`);
  assert.equal(ok.status, 200);
  assert.match(ok.type, /text\/html/);
  const log = await get(`/changes/${id}/log/test?k=${k}`);
  assert.equal(log.body, "ℹ tests 42\nℹ pass 42\n");
  assert.match(log.type, /text\/plain/);
  assert.equal((await get(`/changes/${id}/diff?k=${k}`)).body, DIFF);
  assert.equal((await get(`/changes/${id}/log/claude?k=${k}`)).status, 404, "only the check logs");
  const ik = new URL(changes.indexLink()).searchParams.get("k")!;
  assert.match((await get(`/changes?k=${ik}`)).body, /#1 review pages/);
  assert.equal((await get(`/changes?k=${k}`)).status, 404);
});
