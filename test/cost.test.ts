import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { costSummary } from "../src/usage.js";
import { zonedToUtc } from "../src/time.js";

const TZ = "America/New_York";
const at = (d: number, h: number) => zonedToUtc(2026, 11, d, h, 0, TZ);

function db(spend: [number, number, string, number][]) {
  const db = openDb(mkdtempSync(join(tmpdir(), "cost-")));
  const ins = db.prepare("INSERT INTO usage(at, kind, model, speed, input, cache_write, cache_read, output, searches, cost) VALUES(?, ?, 'm', 'standard', 0, 0, 0, 0, 0, ?)");
  for (const [d, h, kind, usd] of spend) ins.run(at(d, h), kind, usd);
  return db;
}

test("periods, projections and history in the owner's zone", () => {
  // Fri Nov 13 2026, noon in New York. Nov 11 and 12 are full days of $10 and $20.
  const d = db([
    [11, 9, "owner", 10],
    [12, 0, "owner", 15], // 00:00 local: counts on the 12th, not the 11th
    [12, 23, "task", 5],
    [13, 1, "owner", 4],
    [13, 11, "triage", 2],
  ]);
  const c = costSummary(d, TZ, at(13, 12));
  assert.equal(c.today_usd, 6);
  assert.equal(c.yesterday_usd, 20);
  assert.equal(c.week_usd, 36, "Mon Nov 9 onward");
  assert.equal(c.month_usd, 36);
  assert.equal(c.all_time_usd, 36);
  assert.equal(c.last_hour_usd, 2);
  assert.equal(c.basis_days, 2);
  assert.equal(c.avg_day_usd, 15);
  assert.equal(c.projected.today_usd, 13.5, "6 so far + 15 × half a day");
  assert.equal(c.projected.week_usd, 36 + 15 * 2.5, "rest of Fri, Sat, Sun");
  assert.equal(c.projected.month_usd, 36 + 15 * 17.5, "rest of the 13th + 17 more days");
  assert.equal(c.projected.per_30_days_usd, 450);
  assert.deepEqual(c.daily, [{ day: "2026-11-11", usd: 10 }, { day: "2026-11-12", usd: 20 }, { day: "2026-11-13", usd: 6 }]);
  assert.deepEqual(c.weekly, [{ week: "2026-11-09", usd: 36 }]);
  assert.deepEqual(c.monthly, [{ month: "2026-11", usd: 36 }]);
  assert.deepEqual(c.by_kind_today, [{ kind: "owner", usd: 4 }, { kind: "triage", usd: 2 }]);
});

test("first day with no full days yet: projects from today's own rate", () => {
  const c = costSummary(db([[13, 3, "owner", 3]]), TZ, at(13, 12));
  assert.equal(c.basis_days, 0);
  assert.equal(c.avg_day_usd, 6, "3 in half a day");
  assert.equal(c.projected.today_usd, 6);
});

test("no usage at all", () => {
  const c = costSummary(db([]), TZ, at(13, 12));
  assert.equal(c.since, null);
  assert.equal(c.today_usd, 0);
  assert.equal(c.daily.length, 1);
});
