import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastRestored, noteRestored, restoreOverdue } from "../src/backup.js";
import { kvSet, openDb } from "../src/db.js";

test("backup: a restore counts only with a value from one of our backups, and going without one is noticed", () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "backup-")));
  const DAY = 24 * 3600_000;
  const [old, recent] = ["a".repeat(64), "b".repeat(64)];
  kvSet(db, "backup.proofs", JSON.stringify([old, recent].map((p, i) => ({ sha256: createHash("sha256").update(p).digest("hex"), at: (i + 1) * DAY }))));
  assert.equal(restoreOverdue(db, 99 * DAY), undefined, "not set up isn't overdue");
  assert.equal(noteRestored(db, "c".repeat(64)), undefined);
  assert.equal(lastRestored(db), undefined);
  assert.deepEqual(noteRestored(db, recent, 3 * DAY), { at: 3 * DAY, backup_at: 2 * DAY });
  assert.equal(noteRestored(db, old, 9 * DAY), undefined, "an older backup proves nothing new");
  assert.equal(restoreOverdue(db, 12 * DAY), undefined);
  assert.match(restoreOverdue(db, 13 * DAY)!, /11 days old/);
});
