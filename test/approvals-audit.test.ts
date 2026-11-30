import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { approvalMessage } from "../src/agent/agent.js";
import { Actions, parseReply } from "../src/agent/actions.js";
import { approvalText } from "../src/agent/approval.js";

// docs/approvals-audit.md traces the owner's approval failures to today's code. These pin the
// behaviour it describes, so a fix from its list has to update the audit along with this test,
// and the audit can't quietly drift from the code.

const root = new URL("../", import.meta.url);
const doc = readFileSync(new URL("docs/approvals-audit.md", root), "utf8");
const main = readFileSync(new URL("src/main.ts", root), "utf8");
const actions = () => new Actions(openDb(mkdtempSync(join(tmpdir(), "mormo-audit-"))));
const MIN = 60_000;

test("the audit covers each path it was asked to map and the fixes it was asked for", () => {
  for (const h of ["### Creation", "### Batching", "### Message rendering and length", "### Code matching", "### Typos", "### Bare yes/no without a code", "### Expiry and expiry notices", "### Dedupe", "### Events back to the model", "### approvals_pending and activity_log", "### The legal check", "### The ship gate for builds whose evals failed"])
    assert.ok(doc.includes(h), `missing section: ${h}`);
  assert.match(doc, /Bare yes while approvals are open gets an immediate reply/);
  assert.match(doc, /Cap approval messages and link the full payload/);
  assert.match(doc, /Unrelated eval failures don't force a rebuild/);
  // What shipped since #59 was first written, and the four fixes the owner asked to weigh.
  assert.match(doc, /app_passkey_link/);
  assert.match(doc, /docs\/web-refactor-plan\.md/);
  for (const h of ["### 4.1 Merge new approvals into the open batch", "### 4.2 A longer expiry, or none, for code_ship and code_change_request", '### 4.3 A "ready to ship" list', '### 4.4 "Still open: N"'])
    assert.ok(doc.includes(h), `missing evaluation: ${h}`);
});

// The doc is read on GitHub: the owner's own bookings stay described, not named.
test("the audit names no private booking details", () => {
  assert.doesNotMatch(doc, /AA ?698|turo/i);
});

// 2.1: each turn opens its own batch, so two turns minutes apart leave two codes open.
test("approvals from two turns get two codes; only the same turn shares one", () => {
  const a = actions();
  const now = Date.now();
  const first = a.add("note_create", { text: "one" }, "Note one", now);
  const sameTurn = a.add("note_create", { text: "two" }, "Note two", now, { batch: first.code });
  const nextTurn = a.add("note_create", { text: "three" }, "Note three", now + 5 * MIN);
  assert.equal(sameTurn.code, first.code);
  assert.notEqual(nextTurn.code, first.code);
  assert.equal(new Set(a.pending(now + 5 * MIN).map((p) => p.code)).size, 2);
  // Answering the newer one leaves the older to lapse on its own clock.
  assert.deepEqual(new Set(a.pending(now + 31 * MIN).map((p) => p.code)), new Set([nextTurn.code]));
});

// 2.8: the watcher's ship approval has the same 30 minutes as everything else.
test("a ship approval made while the owner is away expires after 30 minutes", () => {
  const a = actions();
  const now = Date.now();
  const code = a.create("code_ship", { id: "60", diff_hash: "h" }, "Ship #60", now);
  const [p] = a.pending(now);
  assert.equal(p?.code, code);
  assert.equal(p!.expires_at - now, 30 * MIN);
  assert.equal(a.pending(now + 30 * MIN + 1).length, 0);
  assert.match(main, /actions\.create\("code_ship"/, "the watcher still makes the ship approval itself");
  assert.match(main, /\$\{expiresIn\(agent\.expiryOf\(code\)\)\}; after that, ask me to ship/);
  assert.match(approvalMessage("KPA3", [{ summary: "x" }]), /Expires in 30 minutes\./);
  assert.match(approvalMessage("KPA3", [{ summary: "x" }], "2026-11-30 18:23 UTC (10:23 San Diego, local)"), /Expires in 30 minutes, at 2026-11-30 18:23 UTC \(10:23 San Diego, local\)\./);
});

// 2.2: once a code is answered it isn't open, so a retyped version reads as a typo.
test("a yes with an answered code's near miss is a mismatch, not 'already done'", () => {
  assert.deepEqual(parseReply("ok xyjx", []), { verdict: "mismatch" });
});

// 2.9: since #57 a code anywhere in the reply matches, and a closed one is answered in code.
test("a code with extra words matches; a code that isn't open is a mismatch", () => {
  assert.deepEqual(parseReply("yes kpa3 and the calendar one too", ["KPA3"]), { verdict: "approve", code: "KPA3" });
  assert.deepEqual(parseReply("yes kpa3", []), { verdict: "mismatch" });
});

// 2.4: these never approve and, except plain "yes"/"ok", aren't recognised as answers at all.
test("a bare yes without a code carries no code; 'do it' and friends aren't answers", () => {
  assert.deepEqual(parseReply("yes", ["KPA3"]), { verdict: "approve" });
  assert.deepEqual(parseReply("ok", ["KPA3"]), { verdict: "approve" });
  for (const t of ["do it", "yes please", "go ahead"]) assert.equal(parseReply(t, ["KPA3"]), undefined, t);
});

// 4.4: the bare-yes target is read from "(code XXXX)" in the last message sent, so a "still
// open" line must not use that form.
test("the bare-yes target comes from '(code XXXX)' in the last message", () => {
  assert.ok(main.includes(String.raw`text.matchAll(/\(code ([ACDEFHJKMNPRTVWXY3479]{4})\)/g)`));
});

// 2.5: a self-edit brief is never clipped, and a batch repeats every item in full.
test("approval text for a self-edit brief carries the whole brief", () => {
  const request = "x".repeat(2500);
  const text = approvalText("code_change_request", { title: "Long brief", request }, `Start self-edit "Long brief"\n\n${request}`);
  assert.ok(text.includes(request));
  const msg = approvalMessage("KPA3", [{ summary: text }, { summary: text }]);
  assert.ok(msg.length > 5000);
});
