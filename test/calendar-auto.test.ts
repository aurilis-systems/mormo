import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Agent } from "../src/agent/agent.js";
import { queryActivity } from "../src/activity.js";
import { TOOLS, toolByName } from "../src/tools/index.js";
import type { CalendarEvent, CalendarSource, EventPatch, NewEvent } from "../src/integrations/calendar.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

// The core principle (docs/DESIGN.md) for the calendar: create, update and delete run unasked
// only in a turn the owner directed (their own message, or the follow-up after an approval),
// on one of the owner's own calendars, with nobody invited (so Google emails no one); new
// events must also be a single plausible one. Everything else asks exactly as before.

const NOW = Date.UTC(2026, 10, 28, 15); // Sat 2026-11-28 10:00 New York
const LUNCH = { calendar: "personal", title: "Lunch with Ana", start: "2026-12-02T12:30:00-05:00", end: "2026-12-02T13:45:00-05:00", location: "Café Lisboa" };
const DENTIST: CalendarEvent = { calendar: "personal", id: "dent1", title: "Dentist", start: "2026-12-04T10:00:00-05:00", end: "2026-12-04T11:00:00-05:00", allDay: false };
const TEAM: CalendarEvent = { calendar: "personal", id: "team1", title: "Team sync", start: "2026-12-04T14:00:00-05:00", end: "2026-12-04T15:00:00-05:00", allDay: false, attendees: ["ana@example.com"] };
const MOVE = { calendar: "personal", event_id: "dent1", start: "2026-12-04T11:00:00-05:00", end: "2026-12-04T12:00:00-05:00" };

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-calauto-"));
  const db = openDb(home);
  const cfg = {
    home, model: "claude-sonnet-5-5", advisor_model: "", timezone: "America/New_York", effort: "medium", speed: "standard", own_calendars: ["personal"],
    session: { idle_hours: 6, max_messages: 400, rollover_tokens: 150_000 }, pages: { base_url: "https://mormo.example" },
  } as unknown as Config;
  const created: (NewEvent & { calendar: string })[] = [];
  const updated: { calendar: string; id: string; patch: EventPatch; notify: boolean }[] = [];
  const removed: { calendar: string; id: string; notify: boolean }[] = [];
  const events = new Map([DENTIST, TEAM].map((e) => [e.id, e]));
  const google = (name: string): CalendarSource => ({
    name, label: name, writable: true,
    list: async () => [],
    create: async (ev) => (created.push({ ...ev, calendar: name }), `https://calendar.google.com/event?eid=${created.length}`),
    get: async (id) => events.get(id),
    update: async (id, patch, notify) => (updated.push({ calendar: name, id, patch, notify }), "https://calendar.google.com/event?eid=u"),
    remove: async (id, notify) => void removed.push({ calendar: name, id, notify }),
  });
  const proton: CalendarSource = { name: "proton", label: "Proton (read-only)", writable: false, list: async () => [] };
  const ctx = {
    cfg, db, pages: { publish: () => "https://mormo.example/p/1" }, mail: new Map(), sendToOwner: async () => {}, now: () => NOW,
    calendars: new Map([["personal", google("personal")], ["work", google("work")], ["proton", proton]]),
  } as unknown as ToolCtx;
  return { agent: new Agent(ctx, "test system", TOOLS), ctx, db, created, updated, removed, events };
}

type RunTool = (c: unknown, n: string[], p: boolean, f: string[], kind: string) => Promise<{ content: string; is_error?: boolean }>;

/** Call a tool the way the model does in a turn of this kind. */
async function call(agent: Agent, name: string, input: unknown, kind = "owner") {
  const notices: string[] = [];
  const r = await (agent as unknown as { runTool: RunTool }).runTool({ type: "tool_use", id: "t1", name, input }, notices, true, [], kind);
  return { result: String(r.content), error: r.is_error, notices };
}

const asks = (r: { result: string; error?: boolean; notices: string[] }) => !r.error && /awaiting_owner_approval/.test(r.result) && r.notices.length === 1;

// Turns the owner didn't direct: mail, web, calendar text or a task's output may have steered them.
const UNTRUSTED = ["event", "triage", "task", "invite", "booking", "followup"];

test("calendar_create: the owner's own message, no attendees, own calendar: added at once, said so, and logged as auto", async () => {
  const { agent, db, created } = setup();
  const r = await call(agent, "calendar_create", LUNCH);
  assert.ok(!r.error, r.result);
  assert.deepEqual(r.notices, [], "no approval message");
  assert.equal(agent.actions.pending(NOW).length, 0);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.calendar, "personal");
  const out = JSON.parse(r.result);
  assert.equal(out.status, "added");
  assert.equal(out.created, "https://calendar.google.com/event?eid=1");
  // Day, time, zone and length, so the reply lets the owner catch a wrong parse.
  assert.equal(out.when, "2026-12-02 17:30 UTC (12:30 New York, local) → 2026-12-02 18:45 UTC (13:45 New York, local)");
  assert.equal(out.time_zone, "America/New_York");
  assert.equal(out.length, "1 h 15 min");
  assert.match(out.note, /calendar_update/);

  const [row, ...more] = queryActivity(db, {});
  assert.equal(more.length, 0);
  assert.deepEqual([row!.type, row!.outcome, row!.detail], ["calendar_create", "auto", "no approval needed: the owner asked"]);
  assert.match(row!.summary, /Lunch with Ana.*personal/);
  assert.deepEqual(row!.links, [{ label: "event", url: "https://calendar.google.com/event?eid=1" }]);
});

test("calendar_create: the next step after an approval is added at once too", async () => {
  const { agent, db, created } = setup();
  const r = await call(agent, "calendar_create", LUNCH, "approval");
  assert.ok(!asks(r) && !r.error, r.result);
  assert.equal(created.length, 1);
  assert.equal(queryActivity(db, {})[0]!.detail, "no approval needed: next step after an approval");
});

test("calendar_create: with attendees it still asks, and the approved run invites them", async () => {
  const { agent, db, created } = setup();
  const r = await call(agent, "calendar_create", { ...LUNCH, attendees: ["ana@example.com"] });
  assert.ok(asks(r), r.result);
  assert.match(r.notices[0]!, /Invites will be sent to: ana@example\.com/);
  assert.equal(created.length, 0);
  assert.equal(queryActivity(db, {}).length, 0, "nothing logged until it's answered");
  assert.match(await agent.executeApproved(agent.actions.pending(NOW)[0]!.code), /^Done/);
  assert.deepEqual(created.map((e) => e.attendees), [["ana@example.com"]]);
  const [row] = queryActivity(db, {});
  assert.deepEqual([row!.outcome, row!.detail], ["completed", null], "an approved run isn't marked auto");
});

test("calendar_create: a turn the owner didn't direct still asks, even with no attendees", async () => {
  for (const kind of UNTRUSTED) {
    const { agent, created } = setup();
    assert.ok(asks(await call(agent, "calendar_create", LUNCH, kind)), kind);
    assert.equal(created.length, 0, kind);
  }
});

test("calendar_create: long, multi-day, past, far-off or backwards events still ask", async () => {
  const cases = {
    "over 24 hours": { start: "2026-12-02T12:00:00-05:00", end: "2026-12-03T12:01:00-05:00" },
    "multi-day": { start: "2026-12-10T09:00:00-05:00", end: "2026-12-13T17:00:00-05:00" },
    "already started": { start: "2026-11-28T09:00:00-05:00", end: "2026-11-28T11:00:00-05:00" },
    "over two years out": { start: "2028-12-02T12:00:00-05:00", end: "2028-12-02T13:00:00-05:00" },
    "ends before it starts": { start: "2026-12-02T13:00:00-05:00", end: "2026-12-02T12:00:00-05:00" },
  };
  for (const [what, times] of Object.entries(cases)) {
    const { agent, created } = setup();
    assert.ok(asks(await call(agent, "calendar_create", { ...LUNCH, ...times })), what);
    assert.equal(created.length, 0, what);
  }
  // Exactly 24 hours is fine.
  const { agent, created } = setup();
  assert.ok(!asks(await call(agent, "calendar_create", { ...LUNCH, start: "2026-12-02T12:00:00-05:00", end: "2026-12-03T12:00:00-05:00" })));
  assert.equal(created.length, 1);
});

test("calendar_create: only the owner's own writable calendars", async () => {
  for (const calendar of ["work", "proton", "nope"]) {
    const { agent, created } = setup();
    assert.ok(asks(await call(agent, "calendar_create", { ...LUNCH, calendar })), calendar);
    assert.equal(created.length, 0, calendar);
  }
});

test("calendar_update: the owner asks to move an event with no attendees: changed at once, nobody notified, said with day, time and zone, logged", async () => {
  const { agent, db, updated } = setup();
  const r = await call(agent, "calendar_update", MOVE);
  assert.ok(!r.error, r.result);
  assert.deepEqual(r.notices, [], "no approval message");
  assert.equal(agent.actions.pending(NOW).length, 0);
  assert.deepEqual(updated, [{ calendar: "personal", id: "dent1", patch: { title: undefined, start: MOVE.start, end: MOVE.end, location: undefined, description: undefined }, notify: false }]);
  const out = JSON.parse(r.result);
  assert.equal(out.status, "updated");
  assert.equal(out.when, "2026-12-04 16:00 UTC (11:00 New York, local) → 2026-12-04 17:00 UTC (12:00 New York, local)");
  assert.equal(out.time_zone, "America/New_York");
  assert.equal(out.attendees_notified, false);
  // The title came from whoever made the event, so it stays wrapped.
  assert.match(out.untrusted_content, /<untrusted[^>]*>[\s\S]*Dentist[\s\S]*<\/untrusted>/);

  const [row, ...more] = queryActivity(db, {});
  assert.equal(more.length, 0);
  assert.deepEqual([row!.type, row!.outcome, row!.detail], ["calendar_update", "auto", "no approval needed: the owner asked"]);
  assert.match(row!.summary, /Change event on personal: "Dentist"/);
});

test("calendar_delete: the owner asks to delete an event with no attendees: deleted at once, said, logged", async () => {
  const { agent, db, removed } = setup();
  const r = await call(agent, "calendar_delete", { calendar: "personal", event_id: "dent1" });
  assert.ok(!r.error && !asks(r), r.result);
  assert.deepEqual(removed, [{ calendar: "personal", id: "dent1", notify: false }]);
  const out = JSON.parse(r.result);
  assert.equal(out.status, "deleted");
  assert.match(out.when, /2026-12-04 15:00 UTC \(10:00 New York, local\)/);
  assert.deepEqual([queryActivity(db, {})[0]!.type, queryActivity(db, {})[0]!.outcome], ["calendar_delete", "auto"]);
});

test("calendar_update and calendar_delete on an event with attendees still ask, and say Google emails them", async () => {
  const { agent, updated, removed } = setup();
  const u = await call(agent, "calendar_update", { ...MOVE, event_id: "team1" });
  assert.ok(asks(u), u.result);
  assert.match(u.notices[0]!, /Google will email the change to its 1 attendee/);
  const d = await call(agent, "calendar_delete", { calendar: "personal", event_id: "team1" });
  assert.ok(asks(d), d.result);
  assert.equal(updated.length + removed.length, 0);
});

test("calendar_update and calendar_delete prompted by mail or any other untrusted turn still ask", async () => {
  for (const kind of UNTRUSTED) {
    const { agent, updated, removed } = setup();
    assert.ok(asks(await call(agent, "calendar_update", MOVE, kind)), kind);
    assert.ok(asks(await call(agent, "calendar_delete", { calendar: "personal", event_id: "dent1" }, kind)), kind);
    assert.equal(updated.length + removed.length, 0, kind);
  }
});

test("calendar_update: an event on a calendar that isn't the owner's own still asks", async () => {
  const { agent, updated } = setup();
  assert.ok(asks(await call(agent, "calendar_update", { ...MOVE, calendar: "work" })));
  assert.equal(updated.length, 0);
});

test("a run inside a turn that doesn't qualify refuses, whatever needsApproval said", async () => {
  const { ctx, created, updated, removed, events } = setup();
  const create = toolByName.get("calendar_create")!;
  await assert.rejects(create.run(create.input.parse({ ...LUNCH, attendees: ["ana@example.com"] }), { ...ctx, turnKind: "owner" }), /needs the owner's approval/);
  await assert.rejects(create.run(create.input.parse(LUNCH), { ...ctx, turnKind: "event" }), /needs the owner's approval/);
  const update = toolByName.get("calendar_update")!;
  await assert.rejects(update.run(update.input.parse({ ...MOVE, __notify: false }), { ...ctx, turnKind: "event" }), /needs the owner's approval/);
  const del = toolByName.get("calendar_delete")!;
  await assert.rejects(del.run(del.input.parse({ calendar: "personal", event_id: "dent1", __notify: false }), { ...ctx, turnKind: "task" }), /needs the owner's approval/);
  // An event that gained attendees since it was looked up isn't changed unasked.
  events.set("dent1", { ...DENTIST, attendees: ["bo@example.com"] });
  await assert.rejects(update.run(update.input.parse({ ...MOVE, __notify: false }), { ...ctx, turnKind: "owner" }), /needs the owner's approval/);
  assert.equal(created.length + updated.length + removed.length, 0);
});
