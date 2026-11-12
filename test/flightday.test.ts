import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { FlightDay, statusChanges, upcomingLegs, type FlightStatus } from "../src/proactive/flightday.js";

const base: FlightStatus = { status: "Scheduled", cancelled: false, diverted: false, departureDelayMin: 0, arrivalDelayMin: 0 };

test("flight status changes worth telling", () => {
  assert.deepEqual(statusChanges(undefined, base), []);
  assert.deepEqual(statusChanges(base, { ...base, departureDelayMin: 10 }), [], "under 15 min: quiet");
  assert.deepEqual(statusChanges(base, { ...base, departureDelayMin: 25 }), [{ severity: "notify", text: "delayed 25 min" }]);
  assert.deepEqual(statusChanges({ ...base, departureDelayMin: 25 }, { ...base, departureDelayMin: 30 }), [], "small drift: quiet");
  assert.deepEqual(statusChanges({ ...base, departureDelayMin: 25 }, { ...base, departureDelayMin: 70 }), [{ severity: "urgent", text: "delayed 70 min" }]);
  assert.deepEqual(statusChanges({ ...base, departureDelayMin: 25 }, base), [{ severity: "notify", text: "back on time" }]);
  assert.deepEqual(statusChanges(base, { ...base, cancelled: true })[0], { severity: "urgent", text: "CANCELLED" });
  assert.deepEqual(statusChanges(base, { ...base, gateOrigin: "B7", terminalOrigin: "B" }), [{ severity: "notify", text: "departs from terminal B, gate B7" }]);
  assert.deepEqual(statusChanges({ ...base, gateOrigin: "B7" }, { ...base, gateOrigin: "B9" }), [{ severity: "notify", text: "gate change: gate B9 (was gate B7)" }]);
});

test("flight day: check-in reminder once, 24h out, from calendar bookings", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "fd-")));
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const dep = Date.parse("2026-11-13T19:38:00Z"); // 2:38pm New York
  db.prepare("INSERT INTO bookings(account, message_id, kind, provider, confirmation, status, events, state, sender, created_at) VALUES('p','1','flight','United','O73DLW','confirmed',?, 'added','x@united.com',0)").run(
    JSON.stringify({ events: [{ title: "✈ UA 4485 BTV→EWR", start: "2026-11-13T14:38", end: "2026-11-13T16:24", timezone: "America/New_York", all_day: false }] }),
  );
  assert.deepEqual(upcomingLegs(db, dep - 30 * 3600_000).map((l) => `${l.airline}${l.number}`), ["UA4485"]);
  const fd = new FlightDay(db, alerts, "America/New_York", () => undefined);
  await fd.poll(dep - 30 * 3600_000);
  assert.equal(sent.length, 0, "too early");
  await fd.poll(dep - 23 * 3600_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Check in: UA 4485/);
  assert.match(sent[0]!, /united\.com\/en\/us\/checkin/);
  await fd.poll(dep - 22 * 3600_000);
  assert.equal(sent.length, 1, "once");
  assert.deepEqual(upcomingLegs(db, dep + 3 * 3600_000), [], "landed: done");
});
