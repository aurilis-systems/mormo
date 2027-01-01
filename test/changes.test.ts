import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AppFrame } from "../src/app-nav.js";
import { Actions } from "../src/agent/actions.js";
import { queryActivity } from "../src/activity.js";
import { dropArchivedUpdate, guardArchived } from "../src/archive.js";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { Diagnoser, linkRetries } from "../src/diagnose.js";
import { SelfEdit, shipSummary } from "../src/selfedit.js";
import { archived, ShipQueue } from "../src/shipqueue.js";
import { SELFEDIT_TOOLS } from "../src/tools/selfedit.js";
import type { ToolCtx } from "../src/tools/types.js";
import { BUILD_TIMEOUT_MS, buildCard, Changes, parseDiff, rebuildOf, setRetryOf, shipCard, timedOut } from "../src/changes.js";
import { cardText } from "../src/cards.js";
import { buildRows } from "../src/status-page.js";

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
  assert.match(page, /<h1>Self-edit #1: review pages<\/h1>/);
  assert.match(page, /keep the &#60;brief&#62; exact/, "the owner's brief, escaped");
  assert.doesNotMatch(page, /⚠️|⛔/, "no emoji");
  assert.ok(page.indexOf("Safety-critical") < page.indexOf("Brief</h2>"), "flag sits at the top");
  assert.match(page, /<p>Status: <b><span class="st-ok">ready<\/span><\/b><\/p>/, "the stage as a word, in its status color");
  assert.match(page, /<div class="flags"><p><b>Safety-critical:<\/b> src\/main\.ts\. Read these parts of the diff before approving\.<\/p><\/div>/, "the flag in words, no emoji");
  assert.match(page, /<section id="brief"><h2>Brief<\/h2><p class="meta">As you approved it\.<\/p><blockquote class="brief">/, "plain h2 sections, the brief quoted");
  assert.match(page, /<li><a href="\/changes\/1\/log\/test\?k=[^"]+">tests 42\/42</);
  assert.match(page, /href="\/changes\/1\/log\/typecheck/);
  assert.match(page, /behaviour suite not run<\/a> <span class="meta">— log →<\/span><br><span class="meta">nothing under src\/agent or src\/tools changed<\/span>/);
  assert.match(page, /<li>cost: <span class="mono">\$1\.25<\/span><\/li><li>build time: <span class="mono">10 min<\/span><\/li>/);
  assert.match(page, /<h2>Done<\/h2>/, "summary rendered as markdown");
  assert.doesNotMatch(page, /<script>/, "builder content can't inject markup");
  assert.match(page, /<h2>Files<\/h2><p class="meta">2 files \+\d+ −\d+<\/p>/);
  assert.match(page, /<li><a href="#f\d"><code>src\/tools\/news\.ts<\/code><\/a> <span class="meta">— \+1 −1<\/span><\/li>/);
  assert.match(page, /<code>src\/main\.ts<\/code><\/a> <span class="meta">— added · \+2 −0 · <b>safety-critical<\/b><\/span>/, "safety-critical called out in words on its file");
  assert.match(page, /<h3><code>src\/tools\/news\.ts<\/code> <span class="meta">\+1 −1<\/span><\/h3>/);
  assert.match(page, /<p><b aria-current="page">unified<\/b> · <a href="\?k=[^"]+&#38;view=split">split<\/a> · <a href="\/changes\/1\/diff\?k=[^"]+">raw<\/a><\/p>/);
  assert.match(page, /<tr class="add"><td class=n><\/td><td class=n>11<\/td><td class="c">added &#60;script&#62;/);
  assert.match(page, /<tr class="del"><td class=n>11<\/td>/);
  // No colors: added and removed lines are marked + and -, as in a raw diff.
  assert.match(page, /\.code \.add>\.c:before,\.code \.c\.add:before\{content:"\+"\}\.code \.del>\.c:before,\.code \.c\.del:before\{content:"-"\}/);
  assert.match(page, /name="viewport"/);
  assert.match(page, /\.code\{overflow-x:auto/);
  assert.match(page, /overflow-wrap:anywhere/);
  assert.match(page, /<li>commit: <code>abcdef1234567890<\/code><\/li>/, "the whole commit");
  assert.ok(page.includes(`<li>diff_hash: <code>${createHash("sha256").update(DIFF).digest("hex")}</code></li>`), "the whole diff_hash");

  const split = changes.page(id, k, true);
  assert.match(split, /<table class="split">/);
  assert.match(split, /<td class=n>11<\/td><td class="c del">-- not a header &#60;b&#62;<\/td><td class=n>11<\/td><td class="c add">added/);

  writeFileSync(join(dir, "approved", `${id}.json`), JSON.stringify({ id, approved_at: Date.now() }));
  assert.match(changes.page(id, k), />shipping</);
  writeFileSync(join(dir, "shipped", `${id}.json`), JSON.stringify({ id, status: "rolled_back", detail: "health check failed\nmore", at: 1_700_001_000 }));
  assert.match(changes.page(id, k), />rolled back</);
  assert.match(changes.page(id, k), /log\/ship-verify/);
  assert.match(changes.index(), new RegExp(`<li><a href="/changes/${id}\\?k=[^"]+">#${id} review pages</a> <span class="meta">— <span class="st-ok">build ready</span> · <span class="err">rolled back</span></span>`));
});

test("changes: the index lists every edit, newest first, with build, ship outcome, cost and rebuilds", () => {
  const { dir, db, se, changes } = setup();
  const a = String(se.queue("logo <b>", "Add the Mormo logo to every page and the favicons."));
  const b = String(se.queue("voice notes", "Fix the voice-note timeout that drops long notes."));
  const c = String(se.queue("Rebuild #2 on main: voice notes", "Same brief as #2, on current main."));
  const d = String(se.queue("ops page", "Show builds on the ops page, with their log tails."));
  const e = String(se.queue("Retry #99: gone", "A retry of an edit Mormo has no record of."));
  finish(dir, a);
  writeFileSync(join(dir, "shipped", `${a}.json`), JSON.stringify({ id: a, status: "shipped", detail: "ok", at: 1_700_001_000 }));
  finish(dir, b, { status: "failed", tests: "fail", cost_usd: 3.5 });
  finish(dir, c);
  writeFileSync(join(dir, "shipped", `${c}.json`), JSON.stringify({ id: c, status: "failed", detail: "verify failed", at: 1_700_001_000 }));
  mkdirSync(join(dir, "results", d));
  writeFileSync(join(dir, "results", d, "result.json"), JSON.stringify({ id: d, status: "building", started_at: 1_700_000_000 }));
  db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ title: "ops page", request: "x", queued_at: Date.UTC(2026, 10, 20, 15) }), `selfedit.job.${d}`);

  const index = changes.index();
  const order = [e, d, c, b, a].map((id) => index.indexOf(`>#${id} `));
  assert.ok(order.every((p, i) => p > 0 && (i === 0 || p > order[i - 1]!)), "newest first, all of them");
  const entry = (id: string) => index.slice(index.indexOf(`>#${id} `), index.indexOf("</li>", index.indexOf(`>#${id} `)));
  assert.match(entry(a), /#1 logo &#60;b&#62;<\/a>/, "titles escaped");
  assert.match(entry(a), /— <span class="st-ok">build ready<\/span> · <span class="st-ok">shipped<\/span><\/span><br><span class="meta">.*\$1\.25/);
  assert.match(entry(b), /— <span class="err">build failed<\/span> · not shipped<\/span>.*\$3\.50/);
  assert.match(entry(c), /— <span class="st-ok">build ready<\/span> · <span class="err">ship failed<\/span><\/span>/);
  assert.match(entry(c), new RegExp(`rebuilds <a href="/changes/${b}\\?k=[^"]+">#${b}</a>`), "a rebuild links the edit it replaces");
  assert.match(entry(d), /— <span class="st-warn">building<\/span> · not shipped<\/span><br><span class="meta"><span class="nw">2026-11-20 15:00 UTC<\/span> <span class="nw">\(10:00 New York, local\)<\/span><\/span>/, "queued date, in the owner's zone");
  assert.doesNotMatch(index, /class="pill/, "status as words with a little color, no pills");
  assert.match(entry(e), /rebuilds #99<\/span>/, "an unknown edit is named, not linked");
  assert.doesNotMatch(entry(e), /href="\/changes\/99/);
  assert.match(index, /name="viewport"/);
  assert.match(index, /overflow-wrap:anywhere/);
  assert.doesNotMatch(index, /<table/, "stacked entries, nothing wide to scroll sideways on a phone");
});

test("changes: rebuild titles name the edit they replace", () => {
  assert.equal(rebuildOf("Rebuild #31 on current main (bot, ops, portal)"), "31");
  assert.equal(rebuildOf("Retry #14: activity log, fix failing eval"), "14");
  assert.equal(rebuildOf("Rebase audit #35 on main"), "35");
  assert.equal(rebuildOf("rebuild #4: voice-note timeout"), "4");
  assert.equal(rebuildOf("Fix #12's tests"), undefined, "only a rebuild-style title");
  assert.equal(rebuildOf("Revert self-edit #3"), undefined);
  assert.equal(rebuildOf("Rebase: x #5"), undefined);
});

test("changes: each review page links back to the index, to the older and newer edits, and to its rebuilds", () => {
  const { dir, se, changes } = setup();
  const ids = ["first one", "second one", "Rebuild #1: first again"].map((t) => String(se.queue(t, "A brief long enough to queue for the builder.")));
  for (const id of ids) finish(dir, id);
  const page = (id: string) => changes.page(id, new URL(changes.link(id)).searchParams.get("k")!);
  const nav = (id: string) => /<p class="edits-nav">(.*?)<\/p>/.exec(page(id))![1]!;
  const indexPath = changes.indexLink().replace("https://mormo.pasiphae.io", "");

  assert.ok(nav("2").startsWith(`<a href="${indexPath}">← self-edits</a>`), "the index link comes first");
  assert.match(nav("2"), new RegExp(`<a href="${changes.link("1").replace("https://mormo.pasiphae.io", "").replace("?", "\\?")}">‹ #1</a> · <a href="/changes/3\\?k=[^"]+">#3 ›</a>`));
  assert.match(nav("1"), /<span class="pn"><a href="\/changes\/2\?k=[^"]+">#2 ›<\/a><\/span>/, "the oldest has no older link");
  assert.doesNotMatch(nav("1"), /‹/);
  assert.match(nav("3"), /<span class="pn"><a href="\/changes\/2\?k=[^"]+">‹ #2<\/a><\/span>/, "the newest has no newer link");
  assert.match(page("3"), /<p class="meta">rebuilds <a href="\/changes\/1\?k=[^"]+">#1<\/a><\/p>/);
  assert.match(page("1"), /<p class="meta">rebuilt or retried as <a href="\/changes\/3\?k=[^"]+">#3<\/a><\/p>/, "and back from the edit it replaced");
  // Every link on the nav is one Mormo signed for that path.
  for (const m of nav("2").matchAll(/href="([^"]+)"/g)) {
    const u = new URL(m[1]!, "http://x");
    assert.ok(fakePages.checkSigned(u.pathname, u.searchParams.get("k")), m[1]);
  }
});

test("changes: cards are compact, never the builder's summary, files or test counts; the approval links the page", () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("review pages", "Give every self-edit a review page with the diff on it."));
  finish(dir, id);
  const r = se.result(id)!;
  const link = changes.link(id);
  const c = buildCard(r, "review pages", link, 1);
  assert.deepEqual([c.title, c.kind, c.status, c.summary], ["Self-edit #1 ready: review pages", "Self-edit #1", "ready", "Typecheck and tests passed; behaviour suite not run."]);
  assert.deepEqual(c.link, { href: link, label: "Full review" }, "a label, never the bare signed URL");
  assert.ok(c.fields!.some((f) => f.label === "diff_hash" && f.value === r.diff_hash), "the diff_hash a ship is pinned to stays visible");
  const text = cardText(c, "UTC");
  assert.ok(!text.includes("Added") && !text.includes("42") && !/\.ts\b/.test(text), text);
  const failed = buildCard({ ...r, status: "failed", stage: "tests", tests: "fail", tests_passed: "40" }, "x", link, 1);
  assert.deepEqual([failed.title, failed.status, failed.summary], ["Self-edit #1 failed: x", "failed at tests", "Failed: tests. The logs are on the review page."]);
  assert.equal(buildCard({ ...r, status: "no_change" }, "x", link, 1).summary, "Nothing to ship: the builder made no changes.");

  const shipped = shipCard({ id, status: "shipped", detail: "deployed abcdef\nlong log", at: 1 }, "review pages", link, r);
  assert.deepEqual([shipped.title, shipped.status, shipped.summary], ["Self-edit #1 shipped: review pages", "shipped", "Deployed; Mormo is running it."]);
  const unpushed = shipCard({ id, status: "shipped", detail: "deployed and running, but not on GitHub: no route", at: 1, push: "failed" }, "review pages", link);
  assert.deepEqual([unpushed.status, unpushed.summary], ["push failed", "Mormo is running it. Deployed and running, but not on GitHub: no route"]);
  const back = shipCard({ id, status: "rolled_back", detail: "unhealthy after deploy\nlong log", at: 1 }, "review pages", link);
  assert.deepEqual([back.status, back.summary], ["rolled back", "Unhealthy after deploy, so the previous version is back: unhealthy after deploy"]);

  const summary = shipSummary(r, se.diff(id), changes.link(id));
  assert.match(summary, /Diff: https:\/\/mormo\.pasiphae\.io\/changes\/1\?k=/);
  assert.match(summary, new RegExp(`Diff sha256 ${r.diff_hash!.slice(0, 12)}`), "still bound to the exact diff");
});

test("changes: a build stuck past 60 minutes is marked failed once, on every page", () => {
  const { dir, db, se, changes } = setup();
  const id = String(se.queue("slow one", "Something that hangs the builder forever and ever."));
  mkdirSync(join(dir, "results", id));
  const started = 1_700_000_000;
  writeFileSync(join(dir, "results", id, "result.json"), JSON.stringify({ id, status: "building", started_at: started }));
  assert.equal(BUILD_TIMEOUT_MS, 60 * 60_000);
  assert.deepEqual(changes.watch(started * 1000 + 59 * 60_000), [], "still building at 59 minutes");
  assert.equal(timedOut(db, id), false);
  assert.equal(buildRows(db, se, dir, started * 1000 + 59 * 60_000)[0]!.state, "building");
  assert.deepEqual(changes.watch(started * 1000 + BUILD_TIMEOUT_MS + 1000), [id]);
  assert.deepEqual(changes.watch(started * 1000 + BUILD_TIMEOUT_MS + 60_000), [], "told once");
  assert.equal(timedOut(db, id), true);
  assert.equal(changes.stage(id), "failed (timed out)");
  const t = changes.timeoutCard(id, 1);
  assert.deepEqual([t.title, t.status, t.summary], ["Self-edit #1 timed out: slow one", "failed", "Still building after 60 minutes, so it's marked failed."]);
  assert.match(changes.page(id, "k"), /timed out/);
  // The public status page stops counting it as running, and its time stops at the timeout.
  const row = buildRows(db, se, dir, started * 1000 + 3 * 3600_000)[0]!;
  assert.equal(row.state, "failed");
  assert.ok(row.elapsed_ms !== null && row.elapsed_ms < 2 * 3600_000);
  // A build that says which step it's on is judged by that step's own limit, however long it has run.
  const slow = String(se.queue("slow but fine", "Something that takes a good while but gets there."));
  mkdirSync(join(dir, "results", slow));
  const step = started + 80 * 60;
  writeFileSync(join(dir, "results", slow, "result.json"), JSON.stringify({ id: slow, status: "building", started_at: started, stage: "tests", stage_at: step, stage_limit_s: 900 }));
  assert.deepEqual(changes.watch((step + 15 * 60) * 1000), [], "95 minutes in, and within its step's limit");
  assert.deepEqual(changes.watch((step + 21 * 60) * 1000), [slow]);
  assert.match(changes.timeoutCard(slow, 1).summary, /Stuck on "tests", past that step's 15-minute limit/);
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
  const index = await get(`/changes?k=${ik}`);
  assert.equal(index.status, 200);
  assert.match(index.type, /text\/html/);
  assert.match(index.body, /#1 review pages/);
  assert.match((await get(`/changes/?k=${ik}`)).body, /#1 review pages/, "trailing slash too");
  assert.equal((await get(`/changes?k=${k}`)).status, 404, "an edit's signature doesn't open the index");
  assert.equal((await get("/changes")).status, 404, "no signature");
  assert.equal((await get(`/changes?k=${"A".repeat(22)}`)).status, 404, "wrong signature");
  assert.equal((await get(`/changes/${id}?k=${ik}`)).status, 404, "the index's signature doesn't open an edit");
  // The index's own links are signed for their pages, so they open.
  for (const m of index.body.matchAll(/href="(\/changes\/[^"]+)"/g)) assert.equal((await get(m[1]!.replaceAll("&#38;", "&"))).status, 200, m[1]);
});

test("changes: in the app, the owner's session opens the full review page, with the app's nav, every section and no key", async () => {
  const { dir, se, changes } = setup();
  let owner = true;
  changes.useApp(new AppFrame({ session: () => owner }));
  const old = String(se.queue("first try", "The first attempt."));
  const id = String(se.queue("Retry #1: review pages", "Give every self-edit a review page; keep the <brief> exact."));
  finish(dir, old, { status: "failed", tests: "fail" });
  finish(dir, id, { started_at: 1_700_000_000 });
  writeFileSync(join(dir, "approved", `${id}.json`), JSON.stringify({ id, approved_at: 1_700_000_700 }));
  writeFileSync(join(dir, "shipped", `${id}.json`), JSON.stringify({ id, status: "shipped", detail: "deployed and healthy", at: 1_700_000_940 }));
  const get = async (path: string) => {
    let status = 0;
    let body = "";
    const res = { writeHead(s: number) { status = s; return this; }, end(b?: string) { body = b ?? ""; return this; } } as unknown as ServerResponse;
    await changes.handle({} as IncomingMessage, res, new URL(path, "http://x"), {});
    return { status, body };
  };
  const { status, body: page } = await get(`/changes/${id}`);
  assert.equal(status, 200);
  assert.match(page, /<nav aria-label="tabs">.*<a href="\/changes" aria-current="page">/, "in the app's nav, under ops");
  assert.match(page, /<p class="edits-nav"><a href="\/changes">← self-edits<\/a>/, "back to the index, in the app");
  assert.match(page, /<h1>Self-edit #2: Retry #1: review pages<\/h1>/, "the whole title");
  assert.doesNotMatch(page, /[?&](amp;|#38;)?k=/, "no key anywhere on the page");
  // The timeline: UTC and local for each step, the zones named once and the date only where it changes.
  assert.match(page, /<th class="r">UTC<\/th><th class="r">New York, local<\/th>/);
  for (const [step, utc, local] of [["building", "2023-11-14 22:13", "17:13"], ["ready", "22:23", "17:23"], ["shipping", "22:25", "17:25"], ["shipped", "22:29", "17:29"]]) assert.ok(page.includes(`<tr><td>${step}</td><td class="r">${utc}</td><td class="r">${local}</td></tr>`), step);
  assert.match(page, /<tr><td>queued<\/td><td class="r">\d{4}-\d\d-\d\d \d\d:\d\d<\/td>/);
  for (const key of ["brief", "summary", "checks", "outcome", "files", "diff"]) assert.match(page, new RegExp(`<section id="${key}"><h2>`), key);
  assert.match(page, /keep the &#60;brief&#62; exact/, "the brief as approved, escaped");
  assert.match(page, /<h2>Builder&#\d+;s summary and analysis<\/h2>[\s\S]*<h2>Done<\/h2>/);
  for (const log of ["typecheck", "test", "eval", "ship-verify"]) assert.match(page, new RegExp(`<a href="/changes/${id}/log/${log}">`), `${log} log`);
  assert.match(page, /tests 42\/42/, "tests with counts");
  assert.match(page, /<li>ship: shipped: deployed and healthy<\/li>/);
  assert.match(page, /<li>commit: <code>abcdef1234567890<\/code><\/li><li>diff_hash: <code>[0-9a-f]{64}<\/code><\/li>/);
  assert.match(page, /<li>ship time: <span class="mono">4 min<\/span><\/li>/);
  assert.match(page, /<p class="meta">Retry of <a href="\/changes\/1">#1<\/a><\/p>/, "its retry link, as a plain path");
  assert.match((await get(`/changes/${old}`)).body, /<p>The build failed: the tests didn&#39;t pass\.<\/p>\n<p>Replaced by <a href="\/changes\/2">#2<\/a>, <span class="st-ok">shipped<\/span><\/p>/);
  assert.match(page, /<a href="#f1"><code>src\/main\.ts<\/code><\/a>/, "every file");
  assert.match(page, /<b aria-current="page">unified<\/b> · <a href="\?view=split">split<\/a> · <a href="\/changes\/2\/diff">raw<\/a>/);
  assert.match((await get(`/changes/${id}?view=split`)).body, /<a href="\/changes\/2">unified<\/a> · <b aria-current="page">split<\/b>/, "back to unified without keeping view=split");
  assert.equal((await get(`/changes/${id}/log/test`)).body, "ℹ tests 42\nℹ pass 42\n");
  const index = await get("/changes");
  assert.match(index.body, new RegExp(`<a href="/changes/${id}">#${id} Retry #1: review pages</a>`));
  // Without the session (signed out, a portal user, off the private host), only a signed key opens it.
  owner = false;
  for (const p of [`/changes/${id}`, "/changes", `/changes/${id}/diff`]) assert.equal((await get(p)).status, 404, p);
});

/** The owner's app on top of setup(): pages by session, the Diagnose button, and the real diagnosis behind it. */
function withButton() {
  const s = setup();
  const who = { owner: true };
  const runs: string[] = [];
  const sent: string[] = [];
  const actions = new Actions(s.db);
  const dg = new Diagnoser(s.se, s.db);
  let go!: () => void;
  const held = new Promise<void>((r) => (go = r));
  const told: string[] = [];
  s.changes.useApp(new AppFrame({ session: () => who.owner }));
  s.changes.useArchiver(actions, (t) => void told.push(t));
  s.changes.useDiagnoser(async (id) => {
    runs.push(id);
    await held;
    const def = linkRetries(SELFEDIT_TOOLS.find((t) => t.name === "code_change_request")!);
    const ctx = { selfEdit: s.se, db: s.db } as unknown as ToolCtx;
    sent.push(dg.handle(id, s.se.shipped(id), { publish: () => "https://pages.test/p/1", actions, def, ctx, expiry: () => "", now: Date.now(), again: true })!.text);
  });
  const call = async (method: string, path: string, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) => {
    const out = { status: 0, body: "", headers: {} as Record<string, string> };
    const res = { writeHead(n: number, h: Record<string, string>) { out.status = n; out.headers = h; return this; }, end(b?: string) { out.body = b ?? ""; return this; } } as unknown as ServerResponse;
    await s.changes.handle({ method, headers, resume() {} } as unknown as IncomingMessage, res, new URL(path, "http://x"), { "Content-Security-Policy": "default-src 'none'; form-action 'none'" });
    return out;
  };
  const page = async (id: string) => (await call("GET", `/changes/${id}`)).body;
  return { ...s, who, runs, sent, told, actions, call, page, go };
}

const BUTTON = /<button type="submit" class="btn">Diagnose<\/button>/;
/** The labels of a page's buttons, in order. */
const buttons = (page: string) => [...page.matchAll(/<button type="submit" class="btn">(\w+)<\/button>/g)].map((m) => m[1]);
const MAIN_MOVED = "main changed since this was built; ask Mormo to rebuild it";

test("changes: a failed ship says why, and links the edit of the same title that replaced it", async () => {
  const s = withButton();
  kvSet(s.db, "selfedit.next_id", "211");
  s.se.queue("Faster search", "Make the search faster, with a test for it.");
  finish(s.dir, "211");
  writeFileSync(join(s.dir, "shipped", "211.json"), JSON.stringify({ id: "211", status: "failed", detail: MAIN_MOVED, at: Math.floor(Date.now() / 1000) - 60 }));
  s.se.queue("Faster search", "Make the search faster, with a test for it.");
  finish(s.dir, "212");
  writeFileSync(join(s.dir, "shipped", "212.json"), JSON.stringify({ id: "212", status: "shipped", detail: "deployed", at: Math.floor(Date.now() / 1000) }));

  const page = await s.page("211");
  assert.match(page, new RegExp(`<p>Status: <b><span class="err">ship failed</span></b></p>\n<p>The ship failed: ${MAIN_MOVED}\\.</p>\n<p>Replaced by <a href="/changes/212">#212</a>, <span class="st-ok">shipped</span></p>`));
  assert.deepEqual(buttons(page), ["Archive"], "already dealt with, so nothing to diagnose");
  assert.doesNotMatch(page, /before approving/, "nor to read before approving");
  assert.match(await s.page("212"), /<p class="meta">Retry of <a href="\/changes\/211">#211<\/a><\/p>/);
  const index = (await s.call("GET", "/changes")).body;
  assert.match(index, /<span class="err">ship failed<\/span> · replaced by <a href="\/changes\/212">#212<\/a>/);
  assert.equal(index.match(/replaced by/g)!.length, 1);

  // The same title again after one that shipped, or while the earlier one hadn't failed yet, isn't a retry.
  s.se.queue("Faster search", "Make the search faster still, with a test for it.");
  assert.doesNotMatch(await s.page("213"), /Retry of/);
  finish(s.dir, "213", { status: "failed", finished_at: Math.floor(Date.now() / 1000) + 600 });
  s.se.queue("Faster search", "Asked for twice, before the other one was done.");
  assert.doesNotMatch(await s.page("214"), /Retry of/);
});

test("changes: a chain of retries leads to the newest, by the stored link whatever the titles say", async () => {
  const s = withButton();
  for (const t of ["News in order", "Headlines, sorted", "News, last try", "Something else"]) s.se.queue(t, "Sort the news headlines newest first.");
  setRetryOf(s.db, "2", "1");
  setRetryOf(s.db, "3", "2");
  finish(s.dir, "1", { status: "failed", tests: "fail" });
  finish(s.dir, "2", { status: "failed", typecheck: "fail" });
  for (const id of ["1", "2"]) assert.match(await s.page(id), /<p>Replaced by <a href="\/changes\/3">#3<\/a>, <span class="st-warn">queued<\/span><\/p>/, id);
  assert.match(await s.page("2"), /Retry of <a href="\/changes\/1">#1<\/a>/);
  assert.match(await s.page("3"), /Retry of <a href="\/changes\/2">#2<\/a>/);
  assert.doesNotMatch(await s.page("4"), /Retry of|Replaced by/);
});

test("changes: the reason is what was stored, or that nothing was, escaped", async () => {
  const s = withButton();
  const reason = async (result: Record<string, unknown>, ship?: Record<string, unknown>) => {
    const id = String(s.se.queue(`Edit ${s.se.nextId()}`, "Something the builder couldn't do."));
    finish(s.dir, id, { status: "failed", ...result });
    if (ship) writeFileSync(join(s.dir, "shipped", `${id}.json`), JSON.stringify({ id, at: 1_700_001_000, ...ship }));
    return /<p>Status: .*<\/p>\n<p>(.*)<\/p>/.exec(await s.page(id))![1];
  };
  assert.equal(await reason({ typecheck: "fail", tests: "fail" }), "The build failed: the typecheck and the tests didn&#39;t pass.");
  assert.equal(await reason({ evals: "fail" }), "The build failed: the behaviour suite (evals) didn&#39;t pass.");
  assert.equal(await reason({ tests: "fail", hung: "tests" }), "The build failed: the tests didn&#39;t pass; the tests hit their time limit.");
  assert.equal(await reason({ stage: "npm ci <b>" }), "The build failed at this step: npm ci &#60;b&#62;.");
  assert.equal(await reason({}), "The build failed, and no reason was stored.");
  assert.equal(await reason({ status: "ready" }, { status: "failed", detail: "" }), "The ship failed, and no reason was stored.");
  assert.equal(await reason({ status: "ready" }, { status: "rolled_back", detail: "not healthy <script>\nmore" }), "The ship was rolled back: not healthy &#60;script&#62;.");
});

test("changes: Diagnose runs once however often it's tapped, and its answer takes the button's place", async () => {
  const s = withButton();
  const id = String(s.se.queue("Sort news headlines", "Sort the news headlines newest first, and test it."));
  finish(s.dir, id, { status: "failed", tests: "fail" });
  writeFileSync(join(s.dir, "results", id, "test.log"), "not ok 1 - news: <b>sorted</b>\n");
  // Diagnosed back when only the message was sent, and nothing kept for the page.
  kvSet(s.db, `selfedit.diagnosed.build.${id}`, "1");
  const first = await s.call("GET", `/changes/${id}`);
  assert.match(first.body, BUTTON);
  assert.match(first.headers["Content-Security-Policy"]!, /form-action 'self'/, "or the browser won't send the form");

  for (let i = 0; i < 2; i++) {
    const r = await s.call("POST", `/changes/${id}/diagnose`);
    assert.deepEqual([r.status, r.headers.Location], [303, `/changes/${id}`]);
  }
  const during = await s.page(id);
  assert.match(during, /<p>Diagnosing\./);
  assert.doesNotMatch(during, BUTTON);
  s.go();
  await new Promise((r) => setImmediate(r));
  const after = await s.page(id);
  assert.match(after, /<li>diagnosis: tests failed \(news: bsorted\/b\)\. Likely cause: [^<]+<\/li>/);
  assert.match(after, /<li>retry: a retry was proposed in chat; it starts only if you approve it<\/li><li>diagnosed: <span class="nw">\d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  assert.doesNotMatch(after, /Diagnosing/);
  assert.deepEqual(buttons(after), ["Archive"]);
  await s.call("POST", `/changes/${id}/diagnose`);
  assert.deepEqual(s.runs, [id]);
  assert.equal(s.sent.length, 1);
  // All it made is one ordinary approval: nothing queued, approved or shipped.
  assert.deepEqual(s.actions.pending(Date.now()).map((a) => a.tool), ["code_change_request"]);
  assert.deepEqual(readdirSync(join(s.dir, "queue")), [`${id}.json`], "only the edit itself");
  assert.deepEqual(readdirSync(join(s.dir, "approved")), []);
});

test("changes: Diagnose is the owner's session's only, from the app's own page, and only for a failure", async () => {
  const s = withButton();
  const bad = String(s.se.queue("Sort news headlines", "Sort the news headlines newest first, and test it."));
  const good = String(s.se.queue("Wind in knots", "Show the wind in knots, and test it."));
  finish(s.dir, bad, { status: "failed", tests: "fail" });
  finish(s.dir, good);
  const post = async (id: string, headers?: Record<string, string>, q = "") => (await s.call("POST", `/changes/${id}/diagnose${q}`, headers)).status;
  assert.equal(await post(bad, { "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await post(bad, { origin: "https://evil.example", host: "mormo.example" }), 403);
  await post(good);
  assert.equal((await s.call("GET", `/changes/${bad}/diagnose`)).status, 404, "a link can't start it");
  // A signed link opens the page, without the button, and can't start it either.
  s.who.owner = false;
  const q = new URL(s.changes.link(bad)).search;
  const signed = await s.call("GET", `/changes/${bad}${q}`);
  assert.match(signed.body, /The build failed: the tests/);
  assert.doesNotMatch(signed.body, BUTTON);
  assert.match(signed.headers["Content-Security-Policy"]!, /form-action 'none'/);
  assert.equal(await post(bad, undefined, q), 404);
  assert.deepEqual(s.runs, []);
});

test("changes: an edit that didn't fail has nothing new between its status and its times", async () => {
  const s = withButton();
  const id = String(s.se.queue("Wind in knots", "Show the wind in knots, and test it."));
  const plain = /<p>Status: <b><span class="[a-z-]+">[a-z]+<\/span><\/b><\/p>\n(<div class="(acts|flags)[^\n]+\n)*<div class="times">/;
  assert.match(await s.page(id), plain);
  finish(s.dir, id);
  assert.match(await s.page(id), plain);
  writeFileSync(join(s.dir, "shipped", `${id}.json`), JSON.stringify({ id, status: "shipped", detail: "deployed", at: 1_700_001_000 }));
  assert.match(await s.page(id), plain);
  assert.doesNotMatch((await s.call("GET", "/changes")).body, /replaced by/);
});

test("archive: only a build that failed, or is ready and unshipped, and only while nothing runs for it", async () => {
  const s = withButton();
  let n = 0;
  const now = Math.floor(Date.now() / 1000);
  const add = (result?: Record<string, unknown>, ship?: string) => {
    const id = String(s.se.queue(`Change ${++n}`, "Something to build, with a test for it."));
    if (result) finish(s.dir, id, result);
    if (ship) writeFileSync(join(s.dir, "shipped", `${id}.json`), JSON.stringify({ id, status: ship, detail: "x", at: now - 60 }));
    return id;
  };
  const tap = async (id: string) => {
    const shown = buttons(await s.page(id)).includes("Archive");
    assert.equal((await s.call("POST", `/changes/${id}/archive`)).status, 303);
    assert.equal(archived(s.db, id), shown, "the button shows exactly when a tap would work");
    return shown;
  };
  for (const [what, id] of [["failed", add({ status: "failed" })], ["refused", add({ status: "refused" })], ["ready", add({})], ["ship failed", add({}, "failed")], ["rolled back", add({}, "rolled_back")]] as const) assert.equal(await tap(id), true, what);
  for (const [what, id] of [["queued", add()], ["building", add({ status: "building" })], ["no change", add({ status: "no_change" })], ["shipped", add({}, "shipped")]] as const) assert.equal(await tap(id), false, what);

  const dead = add({ status: "building" });
  kvSet(s.db, `selfedit.timed_out.${dead}`, "1");
  assert.equal(await tap(dead), true, "timed out");

  // Approved: waiting for the shipper, then taken by it (which empties the folder), then failed.
  const going = add({});
  s.se.approve(going, s.se.result(going)!.diff_hash!);
  assert.equal(await tap(going), false, "approved");
  rmSync(join(s.dir, "approved", `${going}.json`));
  assert.equal(await tap(going), false, "taken by the shipper, no outcome yet");
  writeFileSync(join(s.dir, "shipped", `${going}.json`), JSON.stringify({ id: going, status: "failed", detail: "x", at: now + 5 }));
  assert.equal(await tap(going), true, "the ship failed");
});

test("archive: it closes the build's approvals, and the build can't ship, be offered or be retried until it's unarchived", async () => {
  const s = withButton();
  const [id, other] = ["Sort news headlines", "Wind in knots"].map((t) => String(s.se.queue(t, `${t}, and test it.`))) as [string, string];
  const hash = finish(s.dir, id);
  finish(s.dir, other);
  const ctx = { selfEdit: s.se, db: s.db, pages: { publish: () => "https://pages.test/p/1" } } as unknown as ToolCtx;
  const tool = (name: string) => linkRetries(guardArchived(SELFEDIT_TOOLS.find((t) => t.name === name)!));
  const queue = new ShipQueue(s.se, s.db, s.dir, () => undefined);
  const now = Date.now();
  s.actions.create("code_ship", { id, diff_hash: hash }, `Ship self-edit #${id}.`, now);
  s.actions.create("code_change_request", { title: "Again", request: "x", retry_of: id }, "Retry", now);
  s.actions.create("code_ship", { id: other, diff_hash: hash }, `Ship self-edit #${other}.`, now);
  queue.hold(id, now);
  kvSet(s.db, "autoship.waiting", JSON.stringify({ id, hash }));

  const before = await s.page(id);
  assert.match(before, /Read these parts of the diff before approving/);
  assert.equal((await s.call("POST", `/changes/${id}/archive`)).headers.Location, `/changes/${id}`);
  const page = await s.page(id);
  assert.match(page, /<p>Status: <b>archived<\/b> <span class="meta">\(was: ready\)<\/span><\/p>/);
  assert.deepEqual(buttons(page), ["Unarchive"]);
  assert.match(page, /<div class="flags meta"><p><b>Safety-critical:<\/b> src\/main\.ts<\/p><\/div>/, "a fact now, not a thing to do");
  assert.ok(page.includes("added &#60;script&#62;"), "the diff is still there");
  assert.equal((await s.call("GET", `/changes/${id}/log/test`)).body, "ℹ tests 42\nℹ pass 42\n");

  assert.deepEqual(s.actions.pending(now).map((a) => (a.input as { id?: string }).id), [other], "only its own approvals are closed");
  assert.equal(queue.isHeld(id), false);
  queue.hold(id, now);
  assert.equal(queue.next(now), undefined, "nor offered later");
  assert.equal(kvGet(s.db, "autoship.waiting"), "null", "nor shipped by itself");
  kvSet(s.db, "autoship.waiting", JSON.stringify({ id, hash }));
  dropArchivedUpdate(s.db);
  assert.equal(kvGet(s.db, "autoship.waiting"), "null", "even when its review ended after it was archived");
  await assert.rejects(tool("code_ship").needsApproval!({ id } as never, ctx), /#1 is archived, so it can't ship/);
  await assert.rejects(async () => tool("code_ship").run({ id, diff_hash: hash } as never, ctx), /is archived/);
  assert.deepEqual(readdirSync(join(s.dir, "approved")), []);
  await assert.rejects(tool("code_change_request").needsApproval!({ title: "Again", request: "x", retry_of: id } as never, ctx), /#1 is archived/);
  assert.deepEqual((await tool("code_changes").run({} as never, ctx) as { id: string; status: string }[]).map((j) => [j.id, j.status]), [[other, "ready"], [id, "archived"]]);
  assert.equal((await tool("code_changes").run({ id } as never, ctx) as { status: string }).status, "archived");

  assert.equal((await s.call("POST", `/changes/${id}/unarchive`)).status, 303);
  assert.deepEqual(buttons(await s.page(id)), ["Archive"]);
  assert.equal(await tool("code_ship").needsApproval!({ id } as never, ctx), true, "it can ship again, if asked");
  await s.call("POST", `/changes/${id}/unarchive`);
  const log = queryActivity(s.db, {}).reverse().map((a) => [a.type, a.summary, a.outcome]);
  assert.deepEqual(log.filter(([t]) => /archive/.test(t!)), [["code_archive", "Self-edit #1 archived: Sort news headlines", "auto"], ["code_unarchive", "Self-edit #1 unarchived: Sort news headlines", "auto"]], "each once");
  assert.ok(log.some(([t, , o]) => t === "code_ship" && o === "denied"));
  assert.equal(s.told.length, 2);
});

test("archive: no diagnosis, and so no retry offer, for an archived failure", async () => {
  const s = withButton();
  const id = String(s.se.queue("Sort news headlines", "Sort the news headlines newest first, and test it."));
  finish(s.dir, id, { status: "failed", tests: "fail" });
  assert.deepEqual(buttons(await s.page(id)), ["Diagnose", "Archive"]);
  await s.call("POST", `/changes/${id}/archive`);
  await s.call("POST", `/changes/${id}/diagnose`);
  assert.deepEqual(s.runs, []);
  // The watcher's own diagnosis, when the failure is only noticed after.
  const out = new Diagnoser(s.se, s.db).handle(id, undefined, { publish: () => "x", actions: s.actions, def: undefined, ctx: {} as ToolCtx, expiry: () => "", now: 1 });
  assert.equal(out, undefined);
});

test("archive: archived builds leave the list for one of their own, and the older and newer links still reach them", async () => {
  const s = withButton();
  for (const t of ["One thing", "Another thing", "A third thing"]) finish(s.dir, String(s.se.queue(t, `${t}, and test it.`)), { status: "failed" });
  await s.call("POST", "/changes/2/archive");
  const listed = (page: string) => [...page.matchAll(/>#(\d+) /g)].map((m) => m[1]);
  const index = (await s.call("GET", "/changes")).body;
  assert.deepEqual(listed(index), ["3", "1"]);
  assert.match(index, /<p class="meta">2 in all/);
  assert.match(index, /<b aria-current="page">current<\/b> · <a href="\/changes\?show=archived">archived \(1\)<\/a>/);
  const away = (await s.call("GET", "/changes?show=archived")).body;
  assert.deepEqual(listed(away), ["2"]);
  assert.match(away, /<a href="\/changes">current<\/a> · <b aria-current="page">archived \(1\)<\/b>/);
  assert.match(await s.page("3"), /<a href="\/changes\/2">‹ #2<\/a>/);
  assert.match(await s.page("2"), /<a href="\/changes\/1">‹ #1<\/a> · <a href="\/changes\/3">#3 ›<\/a>/);
  assert.deepEqual(buildRows(s.db, s.se, s.dir, Date.now()).map((b) => b.id), [3, 1], "off the status page too");
  // By signed link, the filter's own links stay signed.
  s.who.owner = false;
  const signed = (await s.call("GET", new URL(s.changes.indexLink()).pathname + new URL(s.changes.indexLink()).search)).body;
  const href = /<a href="([^"]+)">archived \(1\)/.exec(signed)![1]!.replaceAll("&#38;", "&");
  assert.deepEqual(listed((await s.call("GET", href)).body), ["2"]);
});

test("archive: the owner's session's only, and from the app's own page", async () => {
  const s = withButton();
  const id = String(s.se.queue("Sort news headlines", "Sort the news headlines newest first, and test it."));
  finish(s.dir, id);
  const post = async (action: string, headers?: Record<string, string>, q = "") => (await s.call("POST", `/changes/${id}/${action}${q}`, headers)).status;
  assert.equal(await post("archive", { "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await post("archive", { origin: "https://evil.example", host: "mormo.example" }), 403);
  assert.equal((await s.call("GET", `/changes/${id}/archive`)).status, 404, "a link can't do it");
  assert.equal(archived(s.db, id), false);
  await post("archive");
  assert.equal(await post("unarchive", { "sec-fetch-site": "cross-site" }), 403);
  // A signed link opens the page, without the buttons, and can't do it either.
  s.who.owner = false;
  const q = new URL(s.changes.link(id)).search;
  assert.deepEqual(buttons((await s.call("GET", `/changes/${id}${q}`)).body), []);
  assert.equal(await post("unarchive", undefined, q), 404);
  assert.equal(archived(s.db, id), true);
});

test("changes: a ready build that never shipped says a later one of the same title did; one that only failed doesn't replace it", async () => {
  const s = withButton();
  for (let i = 0; i < 4; i++) finish(s.dir, String(s.se.queue(i < 3 ? "Faster search" : "Something else", "Make the search faster, with a test for it.")));
  const ship = (id: string, status: string) => writeFileSync(join(s.dir, "shipped", `${id}.json`), JSON.stringify({ id, status, detail: "x", at: Math.floor(Date.now() / 1000) }));
  ship("2", "failed");
  ship("4", "shipped");
  assert.doesNotMatch(await s.page("1"), /Replaced by/);
  ship("2", "shipped");
  const page = await s.page("1");
  assert.match(page, /<p>Replaced by <a href="\/changes\/2">#2<\/a>, <span class="st-ok">shipped<\/span><\/p>/);
  assert.deepEqual(buttons(page), ["Archive"]);
  assert.equal(archived(s.db, "1"), false, "never by itself");
  assert.doesNotMatch(await s.page("3"), /Replaced by/, "only a later one counts");
});

test("changes: a refused build's page names the protected files, escaped", () => {
  const { dir, se, changes } = setup();
  const id = String(se.queue("x", "y"));
  finish(dir, id, { status: "refused", forbidden: ["src/main.ts", "deploy/<b>.service"] });
  const k = new URL(changes.link(id)).searchParams.get("k")!;
  const page = changes.page(id, k);
  assert.match(page, /Refused: it touched protected files, so it can't ship: src\/main\.ts, deploy\/&#60;b&#62;\.service\./);
  assert.match(page, /<code>src\/main\.ts<\/code><\/a> <span class="meta">— added · \+2 −0 · <b>protected: refused<\/b>/, "marked in words in the file list too");
  finish(dir, id);
  assert.doesNotMatch(changes.page(id, k), /protected: refused/);
});
