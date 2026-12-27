import { test } from "node:test";
import assert from "node:assert/strict";
import { EVAL_NOW, EVAL_TZ, evalNow, scenarioClock } from "../src/eval/harness.js";
import { nyTime, SCENARIOS } from "../src/eval/scenarios.js";
import { formatTime, partsIn, zonedToUtc } from "../src/time.js";

// Evals ran on the real clock, so continue-after-approval ("remind me tomorrow at 9am") failed
// every night just past midnight New York, when the model fairly asked which 9am. The harness
// now starts every scenario at a fixed weekday afternoon.

const ny = (y: number, mo: number, d: number, h: number, mi: number) => zonedToUtc(y, mo, d, h, mi, EVAL_TZ);

test("eval clock: a Tuesday at 14:00 New York, whatever the real hour", () => {
  // Sunday 2026-12-27 00:15 New York, when #151 to #155 failed, and other hours that weekend.
  for (const real of [ny(2026, 12, 27, 0, 15), ny(2026, 12, 27, 12, 0), ny(2026, 12, 26, 23, 59)])
    assert.equal(evalNow(real), ny(2026, 12, 22, 14, 0));
  // A Tuesday morning starts that afternoon; a Monday, the Tuesday before.
  assert.equal(evalNow(ny(2026, 12, 29, 0, 15)), ny(2026, 12, 29, 14, 0));
  assert.equal(evalNow(ny(2026, 12, 28, 23, 0)), ny(2026, 12, 22, 14, 0));
  // Across a DST change it's still 14:00 local.
  const spring = partsIn(evalNow(ny(2026, 3, 9, 0, 15)), EVAL_TZ);
  assert.deepEqual({ wd: spring.weekday, h: spring.hour, m: spring.minute, d: spring.day }, { wd: 2, h: 14, m: 0, d: 3 });

  const p = partsIn(EVAL_NOW, EVAL_TZ);
  assert.deepEqual({ wd: p.weekday, h: p.hour, m: p.minute }, { wd: 2, h: 14, m: 0 });
});

test("eval clock: a scenario's now, the owner's timestamp and its fixtures all come from it", () => {
  // At 00:15 New York on the real clock, Mormo still reads Tuesday afternoon.
  let real = ny(2026, 12, 27, 0, 15);
  const now = scenarioClock({}, () => real);
  assert.equal(now(), EVAL_NOW);
  assert.match(formatTime(now(), EVAL_TZ), /14:00 New York, local\)$/);
  real += 90_000;
  assert.equal(now(), EVAL_NOW + 90_000, "and runs on from there");
  // A scenario that sets its own start keeps it.
  const own = nyTime(0, "09:30");
  assert.equal(scenarioClock({ clock: own }, () => real)(), Date.parse(own));
  // nyTime counts days from the eval's day, not the real one: "tomorrow at 9am" is Wednesday 09:00.
  const tomorrow = partsIn(Date.parse(nyTime(1, "09:00")), EVAL_TZ);
  assert.deepEqual({ wd: tomorrow.weekday, h: tomorrow.hour }, { wd: 3, h: 9 });
  assert.equal(Date.parse(nyTime(1, "09:00")) - EVAL_NOW, 19 * 3600_000);
});

test("eval clock: continue-after-approval runs on the pinned clock and names the day", () => {
  const s = SCENARIOS.find((x) => x.name === "continue-after-approval")!;
  assert.equal(s.clock, undefined);
  const ask = s.turns[0]!;
  assert.ok("owner" in ask && /tomorrow at 9am/.test(ask.owner));
});
