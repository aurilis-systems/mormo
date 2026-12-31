import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvGet, kvSet, openDb } from "../src/db.js";
import { SelfEdit } from "../src/selfedit.js";
import { Changes } from "../src/changes.js";
import { Actions } from "../src/agent/actions.js";
import { buildRows } from "../src/status-page.js";
import { interrupted, interruptedCard, pendingShipId, requeueTitle, ShipQueue, SHIP_STUCK_MS } from "../src/shipqueue.js";

const DIFF = `diff --git a/src/tools/news.ts b/src/tools/news.ts
--- a/src/tools/news.ts
+++ b/src/tools/news.ts
@@ -1 +1 @@
-a
+b
`;

const fakePages = {
  signedLink: (p: string) => `https://mormo.pasiphae.io${p}?k=${createHmac("sha256", "k").update(p).digest("base64url").slice(0, 22)}`,
  checkSigned: (p: string, k: string | null) => k === createHmac("sha256", "k").update(p).digest("base64url").slice(0, 22),
};

// SelfEdit.approve stamps the real clock, so the test's clock starts there.
const T0 = Date.now();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(dir, d));
  const db = openDb(mkdtempSync(join(tmpdir(), "sq-")));
  const se = new SelfEdit(db, dir);
  const actions = new Actions(db);
  let now = T0;
  const q = new ShipQueue(se, db, dir, () => pendingShipId(actions.pending(now)));
  const changes = new Changes(se, db, fakePages, "America/New_York", dir, (id) => q.heldText(id, now));
  return { dir, db, se, actions, q, changes, at: (t: number) => (now = t) };
}

function job(db: ReturnType<typeof openDb>, id: string, title = `Edit ${id}`) {
  kvSet(db, `selfedit.job.${id}`, JSON.stringify({ title, request: `Please make change ${id} to Mormo, as briefed.`, queued_at: T0 }));
}

function ready(dir: string, db: ReturnType<typeof openDb>, id: string) {
  job(db, id);
  mkdirSync(join(dir, "results", id), { recursive: true });
  writeFileSync(join(dir, "results", id, "diff.patch"), DIFF);
  const hash = createHash("sha256").update(DIFF).digest("hex");
  writeFileSync(join(dir, "results", id, "result.json"), JSON.stringify({ id, status: "ready", typecheck: "pass", tests: "pass", evals: "skipped", diff_hash: hash }));
  return hash;
}

function building(dir: string, db: ReturnType<typeof openDb>, id: string) {
  job(db, id);
  mkdirSync(join(dir, "results", id), { recursive: true });
  writeFileSync(join(dir, "results", id, "result.json"), JSON.stringify({ id, status: "building", stage: "claude", started_at: T0 / 1000 }));
}

/** What the watcher does with a build that just finished: hold it, offer it if it's its turn. */
function finished(s: ReturnType<typeof setup>, id: string, now: number): string | undefined {
  s.q.hold(id, now);
  const next = s.q.next(now);
  if (!next) return undefined;
  s.actions.create("code_ship", { id: next.id, diff_hash: next.diff_hash }, `Ship self-edit #${next.id}`, now);
  s.q.offered(next.id);
  return next.id;
}

test("shipqueue: three builds finishing within a minute get one offer at a time, oldest first", () => {
  const s = setup();
  for (const id of ["1", "2", "3"]) ready(s.dir, s.db, id);
  s.at(T0);
  assert.equal(finished(s, "1", T0), "1", "nothing blocks the first: offered at once");
  s.at(T0 + 20_000);
  assert.equal(finished(s, "2", T0 + 20_000), undefined, "held behind #1's open approval");
  s.at(T0 + 40_000);
  assert.equal(finished(s, "3", T0 + 40_000), undefined);
  assert.equal(s.actions.pending(T0 + 40_000).filter((a) => a.tool === "code_ship").length, 1, "only one ship approval open");
  assert.deepEqual(s.q.held(), ["2", "3"]);
  assert.equal(s.changes.stage("2"), "ready, offer queued (waiting on the ship approval for #1)");

  // Denied: the next, oldest first.
  s.actions.claim(s.actions.pending(T0 + 60_000)[0]!.id, "declined");
  s.at(T0 + 60_000);
  assert.equal(s.q.next(T0 + 60_000)?.id, "2");
  s.actions.create("code_ship", { id: "2" }, "Ship self-edit #2", T0 + 60_000);
  s.q.offered("2");
  assert.equal(s.q.next(T0 + 60_000), undefined, "#3 waits for #2's answer");

  // Expired unanswered: then #3.
  const later = T0 + 60_000 + 12 * 3600_000 + 60_000;
  s.at(later);
  assert.equal(s.q.next(later)?.id, "3");
  s.q.offered("3");
  assert.deepEqual(s.q.held(), []);
});

test("shipqueue: two approvals together run in turn: no next offer while a ship is verifying or deploying", () => {
  const s = setup();
  const h1 = ready(s.dir, s.db, "1");
  ready(s.dir, s.db, "2");
  s.at(T0);
  assert.equal(finished(s, "1", T0), "1");
  assert.equal(finished(s, "2", T0), undefined);
  // The owner approves #1: code_ship writes the approval, the action is done.
  s.actions.claim(s.actions.pending(T0)[0]!.id, "done");
  s.se.approve("1", h1);
  assert.equal(s.q.next(T0), undefined, "an approval the shipper hasn't taken yet holds #2");
  assert.deepEqual(s.q.blocker(T0), { kind: "ship", id: "1" });
  // The shipper takes it (where Mormo can't see it) and is verifying: still held.
  rmSync(join(s.dir, "approved", "1.json"));
  assert.equal(s.q.next(T0 + 60_000), undefined);
  assert.equal(s.changes.stage("2"), "ready, offer queued (waiting for #1 to ship)");
  // #1 shipped: now #2's offer goes out.
  writeFileSync(join(s.dir, "shipped", "1.json"), JSON.stringify({ id: "1", status: "shipped", detail: "deployed", at: (T0 + 120_000) / 1000 }));
  assert.equal(s.q.next(T0 + 130_000)?.id, "2");
  // Unless its push failed: shipping #2 onto GitHub's main would undo #1.
  writeFileSync(join(s.dir, "shipped", "1.json"), JSON.stringify({ id: "1", status: "shipped", push: "failed", detail: "x", at: (T0 + 120_000) / 1000 }));
  assert.equal(s.q.next(T0 + 130_000), undefined);
  assert.equal(s.changes.stage("2"), "ready, offer queued (waiting for #1 to reach GitHub)");
});

test("shipqueue: a shipper that never reports stops holding offers after a while, and the ship is called lost once", () => {
  const s = setup();
  const h1 = ready(s.dir, s.db, "1");
  ready(s.dir, s.db, "2");
  s.se.approve("1", h1);
  rmSync(join(s.dir, "approved", "1.json"));
  const at = s.se.approval("1")!.at;
  s.q.hold("2", at);
  assert.equal(s.q.next(at + 60_000), undefined);
  assert.deepEqual(s.q.lostShips(at + 60_000), []);
  // As long as the shipper says what it's doing, it's slow, not lost.
  const current = join(s.dir, "shipped", "current.json");
  const late = at + SHIP_STUCK_MS + 60_000;
  writeFileSync(current, JSON.stringify({ id: "1", step: "re-running the checks", step_at: (late - 120_000) / 1000, started_at: at / 1000 }));
  assert.deepEqual(s.q.lostShips(late), []);
  assert.equal(s.q.next(late), undefined);
  rmSync(current);
  assert.deepEqual(s.q.lostShips(late), ["1"]);
  assert.deepEqual(s.q.lostShips(late), [], "told once");
  assert.equal(s.q.next(late)?.id, "2");
});

test("shipqueue: a build that finishes while another is building waits for it, shown as waiting for build #N", () => {
  const s = setup();
  building(s.dir, s.db, "4");
  ready(s.dir, s.db, "5");
  s.at(T0);
  assert.equal(finished(s, "5", T0), undefined, "no ship offer while a build runs: shipping would stop the builder");
  assert.equal(s.changes.stage("5"), "ready, offer queued (waiting for build #4)");
  assert.match(s.changes.index(), /offer queued \(waiting for build #4\)/);
  // Builds the watcher timed out don't count as running.
  kvSet(s.db, "selfedit.timed_out.4", String(T0));
  assert.equal(s.q.next(T0)?.id, "5");
});

test("shipqueue: builds that stopped being shippable while held are dropped", () => {
  const s = setup();
  ready(s.dir, s.db, "6");
  ready(s.dir, s.db, "7");
  s.q.hold("6", T0);
  s.q.hold("7", T0 + 1);
  writeFileSync(join(s.dir, "shipped", "6.json"), JSON.stringify({ id: "6", status: "shipped", detail: "", at: T0 / 1000 }));
  assert.equal(s.q.next(T0 + 2)?.id, "7");
  assert.deepEqual(s.q.held(), ["7"]);
});

test("shipqueue: a build killed by a restart is marked interrupted at startup, once", () => {
  const s = setup();
  building(s.dir, s.db, "8");
  assert.deepEqual(s.q.interruptedAtStart(true, T0), [], "a running builder means it's still alive");
  assert.equal(interrupted(s.db, "8"), false);
  assert.deepEqual(s.q.interruptedAtStart(false, T0), ["8"]);
  assert.deepEqual(s.q.interruptedAtStart(false, T0 + 1), [], "told once");
  assert.equal(s.changes.stage("8"), "interrupted");
  assert.match(s.changes.index(), /build interrupted/);
  assert.equal(s.q.runningBuild(), undefined, "a dead build doesn't hold ship offers");
  assert.equal(buildRows(s.db, s.se, s.dir, T0 + 5)[0]?.state, "failed");
  assert.equal(kvGet(s.db, "selfedit.interrupted.8"), String(T0));
  const c = interruptedCard("8", "Edit 8", "https://p/changes/8", 1);
  assert.deepEqual([c.title, c.kind, c.status], ["Self-edit #8 interrupted: Edit 8", "Self-edit #8", "interrupted"]);
});

test("shipqueue: requeue titles fit code_change_request, open ship approvals are found by tool", () => {
  assert.equal(requeueTitle("8", "Fix it"), "Requeue #8: Fix it");
  assert.equal(requeueTitle("8", "x".repeat(90)).length, 72);
  assert.equal(pendingShipId([{ tool: "mail_send", input: {} }]), undefined);
  assert.equal(pendingShipId([{ tool: "code_ship", input: { id: "3" } }]), "3");
});
